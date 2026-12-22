import { migrateSessionInputs } from "./migrate.ts";
import { startCall } from "./calls.ts";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
  ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { clean, type Card } from "../channels/tui/cards.ts";
import { agentName, mainPrompt, readModel, readText, newsEnabled, wordsEnabled } from "../core/config.ts";
import { notes } from "../core/notes.ts";
import { transaction } from "./db.ts";
import { loadApp } from "./registry.ts";
import type * as WordSessions from "../apps/words/database/words-session.ts";
import {
  createPiRuntime,
  openSessionManager,
  pendingSessions,
  type Attempt,
  type Runtime,
  type Preview,
} from "./sessions/index.ts";

type Display = string | Card;
export type SessionMail = {
  app: string;
  kind: string;
  id: number;
  job_id: number | null;
  body: string;
  payload: string | null;
};

export type SessionBridge = {
  sm: Pick<
    ReturnType<typeof openSessionManager>,
    "snapshot" | "bind" | "ensure" | "lookup" | "select" | "preview" | "accept"
  >;
  selected(): number | undefined;
  divider(): void;
  displayHistory(id: number, preview: Preview[]): void;
  activity(): { busy: boolean; answering: boolean };
  target(session: number): void;
  closed(): boolean;
  unread(): SessionMail[];
  consume(id: number): void;
  inputOwner(id?: number): void;
};

export type HostOptions = {
  db: DatabaseSync;
  unit: "day" | "minute";
  ctx: ExtensionContext;
  pi: ExtensionAPI;
  show(content: Display): void;
  readBrief?(title: string, text: string): Promise<void>;
  paint(): void;
  busy(): boolean;
  mailApps?: readonly string[];
  webOnly?: boolean;
  timer?(args: string): Card | string;
  quizUnavailable?(): string;
  submitted?(text: string, id: number): Card;
  approvals?(): Display;
  enqueueTool?(dispatch: (callId: string, request: string, quiz: boolean) => string): ToolDefinition;
  runtime?: Runtime;
  modelRuntime?: ModelRuntime;
  identityVersion?: string;
};

function wordsSessions(): typeof WordSessions | undefined {
  return wordsEnabled() ? loadApp("words")?.sessions : undefined;
}

export function assertCanDisable(db: DatabaseSync) {
  const pending = pendingSessions(db).map((id) => `会话 ${id}`);
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='inbox'").get()) {
    const scoped = db.prepare("SELECT 1 FROM pragma_table_info('inbox') WHERE name='app'").get();
    const owner = scoped ? "app" : "kind";
    const news = db
      .prepare(
        `
      SELECT id FROM inbox WHERE ${owner}='news' AND (status IN ('pending','running','unknown')
        OR id IN (SELECT job_id FROM outbox WHERE ${owner}='news' AND status='unread'))
    `,
      )
      .all();
    for (const row of news) pending.push(`News 任务 #${row.id}，请启用 AOA_NEWS=on`);
  }
  pending.push(...(wordsSessions()?.pending(db) ?? []));
  if (pending.length) throw new Error(`请用 AOA_SESSIONS=on just aoa 处理完再停用。\n${pending.join("、")}`);
}

