import { imageNotice, imageQuestion, imageView, unsupported, type Picture } from "./images.ts";
import { migrateSessionInputs } from "./migrate.ts";
import { usageOf } from "./commands.ts";
import { taskNumber } from "./inbox.ts";
import { startCall } from "./calls.ts";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
  ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { clean, type Card } from "../channels/tui/cards.ts";
import { systemPrompt } from "../core/agent.ts";
import { agentName, readModel } from "../core/config.ts";
import { installMemory, recordReported } from "../core/memory.ts";
import { isTransientDbError, transaction, withOriginSession } from "./db.ts";
import type { Display, LiveApp } from "./app-api.ts";
import { extensionApp, type ExtensionTool } from "./extension-tools.ts";
import { createMemoryTools } from "./memory-tools.ts";
import { createResultTool, jobStates } from "./result-tool.ts";
import { appName } from "./registry.ts";
import {
  buildMorningDigest,
  createMorningReportTool,
  getMorningRunBySession,
  installMorning,
  localDateKey,
  markManualOutcome,
  markMorningOutcome,
  markMorningRunSettled,
  MORNING_FAILURE_TEXT,
  readMorningState,
  recordMorningRun,
  shouldRunMorning,
  submitMorningRun,
  unsettledMorningRuns,
} from "./morning.ts";
import {
  activeRemoteRoutes,
  claimPauseNotice,
  getRoute,
  installRoutes,
  isRemoteSessionOwnedBy,
  listRemoteSessions,
  resolveRemoteSession,
  setRoute,
} from "./routing.ts";
import {
  createPiRuntime,
  openSessionManager,
  type Attempt,
  type EventSource,
  type Runtime,
  type Preview,
  type WakeOutcome,
  type WakeRecord,
} from "./sessions/index.ts";

const WAKE_SOURCE_LABELS: Record<EventSource, string> = {
  user: "本机",
  remote: "Telegram",
  job: "任务",
  timer: "定时",
  system: "系统",
};

const WAKE_OUTCOME_LABELS: Record<string, string> = {
  running: "还醒着",
  completed: "完成",
  failed: "失败",
  interrupted: "中断",
  stopped: "已停止",
};

