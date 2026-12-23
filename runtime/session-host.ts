import { migrateSessionInputs } from "./migrate.ts";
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
import { transaction } from "./db.ts";
import type { Display, LiveApp } from "./app-api.ts";
import { appName } from "./registry.ts";
import {
  createPiRuntime,
  openSessionManager,
  type Attempt,
  type Runtime,
  type Preview,
} from "./sessions/index.ts";

export type SessionMail = {
  app: string;
  kind: string;
  id: number;
  job_id: number | null;
  body: string;
  payload: string | null;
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
  runtime?: Runtime;
  modelRuntime?: ModelRuntime;
  identityVersion?: string;
};

function completions(values: string[], prefix: string) {
  const matches = values.filter((v) => v.startsWith(prefix.trimStart()) && v !== prefix.trim());
  return matches.length ? matches.map((value) => ({ value, label: value })) : null;
}

function card(title: string, text: string): Card {
  return { title, rows: [{ text }] };
}

export async function openSessionHost(opts: HostOptions) {
  const { db, ctx, pi, show } = opts;
  let live: readonly LiveApp[] = [];
  const appOf = (id: string) => live.find((app) => app.id === id);
  const mailApps = new Set<string>();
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
        const { apps, tools } = equip(attempt);
        return {
          model: ctx.model,
          thinkingLevel: pi.getThinkingLevel(),
          systemPrompt: systemPrompt(db, apps),
          tools: remoteSession(attempt.sessionId) ? [] : tools,
        };
      },
    }));
  /** 本次运行的提示词和工具。读不出或与登记不符的应用本次缺席，不影响对话。 */
  function equip(attempt: Attempt) {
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
        tools.push(...own);
        return ready;
      } catch (error) {
        opts.report?.(error);
        return { ...app, prompt: undefined, toolUses: undefined };
      }
    });
    return { apps, tools };
  }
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
  });
  try {
    live = opts.open?.(sessionsFor) ?? [];
  } catch (error) {
    await sm.close();
    throw error;
  }
  for (const { id, capabilities, channels } of live)
    if (capabilities?.includes("mail") && channels?.includes("tui")) mailApps.add(id);
  /** 停用的应用留下的会话，编号对应应用名。 */
  const readOnly = new Map(
    db
      .prepare("SELECT app, session_id FROM sm_app_inputs")
      .all()
      .filter((row) => !appOf(String(row.app)))
      .map((row) => [Number(row.session_id), `${appName(String(row.app))} ${opts.absence?.(String(row.app)) ?? "已停用"} · 只读`]),
  );
  function activity() {
    const { running, queued } = sm.snapshot();
    return { busy: !!(running || queued || target || opts.busy()) };
  }
  function input(text: string) {
    if (closed) throw new Error("会话已关闭。");
    // Pi 已先执行注册的命令。剩下的斜杠输入不能交给宿主模型。
    if (text.trimStart().startsWith("/")) {
      ctx.ui.notify("未识别的命令，请用 /aoa:thread 查看会话。", "warning");
      return true;
    }
    const before = selected();
    transaction(db, () => {
      const id = target ?? before ?? sm.ensure(`topic:${randomUUID()}`, "聊天");
      if (before !== id) sm.select(id);
      sm.accept({ id, key: `input:${randomUUID()}`, kind: "input", text });
    });
    try {
      if (selected() !== before) divider();
      show(card("你", text));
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
  function outbox(args: string): Display | void {
    if (!mailApps.size) return "Outbox 暂无输出，应用已停用或未安装。";
    const items = unread();
    const describe = (m: SessionMail) =>
      appOf(m.app)?.mail?.describe?.(m) ?? { text: `${m.app} · 任务 #${m.job_id}`, tone: "accent" as const };
    if (!items.length) return "Outbox 暂无新输出。用 /aoa:inbox 查看任务。";
    if (args === "list") {
      return {
        title: "Outbox · 待查看",
        badge: `${items.length} 项未读`,
        badgeTone: "warning",
        rows: items.map((m) => {
          const { later, ...row } = describe(m);
          return { label: `#${m.id}`, ...row };
        }),
        hint: "/aoa:outbox open 输出编号    /aoa:outbox 打开下一项",
      };
    }
    const number = args.match(/^open\s+(\d+)$/);
    if (args && !number) return "用法 /aoa:outbox list 或 /aoa:outbox open 输出编号";
    const mail = number
      ? items.find((m) => m.id === Number(number[1]))
      : (items.find((m) => !describe(m).later) ?? items[0]);
    if (!mail) return "没有这项未读输出。";
    return readMail(mail);
  }

  function threads(): Card {
    const counts = new Map<number, number>();
    for (const item of unread()) {
      const id = appOf(item.app)?.mail?.session?.(item);
      if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    const { selectedId, sessions } = sm.snapshot();
    const working = live.flatMap((app) => app.status?.() ?? []);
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
            for (const { session, detail } of working) if (session === s.id && detail) parts.push(detail);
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
            return {
              label: `${s.id === selectedId ? "▶ " : ""}${s.id}`,
              text: s.title,
              tone,
              detail: parts.join(" · "),
            };
          })
        : [{ text: "输入消息开始聊天。", tone: "muted" }],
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
      const heading = item.role === "assistant" ? agentName : item.role === "user" ? "你" : "历史输出";
      show(card(heading, item.text));
      if (item.role === "assistant") sm.seen(id, item.eventId);
    }
    const interrupted = sm.snapshot().sessions.find((s) => s.id === id)?.interrupted;
    if (interrupted) {
      const jobs = live.flatMap((app) => app.created?.(interrupted) ?? []).map((job) => "#" + job);
      // 应用已停用时无从得知它派过什么任务。
      const known = live.some((app) => app.created);
      const created = jobs.join("、") || (known ? "无" : "请用 /aoa:inbox 核对");
      show(
        `运行中断。已创建任务 ${created}。检查后用 /aoa:thread resolve ${interrupted} 继续，需要重做时再输入。`,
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