export function checkLegacyWorkspace() {
  if (!existsSync("context/memory.db")) return;
  const db = new DatabaseSync("context/memory.db", { readOnly: true });
  try {
    assertCanDisable(db);
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  try {
    checkLegacyWorkspace();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}

function completions(values: string[], prefix: string) {
  const matches = values.filter((v) => v.startsWith(prefix.trimStart()) && v !== prefix.trim());
  return matches.length ? matches.map((value) => ({ value, label: value })) : null;
}

function card(title: string, text: string): Card {
  return { title, rows: [{ text }] };
}

export async function openSessionHost(opts: HostOptions) {
  const { db, ctx, pi, show } = opts;
  const adapter = wordsSessions();
  const mailApps = new Set(opts.mailApps);
  if (adapter) mailApps.add("words");
  else mailApps.delete("words");
  if (newsEnabled()) mailApps.add("news");
  else mailApps.delete("news");
  const paused = "Words 已停用，练习只读。重新启用后可继续作答。";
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
      configure(attempt) {
        if (!ctx.model) throw new Error(`请先设置${agentName}模型。`);
        return {
          model: ctx.model,
          thinkingLevel: pi.getThinkingLevel(),
          systemPrompt: mainPrompt(readText("core/prompts/main-agent.system.md"), notes(db).name),
          tools: remoteSession(attempt.sessionId) ? [] : (words?.tools(attempt) ?? []),
        };
      },
    }));
  adapter?.install(db);
  const sm = openSessionManager({ db, root: resolve("context/sessions"), runtime });
  let target: number | undefined;
  let stream: (Attempt & { text: string; visible: boolean }) | undefined;
  let closed: Promise<void> | undefined;

  function remoteSession(id: number) {
    return !!db.prepare("SELECT 1 FROM sm_sessions WHERE id=? AND kind='remote'").get(id);
  }
  function remoteEvent(eventId: number) {
    return db
      .prepare(
        `
      SELECT e.session_id, e.status FROM sm_events e JOIN sm_sessions s ON s.id=e.session_id
      WHERE e.id=? AND e.kind='input' AND s.kind='remote' AND e.source_key LIKE 'remote:%'
    `,
      )
      .get(eventId);
  }
  const remote = {
    submit(binding: string, key: string, text: string) {
      return transaction(db, () => {
        const id = sm.ensure("remote:" + binding, "远程私聊", "remote");
        return sm.accept({ id, key: "remote:" + key, kind: "input", text });
      });
    },
    finished(event: number) {
      const row = remoteEvent(event);
      return !!row && !["queued", "running"].includes(String(row.status));
    },
    result(event: number) {
      const row = remoteEvent(event);
      if (!row) return;
      const id = Number(row.session_id);
      if (row.status === "completed") {
        try {
          const text = sm.reply(id, event);
          if (text) return text;
        } catch {
          return "无法读取回复，请在本机检查会话 #" + id + "。";
        }
      }
      return "本次对话未完成，请在本机检查会话 #" + id + "。";
    },
  };

  function selected() {
    return sm.snapshot().selectedId;
  }
  migrateSessionInputs(db);
  const words = adapter?.attach(opts, {
    sm,
    selected,
    divider,
    displayHistory,
    activity,
    target(session) {
      target = session;
    },
    closed: () => !!closed,
    unread: () => unread(["words"]),
    consume: (id) => consume("words", id),
    inputOwner(id) {
      if (!id) db.prepare("DELETE FROM sm_app_inputs WHERE app='words'").run();
      else db.prepare("INSERT OR REPLACE INTO sm_app_inputs(app, session_id) VALUES ('words', ?)").run(id);
    },
  });
  const readOnly = words
    ? undefined
    : db.prepare("SELECT session_id FROM sm_app_inputs WHERE app='words'").get()?.session_id;
  function activity(): { busy: boolean; answering: boolean } {
    const { running, queued } = sm.snapshot();
    return { busy: !!(running || queued || target || opts.busy()), answering: !!words?.answering() };
  }
  function input(text: string) {
    if (closed) throw new Error("会话已关闭。");
    // Pi 已先执行注册的命令。剩下的斜杠输入不能交给宿主模型。
    if (text.trimStart().startsWith("/")) {
      ctx.ui.notify("未识别的命令，请用 /aoa:thread 查看会话。", "warning");
      return true;
    }
    const before = selected();
    const answer = words?.input(text);
    if (answer === undefined) {
      transaction(db, () => {
        const id = target ?? before ?? sm.ensure(`topic:${randomUUID()}`, "聊天");
        if (before !== id) sm.select(id);
        sm.accept({ id, key: `input:${randomUUID()}`, kind: "input", text });
      });
    }
    try {
      if (selected() !== before) divider();
      show(answer ?? card("你", text));
      opts.paint();
    } catch (error) {
      ctx.ui.notify(`已保存。请用 /aoa:thread open ${selected()} 重画。\n${error}`, "error");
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
  function readMail(mail: SessionMail) {
    if (mail.app === "words") return words!.open(mail, true);
    const news = mail.app === "news";
    const title = news ? `News · 简报通知 · 输出 #${mail.id} · /aoa:news open` : `${mail.app} · #${mail.id}`;
    const text = clean(mail.body);
    function markRead() {
      if (!closed) consume(mail.app, mail.id);
    }
    if (news && opts.readBrief) return opts.readBrief(title, text).then(markRead);
    show(card(title, text));
    markRead();
  }
  function outbox(args: string): Display | void | Promise<void> {
    if (!mailApps.size) return "Outbox 暂无输出，应用已停用或未安装。";
    const items = unread();
    if (!items.length) return "Outbox 暂无新输出。用 /aoa:inbox 查看任务。";
    if (args === "list") {
      return {
        title: "Outbox · 待查看",
        badge: `${items.length} 项未读`,
        badgeTone: "warning",
        rows: items.map((m) => {
          const label = `#${m.id}`;
          if (m.app === "words") return { label, ...words!.describe(m) };
          const name = m.app === "news" ? "News · 简报通知" : m.app;
          return { label, text: `${name} · 任务 #${m.job_id}`, tone: "accent" };
        }),
        hint: "/aoa:outbox open 输出编号    /aoa:outbox 打开下一项",
      };
    }
    const number = args.match(/^open\s+(\d+)$/);
    if (args && !number) return "用法 /aoa:outbox list 或 /aoa:outbox open 输出编号";
    const next =
      opts.webOnly && words?.answering()
        ? (items.find((m) => m.app !== "words" || m.kind !== "quiz") ?? items[0])
        : items[0];
    const mail = number ? items.find((m) => m.id === Number(number[1])) : next;
    if (!mail) return "没有这项未读输出。";
    return readMail(mail);
  }

  function threads(): Card {
    const counts = new Map<number, number>();
    for (const item of unread()) {
      if (item.app !== "words") continue;
      const id = words!.owner(item);
      if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    const { selectedId, sessions } = sm.snapshot();
    const detail = words?.detail();
    return {
      title: "会话 · ▶ 当前",
      badge: sessions.length ? `${sessions.length} 个会话` : "暂无会话",
      badgeTone: "brand",
      rows: sessions.length
        ? sessions.map((s) => {
            const unreadCount = s.unread + (counts.get(s.id) ?? 0);
            const parts = [
              new Date(s.updatedAt).toLocaleString("zh-CN"),
              `${unreadCount} 项未读`,
            ];
            if (s.storage === "unavailable") parts.push("历史不可用，请恢复备份或新建会话");
            if (s.interrupted) parts.push(`中断 · 请检查后 /aoa:thread resolve ${s.interrupted}`);
            if (detail?.session === s.id) parts.push(detail.text);
            if (readOnly === s.id) parts.push("练习只读");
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
            return {
              label: `${s.id === selectedId ? "▶ " : ""}${s.id}`,
              text: s.title,
              tone,
              detail: parts.join(" · "),
            };
          })
        : [{ text: words ? "输入消息或用 /aoa:words open 开始练习。" : "输入消息开始聊天。", tone: "muted" }],
      hint: "/aoa:thread new [标题]    /aoa:thread open 编号    /aoa:thread stop",
    };
  }
  function status(current = false) {
    const { selectedId, sessions } = sm.snapshot();
    const session = sessions.find((s) => s.id === (current ? selectedId : (target ?? selectedId)));
    if (!session) return "/aoa:thread new 开始新话题";
    const label = `${session.id} · ${session.title}`;
    if (!current && target)
      return (
        `下一条回复给 ${label}` +
        (selectedId ? `，继续原话题用 /aoa:thread open ${selectedId}` : "，换话题用 /aoa:thread new")
      );
    if (session.storage === "unavailable") return `${label} · 请恢复历史或 /aoa:thread new`;
    if (session.interrupted) return `${label} · 已暂停，检查后 /aoa:thread resolve ${session.interrupted}`;
    if (readOnly === session.id) return label + " · 练习只读 · 输入用于聊天";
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
      const heading = item.role === "assistant" ? agentName : item.role === "user" ? "你" : "历史输出";
      show(card(heading, item.text));
      if (item.role === "assistant") sm.seen(id, item.eventId);
    }
    const interrupted = sm.snapshot().sessions.find((s) => s.id === id)?.interrupted;
    if (interrupted) {
      const jobs = words?.jobs(interrupted) ?? "请启用 Words 查看";
      show(
        `运行中断。已创建任务 ${jobs}。检查后用 /aoa:thread resolve ${interrupted} 继续，需要重做时再输入。`,
      );
    }
  }
  let reviewedRemoteEvent: number | undefined;
  function restore(id: number) {
    const preview = sm.preview(id);
    reviewedRemoteEvent = undefined;
    if (remoteSession(id)) {
      show("远程私聊 #" + id + " · 只读预览，终端输入仍发往原话题。");
      displayHistory(id, preview);
      reviewedRemoteEvent = sm.snapshot().sessions.find((s) => s.id === id)?.interrupted;
      return;
    }
    sm.select(id);
    divider();
    displayHistory(id, preview);
    if (readOnly === id) show(paused);
    words?.restore();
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
    const open = args.match(/^open\s+(\d+)$/);
    if (open) return restore(Number(open[1]));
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
    return "用法 /aoa:thread new [标题]、/aoa:thread open 编号、/aoa:thread stop [编号]、/aoa:thread resolve 事件编号";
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
      if (event.sessionId !== selected() || target) {
        const notice =
          event.type === "completed" ? "有新回复" : event.type === "failed" ? "运行失败" : "运行中断";
        ctx.ui.notify(`会话 ${event.sessionId} ${notice}。/aoa:thread open ${event.sessionId}`, "info");
      } else if (event.type === "completed") {
        show(card(agentName, event.text));
        sm.seen(event.sessionId, event.eventId);
      } else {
        const tip =
          event.type === "interrupted" ? ` 用 /aoa:thread open ${event.sessionId} 检查并恢复。` : "";
        show(card("运行未完成", event.text + tip));
      }
      opts.paint();
      return;
    }
    if (stream.visible) renderStream();
  });
  return {
    remote,
    telegram: words?.telegram,
    web: words?.web,
    destination: () => (target ? status() : undefined),
    currentSession: () => status(true),
    round: () => words?.round(),
    activity,
    deliver: () => words?.deliver(),
    denied: (id: number) => (words ? words.denied(id) : paused),
    input,
    quiz: () => words?.quiz() ?? paused,
    outbox,
    thread,
    status,
    cancel,
    done: () => words?.done() ?? paused,
    skip: () => words?.skip() ?? paused,
    back: () => words?.back() ?? paused,
    completeThread(prefix: string) {
      const { sessions, running } = sm.snapshot();
      return completions(
        [
          "new ",
          "open ",
          "stop",
          ...sessions.map((s) => `open ${s.id}`),
          ...sessions.filter((s) => s.interrupted).map((s) => `resolve ${s.interrupted}`),
          ...(running ? [`stop ${running.sessionId}`] : []),
        ],
        prefix,
      );
    },
    completeOutbox: (prefix: string) => completions(["list", ...unread().map((m) => `open ${m.id}`)], prefix),
    model: () =>
      ctx.model ? `${ctx.model.provider}/${ctx.model.id}:${pi.getThinkingLevel()}` : readModel("main-agent"),
    start() {
      words?.reconcile();
      const { selectedId, sessions } = sm.snapshot();
      if (selectedId && sessions.some((s) => s.id === selectedId && s.storage !== "unavailable"))
        restore(selectedId);
      else show(threads());
    },
    close() {
      if (closed) return closed;
      unsubscribe();
      target = undefined;
      closed = sm.close().then(() => words?.close());
      ctx.ui.setWidget("thread-stream", undefined);
      return closed;
    },
  };
}