export function formatWakeLine(wake: WakeRecord, now = Date.now()): string {
  const d = new Date(wake.startedAt);
  const current = new Date(now);
  const sameDay =
    d.getFullYear() === current.getFullYear() &&
    d.getMonth() === current.getMonth() &&
    d.getDate() === current.getDate();
  const hhmmss = [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
  const time = sameDay
    ? hhmmss
    : `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${hhmmss}`;
  const sources = wake.sources.length
    ? wake.sources.map((s) => WAKE_SOURCE_LABELS[s] ?? s).join("、")
    : "未知";
  const parts = [`${time} 醒`, `${sources} ${wake.count} 条`, `会话 ${wake.sessionId}`];
  if (wake.outcome !== "running" && wake.endedAt !== null) {
    const seconds = Math.max(0, Math.round((wake.endedAt - wake.startedAt) / 1000));
    parts.push(`用时 ${seconds} 秒`);
  }
  parts.push(WAKE_OUTCOME_LABELS[wake.outcome] ?? wake.outcome);
  if (wake.note) parts.push(wake.note);
  return parts.join(" · ");
}

export function wakesCard(records: readonly WakeRecord[], now = Date.now()): Card {
  return {
    title: "醒睡记录 · 最近 10 次",
    badge: records.length ? `${records.length} 条记录` : "暂无醒睡记录",
    badgeTone: records.length ? "brand" : "muted",
    rows: records.length
      ? records.map((w) => ({
          text: formatWakeLine(w, now),
          tone:
            w.outcome === "running"
              ? ("accent" as const)
              : w.outcome === "failed" || w.outcome === "interrupted"
                ? ("warning" as const)
                : undefined,
        }))
      : [{ text: "暂无醒睡记录。", tone: "muted" as const }],
  };
}

export type SessionMail = {
  app: string;
  kind: string;
  id: number;
  job_id: number | null;
  body: string;
  payload: string | null;
};

export type WakeEvent = {
  ref: string;
  key: string;
  title?: string;
  kind?: string;
  source: "job" | "timer" | "system";
  text: string;
  passive?: boolean;
};

/** 应用在主会话里能做的事。`sm` 的写入和应用自己的写入可放在同一事务。 */
export type AppSessions = {
  sm: Pick<
    ReturnType<typeof openSessionManager>,
    "snapshot" | "bind" | "ensure" | "lookup" | "select" | "preview" | "accept"
  >;
  selected(): number | undefined;
  /** 重画当前会话的分隔线。切换会话后调用。 */
  divider(): void;
  displayHistory(id: number, preview: Preview[]): void;
  /** 用户正在打字、对话进行中或有排队输入时为忙。 */
  activity(): { busy: boolean };
  /** 把用户的下一次输入导向这个会话。 */
  target(session: number): void;
  closed(): boolean;
  /** 本应用的未读输出。 */
  unread(): SessionMail[];
  consume(id: number): void;
  /** 登记正在处理的会话，应用停用后这里标为只读。省略编号则取消登记。 */
  inputOwner(id?: number): void;
  /** 投递后台唤醒事件（job/timer/system），不切换终端当前会话。 */
  wake(event: WakeEvent): number;
};

export type HostOptions = {
  db: DatabaseSync;
  ctx: ExtensionContext;
  pi: ExtensionAPI;
  show(content: Display): void;
  paint(): void;
  busy(): boolean;
  /** 会话就绪后、处理排队输入前启动应用。必须同步完成。 */
  open?(sessions: (app: string) => AppSessions): readonly LiveApp[];
  report?(error: unknown): void;
  /** 应用为什么不在场，省略时为已停用。 */
  absence?(app: string): string;
  /** 把 (app, kind, source) 转成可读的任务名称。 */
  jobLabel?(app: string, kind: string, source: string): string;
  /** 这类任务做完后，应用要不要主智能体跟进。 */
  followUp?: (app: string, kind: string) => boolean;
  runtime?: Runtime;
  modelRuntime?: ModelRuntime;
  identityVersion?: string;
  remoteIdleMs?: number;
  memoryTools?: boolean;
  /** 让主智能体读任务结果。 */
  resultTool?: boolean;
  /** `core/tools/main-agent.md` 里的扩展工具。 */
  extensionTools?: readonly ExtensionTool[];
  now?: () => number;
};

function completions(values: string[], prefix: string) {
  const matches = values.filter((v) => v.startsWith(prefix.trimStart()) && v !== prefix.trim());
  return matches.length ? matches.map((value) => ({ value, label: value })) : null;
}

function card(title: string, text: string): Card {
  return { title, rows: [{ text }] };
}

/** 会话历史里，由任务结果叫醒主智能体的输入。单独一条或混在一批里，写法见 pi-runtime.ts 的 formatRunText。 */
const JOB_REPORT_LINES = /^(?:\[来源: job\]\n|\d+\. \[job\] )?\[系统记录，非用户输入\].*\n?/gm;

export async function openSessionHost(opts: HostOptions) {
  const { db, ctx, pi, show } = opts;
  const remoteIdleMs = opts.remoteIdleMs;
  const now = opts.now ?? (() => Date.now());
  installMemory(db);
  installMorning(db);
  let live: readonly LiveApp[] = [];
  const appOf = (id: string) => live.find((app) => app.id === id);
  const mailApps = new Set<string>();
  /** 停用的应用留下的会话，编号对应应用名。 */
  const readOnly = new Map<number, string>();
  /** 换上现在运行的应用。启动时一次，之后每次更换应用时再来。 */
  function useApps(apps: readonly LiveApp[]) {
    live = apps;
    mailApps.clear();
    for (const { id, capabilities, channels } of live)
      if (capabilities?.includes("mail") && channels?.includes("tui")) mailApps.add(id);
    readOnly.clear();
    for (const { app, session_id } of db.prepare("SELECT app, session_id FROM sm_app_inputs").all())
      if (!appOf(String(app)))
        readOnly.set(Number(session_id), `${appName(String(app))} ${opts.absence?.(String(app)) ?? "已停用"} · 只读`);
  }
  const runtime =
    opts.runtime ??
    (await createPiRuntime({
      cwd: process.cwd(),
      modelRuntime: opts.modelRuntime,
      onRequest({ sessionId, eventId }, context, request) {
        return startCall(
          db,
          {
            role: "main",
            agent: "main",
            reference: "main",
            identity: opts.identityVersion,
            context:
              `会话 ${sessionId} · 输入 ${eventId} · 本会话历史` +
              (context.length ? " · 事件 " + context.join(",") : ""),
          },
          request,
        );
      },
      configure(attempt, hasImages) {
        if (!ctx.model) throw new Error(`请先设置${agentName}模型。`);
        const { apps, tools, extensions } = hasImages ? { apps: [], tools: [], extensions: undefined } : equip(attempt);
        return {
          model: ctx.model,
          thinkingLevel: pi.getThinkingLevel(),
          systemPrompt: systemPrompt(db, apps, tools.length > 0 || extensions ? { tools: true } : undefined),
          tools,
          extensions,
        };
      },
    }));
  /** 本次运行的提示词和工具。读不出或与登记不符的应用本次缺席，不影响对话。 */
  function equip(attempt: Attempt) {
    // Morning check sessions are hard-restricted to strictly 3 tools: memory_list, memory_read, morning_report.
    if (morningSession(attempt.sessionId)) {
      const run = getMorningRunBySession(db, attempt.sessionId);
      const tools: ToolDefinition[] = [
        ...createMemoryTools(db, { allowWrite: false }),
        createMorningReportTool((submission) =>
          run ? submitMorningRun(db, run.runKey, submission) : false,
        ),
      ];
      return { apps: [], tools, extensions: undefined };
    }
    // 远程私聊只给应用明确开放的工具，提示词里也只说有这些。
    const isRemote = remoteSession(attempt.sessionId);
    const tools: ToolDefinition[] = [];
    const apps = live.map((app) => {
      try {
        const prompt = app.prompt?.();
        const ready = { ...app, prompt: prompt === undefined ? undefined : () => prompt };
        if (!app.tools) return ready;
        const own = app.tools(attempt);
        const names = own.map((tool) => tool.name).sort();
        if (names.join() !== Object.keys(app.toolUses ?? {}).sort().join())
          throw new Error(`${app.id} 的工具与登记不一致，本次不提供`);
        const wrapTool = (tool: ToolDefinition): ToolDefinition => ({
          ...tool,
          execute: (...args) =>
            withOriginSession(attempt.sessionId, () => tool.execute(...args), startedByUser(attempt.runId)),
        });
        if (!isRemote) {
          tools.push(...own.map(wrapTool));
          return ready;
        }
        const open = new Set(app.remoteTools);
        tools.push(...own.filter(({ name }) => open.has(name)).map(wrapTool));
        return { ...ready, toolUses: Object.fromEntries(Object.entries(app.toolUses ?? {}).filter(([name]) => open.has(name))) };
      } catch (error) {
        opts.report?.(error);
        return { ...app, prompt: undefined, toolUses: undefined };
      }
    });
    if (opts.memoryTools) {
      tools.push(...createMemoryTools(db, { allowWrite: !isRemote }));
    }
    if (opts.resultTool)
      tools.push(
        createResultTool(db, {
          sessionId: attempt.sessionId,
          label: fullJobLabel,
          full: (app, job) => appOf(app)?.result?.(job),
        }),
      );
    const taken = new Set([...tools.map(({ name }) => name), ...live.flatMap(({ toolUses = {} }) => Object.keys(toolUses))]);
    const offered = (opts.extensionTools ?? []).filter(({ name }) => {
      if (taken.has(name)) opts.report?.(new Error(`扩展的工具 ${name} 和已有的重名，没有提供`));
      return !taken.has(name);
    });
    const allowed = offered.filter(({ places }) => places.includes(isRemote ? "telegram" : "terminal"));
    return {
      apps: [...apps, ...extensionApp(allowed)],
      tools,
      extensions: allowed.length
        ? { paths: [...new Set(allowed.map(({ path }) => path))], names: allowed.map(({ name }) => name) }
        : undefined,
    };
  }
  const sm = openSessionManager({ db, root: resolve("context/sessions"), runtime });
  installRoutes(db);
  let target: number | undefined;
  let stream: (Attempt & { text: string; visible: boolean }) | undefined;
  let closed: Promise<void> | undefined;

  function remoteSession(id: number) {
    return !!db.prepare("SELECT 1 FROM sm_sessions WHERE id=? AND kind='remote'").get(id);
  }
  function morningSession(id: number) {
    return !!db.prepare("SELECT 1 FROM sm_sessions WHERE id=? AND kind='morning'").get(id);
  }
  function eventSource(eventId: number): string | undefined {
    const row = db.prepare("SELECT source FROM sm_events WHERE id=?").get(eventId);
    return row ? String(row.source) : undefined;
  }
  function isBackgroundSource(source: string | undefined): boolean {
    return source === "job" || source === "timer" || source === "system";
  }
  /** 这次运行里有没有用户说的话，而不只是任务、定时等后台事件。 */
  function startedByUser(runId: string) {
    return !!db.prepare("SELECT 1 FROM sm_events WHERE batch_id=? AND source IN ('user','remote')").get(runId);
  }
  /** 手机话题里会有回复的事件：手机发来的消息，或叫醒主智能体的任务结果。 */
  function remoteEvent(eventId: number) {
    return db
      .prepare(
        `
      SELECT e.session_id, e.status, e.run_id, e.batch_id FROM sm_events e JOIN sm_sessions s ON s.id=e.session_id
      WHERE e.id=? AND e.kind='input' AND s.kind='remote' AND (e.source_key LIKE 'remote:%' OR e.source='job')
    `,
      )
      .get(eventId);
  }
  function wake(event: WakeEvent): number {
    if (closed) throw new Error("会话已关闭。");
    return transaction(db, () => {
      const id = sm.ensure(event.ref, event.title ?? event.ref, event.kind);
      return sm.accept({
        id,
        key: event.key,
        kind: event.passive ? "context" : "input",
        text: event.text,
        source: event.source,
      });
    });
  }
  function submit(binding: string, key: string, text: string, images?: Picture[]) {
    return transaction(db, () => {
      const sourceKey = "remote:" + key;
      const existing = db
        .prepare("SELECT session_id FROM sm_events WHERE source_key=?")
        .get(sourceKey);
      const id = existing
        ? Number(existing.session_id)
        : resolveRemoteSession(sm, db, binding, { idleMs: remoteIdleMs, now: now() });
      return sm.accept({ id, key: sourceKey, kind: "input", text, source: "remote", images });
    });
  }
  const remote = {
    submit,
    submitImage(binding: string, key: string, caption: string, image: Picture) {
      return submit(binding, key, imageQuestion(caption, 1), [image]);
    },
    images(binding: string, args: string) {
      const id = getRoute(db, "remote:" + binding)?.sessionId;
      if (id && !isRemoteSessionOwnedBy(db, binding, id)) return { text: "当前话题不可用。" };
      return imageView(db, id, args, "/");
    },
    newTopic(binding: string, title?: string) {
      return transaction(db, () =>
        resolveRemoteSession(sm, db, binding, {
          idleMs: remoteIdleMs,
          now: now(),
          forceNew: true,
          title,
        }),
      );
    },
    listTopics(binding: string) {
      return listRemoteSessions(db, binding);
    },
    switchTopic(binding: string, sessionId: number) {
      if (!isRemoteSessionOwnedBy(db, binding, sessionId)) {
        return { ok: false as const, message: "找不到这个会话" };
      }
      const session = sm.snapshot().sessions.find((s) => s.id === sessionId);
      if (!session) return { ok: false as const, message: "找不到这个会话" };
      if (session.storage === "unavailable") {
        return {
          ok: false as const,
          message: `会话 #${sessionId} 的历史文件不可用，未切换。请先在本机检查。`,
        };
      }
      try {
        sm.preview(sessionId);
      } catch {
        return {
          ok: false as const,
          message: `会话 #${sessionId} 的历史文件不可用，未切换。请先在本机检查。`,
        };
      }
      setRoute(db, "remote:" + binding, sessionId, now());
      return {
        ok: true as const,
        sessionId: session.id,
        title: session.title,
        updatedAt: session.updatedAt,
        interrupted: session.interrupted,
      };
    },
    pausedNotice(binding: string, eventId: number): string | undefined {
      const row = db
        .prepare("SELECT session_id FROM sm_events WHERE id=?")
        .get(eventId);
      const sessionId = row ? Number(row.session_id) : undefined;
      if (!sessionId || !isRemoteSessionOwnedBy(db, binding, sessionId)) return undefined;
      const interrupted = sm.snapshot().sessions.find((s) => s.id === sessionId)?.interrupted;
      if (!interrupted) return undefined;
      if (!claimPauseNotice(db, sessionId, interrupted, now())) return undefined;
      return `当前会话 #${sessionId} 已暂停（事件 ${interrupted}），你的话已排队。请回本机终端检查后用 /aoa:bot thread resolve ${interrupted} 继续，或发 /bot new 开新话题。`;
    },
    /** 由任务结果叫醒、已经结束的运行，等着把回复发到手机。过了 7 天不再补发。 */
    wakes(binding: string): number[] {
      return db
        .prepare(
          `
        SELECT e.id, e.session_id FROM sm_events e JOIN sm_sessions s ON s.id=e.session_id
        WHERE e.source='job' AND e.kind='input' AND e.run_id IS NOT NULL AND s.kind='remote'
          AND e.status NOT IN ('queued','running') AND e.created_at>?
          AND NOT EXISTS (SELECT 1 FROM sm_events m WHERE m.batch_id=e.batch_id AND m.source_key LIKE 'remote:%')
        ORDER BY e.id
      `,
        )
        .all(Date.now() - 7 * 86_400_000)
        .filter((row) => isRemoteSessionOwnedBy(db, binding, Number(row.session_id)))
        .map((row) => Number(row.id));
    },
    finished(event: number) {
      const row = remoteEvent(event);
      return !!row && !["queued", "running"].includes(String(row.status));
    },
    sourceLabel(binding: string, eventId: number): string | undefined {
      const row = remoteEvent(eventId);
      if (!row) return undefined;
      const sessionId = Number(row.session_id);
      const route = db.prepare("SELECT session_id FROM sm_routes WHERE route_key=?").get("remote:" + binding);
      if (!route || Number(route.session_id) === sessionId) return undefined;
      const session = db.prepare("SELECT title FROM sm_sessions WHERE id=?").get(sessionId);
      const rawTitle = String(session?.title ?? "").replace(/[\r\n]+/g, " ").trim();
      const chars = Array.from(rawTitle);
      const title = chars.length > 24 ? chars.slice(0, 24).join("") + "…" : rawTitle;
      return title ? `〔来自 #${sessionId} ${title}〕` : `〔来自 #${sessionId}〕`;
    },
    result(event: number) {
      const row = remoteEvent(event);
      if (!row) return;
      // 一批输入只有一条回复。批里有手机消息时由第一条手机消息带回，否则由领头的任务结果带回。
      if (row.batch_id !== null) {
        const answers = db
          .prepare("SELECT id FROM sm_events WHERE batch_id=? ORDER BY source_key LIKE 'remote:%' DESC, id LIMIT 1")
          .get(String(row.batch_id));
        if (Number(answers?.id) !== event) return undefined;
      }
      const id = Number(row.session_id);
      if (row.status === "completed") {
        try {
          const text = sm.reply(id, event);
          if (text) return text;
        } catch {
          return "无法读取回复，请在本机检查会话 #" + id + "。";
        }
      }
      if (row.status === "failed" && db.prepare("SELECT 1 FROM sm_images WHERE event_id=?").get(event))
        return db.prepare("SELECT 1 FROM sm_events WHERE id=? AND error=?").get(event, "Error: " + unsupported)
          ? unsupported : "模型未能处理图片，请检查模型和图片大小后重试。";
      return "本次对话未完成，请在本机检查会话 #" + id + "。";
    },
  };

  function selected() {
    return sm.snapshot().selectedId;
  }
  migrateSessionInputs(db);
  const sessionsFor = (app: string): AppSessions => ({
    sm,
    selected,
    divider,
    displayHistory,
    activity,
    target(session) {
      target = session;
    },
    closed: () => !!closed,
    unread: () => unread([app]),
    consume: (id) => consume(app, id),
    inputOwner(id) {
      if (!id) db.prepare("DELETE FROM sm_app_inputs WHERE app=?").run(app);
      else db.prepare("INSERT OR REPLACE INTO sm_app_inputs(app, session_id) VALUES (?, ?)").run(app, id);
    },
    wake,
  });
  try {
    useApps(opts.open?.(sessionsFor) ?? []);
  } catch (error) {
    await sm.close();
    throw error;
  }
  function activity() {
    const { running, queued } = sm.snapshot();
    return { busy: !!(running || queued || target || opts.busy()) };
  }
  function input(text: string, images?: Picture[]) {
    if (closed) throw new Error("会话已关闭。");
    // Pi 已先执行注册的命令。剩下的斜杠输入不能交给宿主模型。
    if (images?.length) text = imageQuestion(text, images.length);
    if (text.trimStart().startsWith("/")) {
      ctx.ui.notify("未识别的命令，请用 /aoa:bot thread 查看会话。", "warning");
      return true;
    }
    const before = selected();
    let activeId = before;
    transaction(db, () => {
      const id = target ?? before ?? sm.ensure(`topic:${randomUUID()}`, "聊天");
      activeId = id;
      if (before !== id) sm.select(id);
      sm.accept({ id, key: `input:${randomUUID()}`, kind: "input", text, images });
    });
    try {
      if (selected() !== before) divider();
      show(card("你", text));
      if (images?.length) ctx.ui.notify(imageNotice, "info");
      if (activeId !== undefined) {
        const interrupted = sm.snapshot().sessions.find((s) => s.id === activeId)?.interrupted;
        if (interrupted) {
          const queuedCount = Number(
            db
              .prepare("SELECT count(*) AS n FROM sm_events WHERE session_id=? AND kind='input' AND status='queued'")
              .get(activeId)?.n ?? 0,
          );
          show(
            `会话 ${activeId} 已暂停，你的话已排队（共 ${queuedCount} 条）。检查后用 /aoa:bot thread resolve ${interrupted} 继续，或用 /aoa:bot thread new 开新会话。`,
          );
        }
      }
      opts.paint();
    } catch (error) {
      ctx.ui.notify(`已保存。请用 /aoa:bot thread ${selected()} 重画。\n${error}`, "error");
    }
    return true;
  }

  function unread(apps = [...mailApps]) {
    return db
      .prepare(
        `
      SELECT o.app,o.id,o.job_id,o.kind,o.body,i.payload FROM outbox o
      LEFT JOIN inbox i ON o.job_id=i.id AND o.app=i.app
      WHERE o.status='unread' AND o.app IN (SELECT value FROM json_each(?)) ORDER BY o.id
    `,
      )
      .all(JSON.stringify(apps)) as SessionMail[];
  }
  function consume(app: string, id: number) {
    if (
      !mailApps.has(app) ||
      !db.prepare("UPDATE outbox SET status='read' WHERE id=? AND app=? AND status='unread'").run(id, app)
        .changes
    )
      throw new Error("找不到这项未读输出。");
  }
  const mailCard = (mail: SessionMail) =>
    appOf(mail.app)?.mail?.card?.(mail) ?? card(`${appName(mail.app)} · 任务 #${mail.job_id}`, clean(mail.body));
  function readMail(mail: SessionMail) {
    const view = appOf(mail.app)?.mail;
    if (view?.open) return view.open(mail);
    show(mailCard(mail));
    consume(mail.app, mail.id);
  }
  /** 打开任务的结果。未读的显示后标为已读，看过的可以再看。没有结果时返回 undefined。 */
  function result(job: number): { view: Display | void } | undefined {
    const next = unread().find((mail) => mail.job_id === job);
    if (next) return { view: readMail(next) };
    const seen = db
      .prepare(
        `SELECT o.app,o.id,o.job_id,o.kind,o.body,i.payload FROM outbox o JOIN inbox i ON o.job_id=i.id AND o.app=i.app
        WHERE o.job_id=? AND o.app IN (SELECT value FROM json_each(?)) ORDER BY o.id DESC LIMIT 1`,
      )
      .get(job, JSON.stringify([...mailApps])) as SessionMail | undefined;
    if (seen) return { view: mailCard(seen) };
  }
  /** 每次轮询后展示应当主动送达的输出。一个应用出错不影响其他应用。 */
  function deliver() {
    for (const app of live) {
      try {
        if (app.mail?.deliver) app.mail.deliver();
        else if (app.capabilities?.includes("deliver")) deliverNext(app.id);
      } catch (error) {
        if (!opts.report) throw error;
        opts.report(error);
      }
    }
  }
  /** 空闲时展示一条。画不出来的留在未读，不挡住后面的。 */
  function deliverNext(app: string) {
    if (!mailApps.has(app) || sm.snapshot().running || opts.busy()) return;
    let failure: unknown;
    for (const mail of unread([app])) {
      try {
        return readMail(mail);
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure) throw failure;
  }
  /** 未读清单。打开由宿主按任务号处理。 */
  function outbox(): Display {
    if (!mailApps.size) return "Outbox 暂无输出，应用已停用或未安装。";
    const items = unread();
    if (!items.length) return "Outbox 暂无新输出。用 /aoa:alwayson inbox 查看任务。";
    return {
      title: "Outbox · 待查看",
      badge: `${items.length} 项未读`,
      badgeTone: "warning",
      rows: items.map((m) => ({
        label: `#${m.job_id}`,
        ...(appOf(m.app)?.mail?.describe?.(m) ?? { text: `${m.app} · 任务 #${m.job_id}`, tone: "accent" as const }),
      })),
      hint: "/aoa:alwayson outbox 任务号 查看内容",
    };
  }

  function threads(): Card {
    const counts = new Map<number, number>();
    for (const item of unread()) {
      const id = appOf(item.app)?.mail?.session?.(item);
      if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    const { selectedId, sessions } = sm.snapshot();
    const morningIds = new Set(
      db.prepare("SELECT id FROM sm_sessions WHERE kind='morning'").all().map((r) => Number(r.id)),
    );
    const visibleSessions = sessions.filter((s) => !morningIds.has(s.id));
    const phoneCurrent = activeRemoteRoutes(db);
    const remoteIds = new Set(
      db.prepare("SELECT id FROM sm_sessions WHERE kind='remote'").all().map((r) => Number(r.id)),
    );
    const working = live.flatMap((app) => app.status?.() ?? []);
    return {
      title: "会话 · ▶ 终端当前 · 📱 手机当前",
      badge: visibleSessions.length ? `${visibleSessions.length} 个会话` : "暂无会话",
      badgeTone: "brand",
      rows: visibleSessions.length
        ? visibleSessions.map((s) => {
            const unreadCount = s.unread + (counts.get(s.id) ?? 0);
            const parts = [
              new Date(s.updatedAt).toLocaleString("zh-CN"),
              `${unreadCount} 项未读`,
            ];
            if (s.storage === "unavailable") parts.push("历史不可用，请恢复备份或新建会话");
            if (s.interrupted) parts.push(`中断 · 请检查后 /aoa:bot thread resolve ${s.interrupted}`);
            for (const { session, detail } of working) if (session === s.id && detail) parts.push(detail);
            if (s.id === selectedId) parts.push("终端当前");
            if (phoneCurrent.has(s.id)) parts.push("手机当前");
            else if (remoteIds.has(s.id)) parts.push("手机");
            if (readOnly.has(s.id)) parts.push(readOnly.get(s.id)!);
            const tone =
              s.storage === "unavailable"
                ? ("error" as const)
                : s.interrupted
                  ? ("warning" as const)
                  : s.id === selectedId
                    ? ("brand" as const)
                    : unreadCount > 0
                      ? ("accent" as const)
                      : undefined;
            const prefix = `${s.id === selectedId ? "▶ " : ""}${phoneCurrent.has(s.id) ? "📱 " : ""}`;
            return {
              label: `${prefix}${s.id}`,
              text: s.title,
              tone,
              detail: parts.join(" · "),
            };
          })
        : [{ text: "输入消息开始聊天。", tone: "muted" }],
      hint: "/aoa:bot thread 编号 切换（手机会话只读查看）    /aoa:bot thread new 标题 新建",
    };
  }
  function status(current = false) {
    const { selectedId, sessions } = sm.snapshot();
    const session = sessions.find((s) => s.id === (current ? selectedId : (target ?? selectedId)));
    if (!session) return "/aoa:bot thread new 开始新话题";
    const label = `${session.id} · ${session.title}`;
    if (!current && target)
      return (
        `下一条回复给 ${label}` +
        (selectedId ? `，继续原话题用 /aoa:bot thread ${selectedId}` : "，换话题用 /aoa:bot thread new")
      );
    if (session.storage === "unavailable") return `${label} · 请恢复历史或 /aoa:bot thread new`;
    if (session.interrupted) return `${label} · 已暂停，检查后 /aoa:bot thread resolve ${session.interrupted}`;
    if (readOnly.has(session.id)) return `${label} · ${readOnly.get(session.id)} · 输入用于聊天`;
    return label;
  }
  function renderStream() {
    ctx.ui.setWidget(
      "thread-stream",
      stream?.visible ? [`◆ ${agentName} · ${clean(stream.text) || "思考中…"}`] : undefined,
    );
  }
  function divider() {
    target = undefined;
    if (stream) stream.visible = stream.sessionId === selected();
    renderStream();
    show(`── ◆ ${status()} ──`);
  }
  function displayHistory(id: number, preview: Preview[]) {
    for (const item of preview) {
      if (item.role === "context" && item.text.startsWith("[系统记录，非用户输入]")) continue;
      // 叫醒主智能体的任务结果也以输入的身份存着，那不是用户说的话。
      const text = item.role === "user" ? item.text.replace(JOB_REPORT_LINES, "") : item.text;
      if (!text) continue;
      const heading = item.role === "assistant" ? agentName : item.role === "user" ? "你" : "历史输出";
      show(card(heading, text));
      if (item.role === "assistant") sm.seen(id, item.eventId);
    }
    const interrupted = sm.snapshot().sessions.find((s) => s.id === id)?.interrupted;
    if (interrupted) {
      const jobs = live.flatMap((app) => app.created?.(interrupted) ?? []).map((job) => "#" + job);
      // 应用已停用时无从得知它派过什么任务。
      const known = live.some((app) => app.created);
      const created = jobs.join("、") || (known ? "无" : "请用 /aoa:alwayson inbox 核对");
      show(
        `运行中断。已创建任务 ${created}。检查后用 /aoa:bot thread resolve ${interrupted} 继续，需要重做时再输入。`,
      );
    }
  }
  let reviewedRemoteEvent: number | undefined;
  function restore(id: number) {
    const preview = sm.preview(id);
    reviewedRemoteEvent = undefined;
    if (remoteSession(id)) {
      const localId = selected();
      const phoneIds = [...activeRemoteRoutes(db)];
      const localLabel = localId ? `${localId} 号` : "无";
      const phoneLabel = phoneIds.length ? `${phoneIds.join("、")} 号` : "无";
      show(`只是查看 ${id} 号，没有切换。终端仍在 ${localLabel}，手机现在用的是 ${phoneLabel}。`);
      displayHistory(id, preview);
      reviewedRemoteEvent = sm.snapshot().sessions.find((s) => s.id === id)?.interrupted;
      return;
    }
    if (morningSession(id)) {
      const localId = selected();
      show(`只是查看每日检查 ${id} 号，没有切换。终端仍在${localId ? ` ${localId} 号` : "原处"}。`);
      displayHistory(id, preview);
      reviewedRemoteEvent = sm.snapshot().sessions.find((s) => s.id === id)?.interrupted;
      return;
    }
    sm.select(id);
    divider();
    displayHistory(id, preview);
    if (readOnly.has(id)) show(`${readOnly.get(id)}。重新启用后可继续，输入用于聊天。`);
  }
  function cancel(id = selected()) {
    const run = sm.snapshot().running;
    if (!run || run.sessionId !== id) return false;
    sm.cancel(run.runId);
    return true;
  }
  function thread(args: string): Display | void {
    if (!args) return threads();
    const next = args.match(/^new(?:\s+(.+))?$/);
    if (next) {
      const name = clean(next[1] || "聊天").trim() || "聊天";
      return restore(sm.ensure(`topic:${randomUUID()}`, name));
    }
    const id = taskNumber(args);
    if (id) return restore(id);
    const stop = args.match(/^stop(?:\s+(\d+))?$/);
    if (stop)
      return cancel(stop[1] ? Number(stop[1]) : selected())
        ? "正在停止本次运行。"
        : "这个会话没有运行中的请求。";
    const resume = args.match(/^resolve\s+(\d+)$/);
    if (resume) {
      const event = Number(resume[1]);
      const { selectedId, sessions } = sm.snapshot();
      if (
        event !== reviewedRemoteEvent &&
        !sessions.some((s) => s.id === selectedId && s.interrupted === event)
      )
        return "请先打开中断的会话，检查已有结果。";
      sm.resolve(event);
      reviewedRemoteEvent = undefined;
      return "已解除暂停。原请求不会自动重试。";
    }
    return usageOf("bot thread", "/aoa:");
  }
  function settleMorningRun(
    sessionId: number,
    outcome: { runId?: string; eventType?: string },
  ): void {
    const run = getMorningRunBySession(db, sessionId);
    if (!run || run.settled) return;
    const runKey = run.runKey;
    const dateKey = run.date;
    const isManual = run.trigger === "manual";
    const runNow = now();
    if (run.action === "notify" && run.body) {
      const body = run.body;
      transaction(db, () => {
        db.prepare(
          "INSERT INTO outbox(app, job_id, kind, body, status, created) VALUES ('core', NULL, 'morning', ?, 'read', ?)",
        ).run(body, runNow);
        const routes = [...activeRemoteRoutes(db)];
        for (const routeSessionId of routes) {
          try {
            sm.accept({
              id: routeSessionId,
              key: `morning:${runKey}:${routeSessionId}`,
              kind: "context",
              source: "timer",
              text: `[每日检查已汇报 · ${dateKey}]\n${body}`,
            });
          } catch {
            // Skip unavailable route session
          }
        }
        try {
          recordReported(db, body, "morning:" + runKey);
        } catch (error) {
          opts.report?.(error);
        }
        if (isManual) markManualOutcome(db, "notified", null, runNow);
        else markMorningOutcome(db, dateKey, "notified", null, runNow, run.digestAt);
        markMorningRunSettled(db, runKey);
      });
      show(card("每日检查", body));
      return;
    }

    if (run.action === "silent") {
      const reason = run.reason?.trim() || undefined;
      transaction(db, () => {
        if (isManual) markManualOutcome(db, "silent", reason ?? "看过了，没事", runNow);
        else markMorningOutcome(db, dateKey, "silent", reason ?? "看过了，没事", runNow, run.digestAt);
        markMorningRunSettled(db, runKey);
      });
      if (outcome.runId) sm.noteWake(outcome.runId, "看过了，没事");
      show(reason ? `每日检查：看过了，没事（${reason}）` : "每日检查：看过了，没事");
      return;
    }

    const userStopped =
      outcome.eventType === "stopped" ||
      (outcome.eventType === "interrupted" &&
        !!db.prepare("SELECT stop_notice FROM sm_sessions WHERE id=?").get(sessionId)?.stop_notice);

    const failure = dateKey === localDateKey(runNow) ? MORNING_FAILURE_TEXT : `${dateKey} 的检查没看成，请在本机查看`;
    transaction(db, () => {
      if (!userStopped) {
        db.prepare(
          "INSERT INTO outbox(app, job_id, kind, body, status, created) VALUES ('core', NULL, 'morning', ?, 'read', ?)",
        ).run(failure, runNow);
      }
      if (isManual) markManualOutcome(db, "failed", "没看成", runNow);
      else markMorningOutcome(db, dateKey, "failed", "没看成", runNow);
      markMorningRunSettled(db, runKey);
    });
    if (outcome.runId) sm.noteWake(outcome.runId, "没看成");
    show(userStopped ? "每日检查已停止。" : card("每日检查", failure));
  }
  // 旧版本能切进每日检查的会话，那里的回答不会显示。
  db.exec("UPDATE sm_selection SET selected_id=NULL WHERE selected_id IN (SELECT id FROM sm_sessions WHERE kind='morning')");
  // Reconcile any unsettled morning_runs whose sm_events already finished or expired before restart.
  const reconcileToday = localDateKey(now());
  for (const run of unsettledMorningRuns(db)) {
    if (!run.eventId || !run.sessionId) continue;
    const ev = db.prepare("SELECT status, run_id FROM sm_events WHERE id=?").get(run.eventId);
    if (!ev) continue;
    const status = String(ev.status);
    if (run.date !== reconcileToday) {
      if (status === "queued") {
        db.prepare("UPDATE sm_events SET status='stopped', payload=NULL WHERE id=? AND status='queued'").run(run.eventId);
      }
      markMorningRunSettled(db, run.runKey);
      if (ev.run_id != null) sm.noteWake(String(ev.run_id), "已过期");
      continue;
    }
    if (status === "queued" || status === "running") continue;
    settleMorningRun(run.sessionId, {
      runId: ev.run_id != null ? String(ev.run_id) : undefined,
      eventType: status,
    });
  }
  const unsubscribe = sm.subscribe((event) => {
    if (closed) return;
    if (event.type === "start")
      stream = { ...event, text: "", visible: event.sessionId === selected() && !target };
    else if (event.type === "delta") {
      if (stream?.runId !== event.runId) return;
      stream.text = (stream.text + event.text).slice(-150);
    } else {
      stream = undefined;
      renderStream();
      const seenEventId = event.eventIds?.length ? Math.max(...event.eventIds) : event.eventId;
      const eventIds = event.eventIds?.length ? event.eventIds : [event.eventId];
      if (morningSession(event.sessionId)) {
        settleMorningRun(event.sessionId, {
          runId: event.runId,
          eventType: event.type,
        });
        opts.paint();
        return;
      }
      const background = eventIds.some((id) => isBackgroundSource(eventSource(id)));
      if (event.type === "completed" && background) {
        try {
          recordReported(db, event.text, "session:" + event.sessionId);
        } catch (error) {
          opts.report?.(error);
        }
      }
      if (event.sessionId !== selected() || target) {
        const notice =
          event.type === "completed"
            ? "有新回复"
            : event.type === "failed"
              ? "运行失败"
              : (event.type as string) === "stopped"
                ? "已停止"
                : "运行中断";
        ctx.ui.notify(`会话 ${event.sessionId} ${notice}。/aoa:bot thread ${event.sessionId}`, "info");
      } else if (event.type === "completed") {
        show(card(agentName, event.text));
        sm.seen(event.sessionId, seenEventId);
      } else if ((event.type as string) === "stopped") {
        show(card("已停止", event.text));
      } else {
        const tip =
          event.type === "interrupted" ? ` 用 /aoa:bot thread ${event.sessionId} 检查并恢复。` : "";
        show(card("运行未完成", event.text + tip));
      }
      opts.paint();
      return;
    }
    if (stream.visible) renderStream();
  });
  function fullJobLabel(app: string, kind: string, source: string) {
    const rawLabel = (opts.jobLabel?.(app, kind, source) ?? `${app} · 任务`).replace(/\s+/g, " ").trim();
    const name = appName(app);
    const hasAppName =
      rawLabel.toLowerCase().includes(name.toLowerCase()) ||
      rawLabel.toLowerCase().includes(app.toLowerCase());
    return hasAppName ? rawLabel : `${name} · ${rawLabel}`;
  }
  function formatJobReport(id: number, app: string, kind: string, source: string, status: string, followUp: boolean) {
    const fullLabel = fullJobLabel(app, kind, source);
    const statusClause = jobStates[status] ?? status;
    const hint =
      status === "done" || status === "failed"
        ? `手机发 /alwayson inbox ${id}，终端用 /aoa:alwayson inbox ${id} 查看。`
        : status === "unknown"
          ? `请在终端用 /aoa:alwayson inbox ${id} 核对。`
          : "";
    const prefix = `[系统记录，非用户输入] 任务 #${id}（`;
    const suffix = `）${statusClause}。${hint}${followUp ? "请用 task_result 看结果，再简短告诉用户，需要时接着做。" : ""}`;
    const budget = Math.max(1, 200 - Array.from(prefix).length - Array.from(suffix).length);
    const chars = Array.from(fullLabel);
    const label = chars.length > budget ? chars.slice(0, Math.max(0, budget - 1)).join("") + "…" : fullLabel;
    return `${prefix}${label}${suffix}`;
  }
  const REPORT_RETRY_MS = [5_000, 30_000, 120_000, 600_000];
  /** 写回失败、等待重试的任务。只存在内存里，重启后重新计次。 */
  const reportRetries = new Map<number, { tries: number; errors: number; due: number }>();
  /**
   * 把源自对话的任务终态写回原会话。一般只留一条记录，等用户下次说话。
   * 应用声明了要跟进的，做完或失败时叫醒主智能体一次。
   */
  function reportFinishedJobs(): number {
    if (closed) return 0;
    // 叫醒还在排队、会话却暂停了，就改成普通记录，否则宿主会一直算忙。
    db.prepare(
      `UPDATE sm_events SET kind='context', status='pending'
       WHERE kind='input' AND status='queued' AND source_key LIKE 'job-result:%'
         AND session_id IN (SELECT session_id FROM sm_events WHERE status='interrupted')`,
    ).run();
    const rows = db
      .prepare(
        `
        SELECT id, app, kind, payload, status, origin_session_id, origin_followup FROM inbox
        WHERE origin_session_id IS NOT NULL
          AND status IN ('done','failed','cancelled','denied','unknown')
          AND (reported_status IS NULL OR (reported_status='unknown' AND status<>'unknown'))
        ORDER BY id
        `,
      )
      .all() as { id: number; app: string; kind: string; payload: string; status: string; origin_session_id: number; origin_followup: number }[];
    if (!rows.length) return 0;
    const sessions = new Map(sm.snapshot().sessions.map((s) => [s.id, s]));
    // 用户自己停下的不用跟进。结果未知的等核对完再说，免得叫醒两次。
    // 只有用户在对话里引出的任务才跟进。命令派出的用户自己会看，被叫醒后自己派的再叫醒会没完没了。
    // 会话已暂停时排队的输入会让宿主一直算忙，所以也只留记录。
    const wakesModel = (row: (typeof rows)[number]) =>
      ["done", "failed"].includes(row.status) &&
      !!row.origin_followup &&
      !sessions.get(Number(row.origin_session_id))?.interrupted &&
      !!opts.followUp?.(row.app, row.kind);
    // 只留记录的先写。夹在两个叫醒之间的记录会把它们断成两次运行。
    rows.sort((a, b) => Number(wakesModel(a)) - Number(wakesModel(b)));
    let reported = 0;
    for (const row of rows) {
      if ((reportRetries.get(row.id)?.due ?? 0) > now()) continue;
      const originId = Number(row.origin_session_id);
      const status = String(row.status);
      const targetSession = sessions.get(originId);
      if (!targetSession || targetSession.storage === "unavailable") {
        try {
          db.prepare("UPDATE inbox SET reported_status=? WHERE id=?").run(status, row.id);
        } catch {
          // ignore
        }
        opts.report?.(`任务 #${row.id} 无法回写原会话 #${originId}：会话不可用或不存在`);
        continue;
      }
      let source = "";
      try {
        source = String(JSON.parse(row.payload)?.source ?? "");
      } catch {
        source = "";
      }
      try {
        transaction(db, () => {
          const followUp = wakesModel(row);
          const text = formatJobReport(Number(row.id), String(row.app), String(row.kind), source, status, followUp);
          sm.accept({
            id: originId,
            key: `job-result:${row.id}:${status}`,
            kind: followUp ? "input" : "context",
            source: "job",
            text,
          });
          db.prepare("UPDATE inbox SET reported_status=? WHERE id=?").run(status, row.id);
        });
        reportRetries.delete(row.id);
        reported++;
      } catch (error) {
        const last = reportRetries.get(row.id) ?? { tries: 0, errors: 0 };
        const wait = REPORT_RETRY_MS[Math.min(last.tries, REPORT_RETRY_MS.length - 1)];
        const errors = last.errors + Number(!isTransientDbError(error));
        reportRetries.set(row.id, { tries: last.tries + 1, errors, due: now() + wait });
        if (errors >= 5) {
          try {
            db.prepare("UPDATE inbox SET reported_status=? WHERE id=?").run(status, row.id);
          } catch {
            continue;
          }
          reportRetries.delete(row.id);
          opts.report?.(`任务 #${row.id} 无法回写原会话 #${originId}，不再重试：${error}`);
        } else if (!last.tries) {
          opts.report?.(`任务 #${row.id} 暂时无法回写原会话 #${originId}，稍后重试：${error}`);
        }
      }
    }
    return reported;
  }
  function enqueueCheck(trigger: "daily" | "manual", currentNow: number): number {
    const today = localDateKey(currentNow);
    const runKey = trigger === "manual" ? `${today}:manual:${randomUUID().slice(0, 8)}` : today;
    const state = readMorningState(db);
    const digestAt = currentNow;
    const sinceMs = state.seenAt ?? digestAt - 24 * 60 * 60 * 1000;
    const digest = buildMorningDigest(db, live, sinceMs, digestAt, opts.jobLabel);
    return transaction(db, () => {
      const id = sm.ensure(`morning:${runKey}`, `每日检查 ${today}`, "morning");
      const eventId = sm.accept({
        id,
        key: `morning:${runKey}`,
        kind: "input",
        source: "timer",
        text: `${digest}\n\n请只看上面的数据和必要的记忆，判断今天是否需要打扰用户。必须调用一次 morning_report 工具提交结论（notify 或 silent）。`,
      });
      recordMorningRun(db, { runKey, date: today, trigger, sessionId: id, eventId, digestAt });
      return id;
    });
  }
  function runMorningCheck(): boolean {
    if (closed) return false;
    const currentNow = now();
    const verdict = shouldRunMorning(db, currentNow);
    const today = localDateKey(currentNow);
    if (verdict === "skip") {
      markMorningOutcome(db, today, "skipped", "跳过", currentNow);
      return false;
    }
    if (verdict !== "run") return false;
    const snap = sm.snapshot();
    if (snap.running || sm.hasRunnableQueued() || opts.busy()) return false;
    if (db.prepare("SELECT 1 FROM sm_events WHERE source_key=?").get(`morning:${today}`)) return false;
    return enqueueCheck("daily", currentNow) > 0;
  }
  function runCheckNow(): { ok: boolean; message: string } {
    if (closed) return { ok: false, message: "会话已关闭，无法执行每日检查。" };
    const snap = sm.snapshot();
    if (snap.running || sm.hasRunnableQueued() || opts.busy()) {
      return { ok: false, message: "当前正在忙碌或有排队消息，请稍后再试 /aoa:alwayson check now。" };
    }
    if (unsettledMorningRuns(db).length > 0) {
      return { ok: false, message: "上一次每日检查还未结束，请稍后再试。" };
    }
    enqueueCheck("manual", now());
    return { ok: true, message: "开始看了" };
  }
  return {
    useApps,
    remote,
    wake,
    wakes: (limit = 10) => sm.wakes(limit),
    selectedSessionId: () => selected(),
    reportFinishedJobs,
    runMorningCheck,
    runCheckNow,
    destination: () => (target ? status() : undefined),
    currentSession: () => status(true),
    activity,
    deliver,
    input,
    outbox,
    result,
    thread,
    status,
    cancel,
    completeThread(prefix: string) {
      const { sessions: all, running } = sm.snapshot();
      const sessions = all.filter((s) => !morningSession(s.id));
      return completions(
        [
          "new ",
          "stop",
          ...sessions.map((s) => String(s.id)),
          ...sessions.filter((s) => s.interrupted).map((s) => `resolve ${s.interrupted}`),
          ...(running ? [`stop ${running.sessionId}`] : []),
        ],
        prefix,
      );
    },
    completeOutbox: (prefix: string) => completions([...new Set(unread().map((m) => String(m.job_id)))], prefix),
    model: () =>
      ctx.model ? `${ctx.model.provider}/${ctx.model.id}:${pi.getThinkingLevel()}` : readModel(),
    start() {
      const { selectedId, sessions } = sm.snapshot();
      if (selectedId && sessions.some((s) => s.id === selectedId && s.storage !== "unavailable"))
        restore(selectedId);
      else show(threads());
    },
    close() {
      if (closed) return closed;
      unsubscribe();
      target = undefined;
      closed = sm.close();
      ctx.ui.setWidget("thread-stream", undefined);
      return closed;
    },
  };
}
