import { addonReceiver, connectTelegram } from "./telegram.ts";
import { scopedDatabase } from "./storage.ts";
import type { Provider } from "../apps/news/types.ts";
import { openIdentity } from "../core/identity.ts";
import { goalsCommand, history, installGoals, goalSummary } from "../core/goals.ts";
import { heartbeatMs, heartbeatCard, setHeartbeatState } from "./heartbeat.ts";
import { notes, remember } from "../core/notes.ts";
import { enabled, installed, loadApp } from "./registry.ts";
import { mail, transaction, version, type Action } from "./db.ts";
import { complete, type Command, type Display, type Host } from "./bridge.ts";
import { openApp, type AppSummary } from "./capabilities.ts";
import { callHistory, startCall } from "./calls.ts";
import type { DatabaseSync } from "node:sqlite";
import { type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { agentName, configureIdentity, newsEnabled, wordsEnabled } from "../core/config.ts";
import { CommandEditor } from "../channels/tui/command-editor.ts";
import { agentCard, completeAgent, inspectCommand, listAgents } from "../core/agent.ts";
import { clean, renderCard, type Card } from "../channels/tui/cards.ts";
import {
  consoleSnapshot,
  renderConsoleHeader,
  renderConsoleDashboard,
  renderConsoleFooter,
  type ConsoleApp,
} from "../channels/tui/console.ts";
import { openInspector } from "../channels/tui/inspector.ts";
import {
  appHubCard,
  appStatsCard,
  approvalsCard,
  callAuditCard,
  extractMission,
  extractRelationship,
  formatGoalsCard,
  hostPermissionsCard,
  identityCard,
  inboxListCard,
  memoryCard,
  newsOutboxCard,
  parseIdentitySections,
  type InboxJobRow,
  type WaitingApprovalRow,
} from "../channels/tui/views.ts";

import type { WebApp } from "../channels/web/app.ts";
import { launchBrowser, localWeb } from "../channels/web/local.ts";
import { webActions } from "./web-actions.ts";

export function mountHost(pi: ExtensionAPI, provider?: Provider, launch = launchBrowser) {
  const pages = new Map<string, WebApp>();
  let telegram: ReturnType<typeof connectTelegram> | undefined;
  let web: ReturnType<typeof localWeb> | undefined;
  function page(id: string) {
    if (ready && process.env.AOA_WEB !== "off" && enabled(id)) return pages.get(id);
  }
  const registered = new Set<string>();
  const commandRunners = new Map<string, (args: string) => Promise<void>>();
  const appActions = new Map<string, string[]>();
  const entries = installed();
  const wordModule = wordsEnabled() ? loadApp("words") : undefined;
  const newsModule = newsEnabled() ? loadApp("news") : undefined;
  const addons = entries
    .filter((e) => e.active && !["words", "news"].includes(e.id))
    .map((e) => loadApp(e.id)!);
  const mailApps = addons
    .filter((app) => app.channels.includes("tui") && app.capabilities.includes("mail"))
    .map((app) => app.id);
  const extra = new Map<string, ReturnType<typeof openApp>>();
  const useNews = !!newsModule;
  const words = !!wordModule;
  const sessions = process.env.AOA_SESSIONS === "on";
  if (!words && !sessions) throw new Error("停用 Words 需要 AOA_SESSIONS=on。");
  let ready = false;
  let detach: (() => void) | undefined;
  let target = "";
  let consoleView: ReturnType<typeof consoleSnapshot>;
  const unit = process.env.AOA_UNIT === "minute" ? "minute" : "day";
  let db: DatabaseSync;
  let workspace: ReturnType<typeof openIdentity>;
  let lastBeat = "";
  const pending = new Set<Promise<string>>();

  const coach = wordModule?.mount({ pi, unit, show, paint, busy, report, getHost: () => host }, sessions);
  const news = newsModule?.mount();
  const summaries = new Map<string, () => AppSummary>();
  if (coach) summaries.set(wordModule!.id, coach.summary);
  if (news) summaries.set(newsModule!.id, news.summary);
  let host: Host | ReturnType<NonNullable<typeof wordModule>["mount"]>["legacy"];
  const planning = new Map<number, AbortController>();
  let ctx: ExtensionContext;
  let stop: AbortController;
  let pulse: NodeJS.Timeout;
  let refresh: NodeJS.Timeout;
  let reading = false;
  let inspecting = false;
  let lastError = "";
  let redraw: (() => void) | undefined;

  pi.registerEntryRenderer<Display>("coach", (entry, { expanded }, theme) => {
    const content = entry.data;
    if (!content || typeof content === "string") return new Text(clean(content ?? ""), 1, 0);
    if ("book" in content)
      return { render: (width) => wordModule!.renderStats(content, theme, width), invalidate() {} };
    return { render: (width) => renderCard(content, theme, width, expanded), invalidate() {} };
  });
  for (const type of ["smalltalk", "reply"]) {
    pi.registerMessageRenderer<Card>(type, (message, _, theme) => {
      const card = message.details;
      if (!card) return;
      return { render: (width) => renderCard(card, theme, width), invalidate() {} };
    });
  }
  function show(content: Display) {
    pi.appendEntry("coach", content);
  }
  function appViews(): ConsoleApp[] {
    return entries
      .filter((entry) => entry.active && summaries.has(entry.id))
      .map(({ id }) => ({
        id,
        summary: summaries.get(id)!(),
        actions: appActions.get(id) ?? [],
        web: page(id) ? `/aoa:${id} open` : undefined,
      }));
  }
  function activeGrantsCount(now = Date.now()) {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='goal_grants'").get()) return 0;
    const row = db
      .prepare(
        `
      SELECT count(*) AS n FROM goal_grants a JOIN goals g ON a.goal=g.id
      WHERE a.revoked IS NULL AND a.expires>? AND g.state='active'
    `,
      )
      .get(now);
    return Number(row?.n ?? 0);
  }
  function paint() {
    const session = "currentSession" in host ? host.currentSession() : "Pi 单会话";
    const input = coach?.inputTarget() ?? ("destination" in host ? host.destination() : undefined) ?? "聊天";
    target = session + " · 输入 → " + input;
    coach?.refresh();
    const model = host.model();
    const nickname = notes(db).name;
    const relation = extractRelationship(workspace.identity.document);
    const mission = extractMission(workspace.identity.document);
    const agents = listAgents(db, model);
    const snapshot = consoleSnapshot(db, {
      identity: agentName,
      agentId: workspace.identity.agentId,
      identityVersion: workspace.identity.version,
      relationship: relation.short,
      mission,
      nickname,
      session,
      input,
      model,
      pillars: {
        model,
        prompt: `身份 v${workspace.identity.version.slice(0, 8)}`,
        context: session.startsWith("/aoa:thread") ? "新会话待启" : session,
        tools: words ? "enqueue_task" : "无工具",
        roles: agents.map((a) => a.id).join(" + "),
      },
      agents,
      apps: appViews(),
      telegram: telegram?.status(),
      commands: registered,
    });
    const round = host.round();
    const activity = host.activity();
    const status = round
      ? round.gradeId
        ? "等待批改"
        : "答题中"
      : snapshot.inbox.waiting
        ? "等你批准"
        : activity.answering
          ? "网页练习中"
          : snapshot.inbox.running || (ctx.mode === "tui" && activity.busy)
            ? "执行中"
            : snapshot.inbox.pending
              ? "任务排队"
              : "待命";
    if (snapshot.status !== status) setHeartbeatState(db, status, "");
    consoleView = { ...snapshot, status: snapshot.overdue ? snapshot.status : status };
    const titleBadge = consoleView.inbox.waiting
      ? `${consoleView.inbox.waiting} 项待审批`
      : consoleView.status;
    ctx.ui.setTitle?.(`${agentName} · ${titleBadge}`);
    redraw?.();
  }
  function inspectorData() {
    const sections = parseIdentitySections(workspace.identity.document);
    const relation = extractRelationship(workspace.identity.document);
    const mission = extractMission(workspace.identity.document);
    const principles = sections
      .find((s) => s.heading === "原则")
      ?.body.split(/\r?\n/)
      .map((line) => line.replace(/^[-•*]\s*/, "").trim())
      .filter(Boolean);
    return {
      snapshot: consoleView,
      relationship: relation.full ?? relation.short,
      mission,
      principles,
      hasWorker: words,
      entries,
    };
  }
  async function launchInspector() {
    if (reading || inspecting || ctx.mode !== "tui") return;
    inspecting = true;
    try {
      const action = await openInspector(ctx, inspectorData);
      if (!ready || !action) return;
      if (action.kind === "prefill") {
        ctx.ui.setEditorText?.(action.text);
      } else {
        await commandRunners.get(action.command)?.(action.args ?? "");
      }
    } finally {
      inspecting = false;
    }
  }
  function mountDashboard() {
    ctx.ui.setEditorComponent(
      (tui, theme, keybindings) => new CommandEditor(tui, theme, keybindings, { embedWorkingStatus: true }),
    );
    ctx.ui.setHeader((_tui, theme) => ({
      render: (width) => renderConsoleHeader(consoleView, theme, width),
      invalidate() {},
    }));
    ctx.ui.setWidget("console", (tui, theme) => {
      redraw = () => tui.requestRender();
      return {
        render: (width) => renderConsoleDashboard(consoleView, theme, width, tui.terminal.rows),
        invalidate() {},
      };
    });
    ctx.ui.setFooter((_tui, theme) => ({
      render: (width) => renderConsoleFooter(consoleView, theme, width),
      invalidate() {},
    }));
  }
  async function readBrief(title: string, text: string) {
    show(newsOutboxCard(title, clean(text), !!page("news")));
  }
  function busy() {
    return reading || inspecting || ctx.mode !== "tui" || !ctx.isIdle() || !!ctx.ui.getEditorText().trim();
  }
  function report(error: unknown) {
    const message = String(error);
    if (message !== lastError) ctx.ui.notify(message, "error");
    lastError = message;
  }
  function poll() {
    telegram?.poll();
    try {
      news?.poll();
    } catch (error) {
      report(error);
    }

    for (const runner of extra.values()) runner.poll()?.catch(report);
    try {
      coach?.poll();
      host.deliver();
      paint();
    } catch (error) {
      report(error);
    }
  }

  pi.on("session_start", async (_, context) => {
    ctx = context;
    try {
      const guard = sessions ? undefined : (await import("./session-host.ts")).checkLegacyWorkspace;
      workspace = openIdentity(undefined, guard);
      db = workspace.db;
      configureIdentity(workspace.identity);
      const last = db.prepare("SELECT beat FROM heartbeat WHERE name='main'").get()?.beat;
      lastBeat = last ? new Date(Number(last)).toLocaleString("zh-CN") : "无";
      installGoals(db, workspace.identity.agentId);

      stop = new AbortController();
      db.exec("UPDATE model_calls SET state='结果未知' WHERE state='调用中'");
      transaction(db, () => {
        for (const app of [wordModule, newsModule]) if (app) version(db, app.id, app.version);
        coach?.start(scopedDatabase(db, "words"), ctx, workspace.identity.version, stop.signal);
        news?.start(scopedDatabase(db, "news"), ctx, workspace.identity.version, provider);
      });
      for (const app of addons) {
        const runner = openApp(db, app, stop.signal);
        extra.set(app.id, runner);
        summaries.set(app.id, runner.summary);
      }
      if (sessions) {
        const { openSessionHost } = await import("./session-host.ts");
        host = await openSessionHost({
          db,
          unit,
          ctx,
          pi,
          show,
          readBrief,
          paint,
          busy,

          webOnly: true,
          timer: coach?.timer,
          mailApps,
          ...coach?.hooks,
          identityVersion: workspace.identity.version,
        });
      } else host = coach!.legacy;
      coach?.attach();
      news?.connect(ctx, !!provider, () => telegram?.status() ?? "Telegram 已关闭");
      if (!provider) {
        const receivers = [];
        if (news) receivers.push(news.telegram());
        if ("telegram" in host && host.telegram) receivers.push(host.telegram);
        for (const app of addons) {
          const route = addonReceiver(db, app, extra.get(app.id)!.api);
          if (route) receivers.push(route);
        }
        telegram = connectTelegram(db, {
          receivers,
          apps: entries.filter((e) => e.active).map((e) => e.id),
          remote: "remote" in host ? host.remote : undefined,
          warn: (text) => ctx.ui.notify(text, "warning"),
          startSite: news?.startSite,
          identity: workspace.identity,
          summaries: () =>
            appViews().map((app) => ({
              id: app.id,
              text: typeof app.summary === "string" ? app.summary : app.summary.text,
            })),
          timers: () => {
            const rows: Array<{ label: string; text: string }> = [];
            if (wordModule) {
              const store = scopedDatabase(db, "words");
              rows.push(
                { label: "Words · 复习", text: wordModule.timerState(store, "review").text },
                { label: "Words · 闲聊", text: wordModule.timerState(store, "smalltalk").text },
              );
            }
            if (news) rows.push({ label: "News · 调研", text: news.timerSummary() });
            return rows;
          },
          model: () => host.model(),
        });
      }
      if (ctx.mode === "tui" && process.env.AOA_WEB !== "off") {
        if ("web" in host && host.web) pages.set("words", host.web);
        if (news) pages.set("news", news.web());
      }
    } catch (error) {
      await telegram?.close();
      await news?.close();
      workspace?.close();
      configureIdentity(undefined);
      ctx.ui.notify(String(error), "error");
      ctx.shutdown();
      return;
    }
    const name = notes(db).name;
    if (name && !pi.getSessionName()) pi.setSessionName(name);
    const now = Date.now();
    db.prepare("INSERT OR REPLACE INTO heartbeat VALUES ('main', ?, ?, '', ?, 0, ?)").run(
      process.pid,
      "启动中",
      now,
      now,
    );

    pulse = setInterval(() => {
      try {
        db.prepare("UPDATE heartbeat SET beat=?, beats=beats+1 WHERE name='main'").run(Date.now());
      } catch (error) {
        report(error);
      }
    }, heartbeatMs);
    ready = true;
    paint();
    if (ctx.mode === "tui") {
      mountDashboard();
      const stopRun = "cancel" in host ? host.cancel : undefined;
      detach = ctx.ui.onTerminalInput((data) => {
        if (!reading && !inspecting && data === "\x1b" && stopRun?.()) return { consume: true };
        const isF2 = data === "\x1bOQ" || data === "\x1b[12~";
        const isEmptyCtrlK = data === "\x0b" && !ctx.ui.getEditorText();
        if (!reading && !inspecting && (isF2 || isEmptyCtrlK)) {
          void launchInspector();
          return { consume: true };
        }
      });
    }
    refresh = setInterval(poll, 1000);
    host.start();
    poll();
  });
  pi.on("session_shutdown", async () => {
    if (!ready) return;
    ready = false;
    detach?.();
    clearInterval(refresh);
    clearInterval(pulse);
    redraw = undefined;
    stop.abort();
    const closingWeb = web?.close();
    pages.clear();
    web = undefined;
    try {
      const tasks = await Promise.allSettled([
        closingWeb,
        telegram?.close(),
        news?.close(),
        host.close(),
        coach?.close(),
        ...pending,
        ...Array.from(extra.values(), (runner) => runner.poll()),
      ]);
      const failure = tasks.find((result) => result.status === "rejected");
      if (failure) throw failure.reason;
    } finally {
      try {
        db.prepare("UPDATE heartbeat SET pid=NULL, state='已退出' WHERE name='main'").run();
      } finally {
        workspace.close();
        configureIdentity(undefined);
      }
    }
  });
  pi.on("session_info_changed", (event) => {
    if (ready && event.name && notes(db).name !== event.name) remember(db, "name", event.name);
  });
  if (sessions) {
    function keepHost() {
      ctx.ui.notify("请用 /aoa:thread new 或 /aoa:thread open 编号 切换会话。", "warning");
      return { cancel: true };
    }
    pi.on("session_before_switch", keepHost);
    pi.on("session_before_fork", keepHost);
    pi.on("session_before_tree", keepHost);
    command(
      "thread",
      "[机制] 会话管理 · new 新建 · open 切换 · stop 停止 · resolve 确认中断",
      (args) => {
        if ("thread" in host) return host.thread(args);
      },
      (prefix) => (ready && "completeThread" in host ? host.completeThread(prefix) : null),
    );
  }
  function input(text: string) {
    if (!ready) return true;
    try {
      return host.input(text);
    } catch (error) {
      ctx.ui.setEditorText(text);
      ctx.ui.notify(String(error), "error");
      return true;
    }
  }
  pi.on("input", (event) => {
    return { action: input(event.text) ? "handled" : "continue" };
  });
  pi.on("user_bash", (event) => {
    if (!input((event.excludeFromContext ? "!!" : "!") + event.command)) return;
    return { result: { output: "已作为输入处理", exitCode: 0, cancelled: false, truncated: false } };
  });

  function appCommand(id: string): Command {
    return (name, description, run, completions) => {
      command(name, description, run, completions);
      const actions = appActions.get(id) ?? [];
      actions.push("/aoa:" + name);
      appActions.set(id, actions);
    };
  }
  function command(
    name: string,
    description: string,
    run: (args: string) => Display | void | Promise<Display | void>,
    getArgumentCompletions?: (
      prefix: string,
    ) => { value: string; label: string; description?: string }[] | null,
  ) {
    if (registered.has(name)) throw new Error("命令重复 /aoa:" + name);
    registered.add(name);
    const handler = async (args: string) => {
      if (!ready) return;
      try {
        const result = await run(args.trim());
        if (!ready) return;
        if (result !== undefined) show(result);
        paint();
      } catch (error) {
        ctx.ui.notify(String(error), "error");
      }
    };
    commandRunners.set(name, handler);
    pi.registerCommand("aoa:" + name, {
      description,
      getArgumentCompletions,
      handler,
    });
  }
  command("identity", "[本体] 查看本地身份、使命原则、登记版本与目标摘要", () =>
    identityCard({
      identity: workspace.identity,
      lastBeat,
      goals: goalSummary(db),
      nickname: notes(db).name,
      activeGrants: activeGrantsCount(),
    }),
  );
  command(
    "goals",
    [
      "[本体] 长期目标与授权 · new / pause / resume / cancel / history",
      words && "Words 授权 grant / revoke",
      useNews && "News 授权 grant G1 news 天数 轮数 兴趣编号 [flex]",
    ]
      .filter(Boolean)
      .join(" · "),
    async (args) => {
      const events = /^history(?:\s+(.+))?$/.exec(args);
      if (events) return formatGoalsCard(history(db, events[1] ?? ""), args);
      const grant = /^grant\s+(G[1-9]\d{0,14})\s+news(?:\s+(.*))?$/i.exec(args);
      if (grant) return formatGoalsCard(news ? news.grant(grant[1], grant[2] ?? "") : "请先启用 News。", args);
      const work = goalsCommand(
        db,
        args,
        async (prompt, id) => {
          const abort = new AbortController();
          planning.set(id, abort);
          const { document, version } = workspace.identity;
          try {
            return await wordModule!.runPlanner(prompt, host.model(), document, {
              signal: AbortSignal.any([stop.signal, abort.signal]),
              onRequest: (request) =>
                startCall(
                  db,
                  {
                    role: "planner",
                    agent: "planner",
                    app: "words",
                    reference: "E" + id,
                    identity: version,
                    context: `E${id} · 父目标和该题证据`,
                  },
                  request,
                ),
            });
          } finally {
            planning.delete(id);
          }
        },
        words,
      );
      pending.add(work);
      try {
        news?.interrupt();

        coach?.interrupt(planning);
        return formatGoalsCard(await work, args);
      } finally {
        pending.delete(work);
      }
    },
    (prefix) => {
      const rows = ready
        ? (db.prepare("SELECT id, objective, state FROM goals ORDER BY id DESC LIMIT 12").all() as {
            id: number;
            objective: string;
            state: string;
          }[])
        : [];
      const refVerbs = ["pause", "resume", "cancel", "grant", "revoke", "accept", "reject"];
      const trimmed = prefix.trimStart();
      const [firstWord, secondWord] = trimmed.split(/\s+/);
      if (trimmed.includes(" ") && refVerbs.includes(firstWord)) {
        const argPrefix = (secondWord ?? "").toUpperCase();
        const items = rows.flatMap((row) => {
          const ref = "G" + row.id;
          if (!ref.startsWith(argPrefix)) return [];
          const base = { value: `${firstWord} ${ref}`, label: ref, description: row.objective };
          if (firstWord === "revoke" && useNews) {
            return [base, { value: `revoke ${ref} news`, label: `${ref} news`, description: `撤回 News 授权 · ${row.objective}` }];
          }
          return [base];
        });
        return items.length ? items : null;
      }
      const base = [
        "new ",
        "history",
        ...rows.map((r) => "G" + r.id),
        "pause ",
        "resume ",
        "cancel ",
        "grant ",
        "revoke ",
        "accept ",
        "reject ",
        ...(words ? ["feedback ", "plan ", "correct ", "retract ", "resolve "] : []),
      ];
      return complete(base, prefix);
    },
  );
  command("heartbeat", "[本体] 心跳概览 · 活性、频率与超时规则", () => heartbeatCard(db));
  async function openWeb(id: string) {
    const entry = installed().find((entry) => entry.id === id);
    if (!entry?.available) return id + " 未安装。";
    if (!entry.active) return id + " 已停用，数据保留。请用 AOA_" + id.toUpperCase() + "=on 重启。";
    if (ctx.mode !== "tui") return "请在 TUI 打开应用。";
    if (process.env.AOA_WEB === "off") return "本机网页已关闭。请取消 AOA_WEB=off 后重启。";
    if (!sessions) return "本机网页需要多会话。请用 AOA_SESSIONS=on 重启。";
    if (!page(id)) return id + " 未提供本机网页。";
    web ??= localWeb(page, webActions(db));
    const url = await web.open(id);
    try {
      await launch(url);
      return "已在本机浏览器打开 " + id + "。退出 Pi 后连接结束。";
    } catch {
      ctx.ui.notify("未能启动浏览器，请在一分钟内用本机浏览器打开一次性链接，切勿转发。\n" + url, "warning");
      return;
    }
  }
  function appEntry(id: string, stats: () => Display) {
    appCommand(id)(
      id,
      `[应用] 查看统计 · /aoa:${id} open 打开网页`,
      (args) => {
        if (!args) {
          const view = stats();
          return typeof view === "string" ? appStatsCard(id, view, !!page(id)) : view;
        }
        if (args === "open") return openWeb(id);
        if (!sessions && id === "words" && coach) {
          if (args === "quiz") return coach.legacy.quiz();
          if (args === "skip") return coach.legacy.skip();
          if (args === "back") return coach.legacy.back();
          if (args === "done") return coach.legacy.done();
        }
        if (!page(id)) return `用 /aoa:${id} 看统计。网页当前不可用。`;
        return `用 /aoa:${id} 看统计，/aoa:${id} open 打开网页。`;
      },
      (prefix) => (page(id) ? complete(["open"], prefix) : null),
    );
  }
  if (coach) appEntry("words", coach.stats);
  if (news) appEntry("news", news.stats);
  command("app", "[应用] 查看安装状态、渠道连接、应用统计和网页入口", () => {
    const views = new Map(appViews().map((app) => [app.id, app]));
    return appHubCard({
      agentName,
      telegram: telegram?.status() ?? "Telegram 已关闭",
      entries,
      views,
    });
  });
  function waitingApprovals() {
    return db
      .prepare("SELECT id, app, kind, pending_action FROM inbox WHERE status='waiting' ORDER BY id")
      .all() as WaitingApprovalRow[];
  }
  function decideHostApproval(id: number, approve: boolean) {
    const row = db
      .prepare("SELECT app, pending_action, grants FROM inbox WHERE id=? AND status='waiting'")
      .get(id) as { app: string; pending_action: string | null; grants: string } | undefined;
    if (!row) throw new Error("找不到这个等待批准的任务，请用 /aoa:approvals 查看编号。");
    if (row.app === "words" && coach) return coach.decide(id, approve);
    transaction(db, () => {
      const grants: Action[] = JSON.parse(row.grants || "[]");
      if (approve && row.pending_action) {
        try {
          grants.push(JSON.parse(row.pending_action) as Action);
        } catch {
          // Keep existing grants if pending_action is not a structured Action
        }
      }
      db.prepare("UPDATE inbox SET status=?, grants=?, pending_action=NULL, updated=? WHERE id=?").run(
        approve ? "pending" : "denied",
        JSON.stringify(grants),
        Date.now(),
        id,
      );
      db.prepare("UPDATE outbox SET status='read' WHERE app=? AND job_id=? AND kind='approval'").run(row.app, id);
      db.prepare(
        "UPDATE model_calls SET events=events||? WHERE id=(SELECT max(id) FROM model_calls WHERE ref=?)",
      ).run(approve ? " · 监护人批准" : " · 监护人拒绝", String(id));
      if (!approve) mail(db, id, "info", `任务 #${id} 已拒绝，没有执行这次操作。`, row.app || "core");
    });
    return approve ? `已批准，任务 #${id} 重新排队。` : `已拒绝，任务 #${id} 不会执行。`;
  }
  command("permissions", "[机制] 查看主 Agent 与已启用应用的工具权限边界", () => {
    const waitingCount = waitingApprovals().length;
    const appSections: { title: string; rows: Card["rows"] }[] = [];
    if (words && wordModule) {
      const card = wordModule.permissionCard(scopedDatabase(db, "words"));
      appSections.push({ title: "应用工具规则 · Words", rows: card.rows });
    }
    for (const app of addons) {
      appSections.push({
        title: `应用能力 · ${app.id}`,
        rows: [{ label: "声明能力", text: app.capabilities.join(" · ") || "无" }],
      });
    }
    return hostPermissionsCard({
      mainTools: words ? "enqueue_task（仅派单至 Inbox）" : "主 Agent 无工具。应用工具已停用，原审批保留。",
      waitingCount,
      appSections,
    });
  });
  command(
    "memory",
    "[机制] 查看长期记忆 · set 键 内容",
    (args) => {
      if (args) {
        const entry = /^set\s+([^\s]{1,80})\s+(.{1,2000})$/u.exec(args);
        if (!entry) return "用法 /aoa:memory set 键 内容";
        const [, key, value] = entry;
        if (key === "name") return "请用 Pi 的 /name 设置昵称。";
        if (key.startsWith("words.")) {
          if (!coach || key === "words." || key === "words.name")
            return "请启用 Words 并指定有效的学习偏好。";
          coach.remember(key.slice(6), value);
        } else {
          remember(db, key, value);
        }
        return `已记住 ${key} = ${value}`;
      }
      const coreNotes = notes(db);
      const appNotes: { label: string; text: string }[] = [];
      if (wordModule) {
        const store = scopedDatabase(db, "words");
        const preferences = wordModule.preferences(store);
        for (const [key, text] of Object.entries(preferences)) appNotes.push({ label: "words." + key, text });
      }
      return memoryCard(coreNotes, appNotes);
    },
    (prefix) => complete(["set "], prefix),
  );
  command(
    "approvals",
    "[机制] 宿主待审批操作 · approve 或 deny 任务号",
    (args) => {
      if (!args) {
        const jobs = waitingApprovals();
        if (!jobs.length) return coach ? "没有待批准的任务。" : "暂无待审批任务。";
        return approvalsCard(jobs);
      }
      const decision = /^(approve|deny)\s+([1-9]\d{0,14})$/.exec(args);
      if (!decision) return "用法 /aoa:approvals approve 任务号 或 /aoa:approvals deny 任务号";
      return decideHostApproval(Number(decision[2]), decision[1] === "approve");
    },
    (prefix) => {
      if (!ready) return null;
      const verbs = ["approve ", "deny "];
      const waiting = waitingApprovals();
      return complete(
        prefix.includes(" ") ? verbs.flatMap((verb) => waiting.map((job) => verb + job.id)) : verbs,
        prefix,
      );
    },
  );

  for (const app of addons) {
    if (!app.channels.includes("tui")) continue;
    for (const [name, handler] of Object.entries(app.commands)) {
      appCommand(app.id)(name, app.id, (args) => handler(args, extra.get(app.id)!.api));
    }
  }
  command(
    "outbox",
    "[机制] 打开下一项输出 · list 只看未读清单",
    (args) => {
      if (words && args !== "list") coach?.restore();
      return host.outbox(args);
    },
    (prefix) => (ready ? host.completeOutbox(prefix) : null),
  );
  command("timer", "[机制] 查看所有启用应用的定时计划（只读概览）", (args) => {
    if (args) return "计时器为只读概览，请在应用网页调整时段。";
    const rows = [];
    if (wordModule) {
      const store = scopedDatabase(db, "words");
      rows.push(
        { label: "Words · 复习", text: wordModule.timerState(store, "review").text },
        { label: "Words · 闲聊", text: wordModule.timerState(store, "smalltalk").text },
      );
    }
    if (news) rows.push({ label: "News · 调研", text: news.timerSummary() });
    return {
      title: "Timer · 定时计划",
      badge: `${rows.length} 项计划`,
      badgeTone: rows.length ? "brand" : "muted",
      rows: rows.length ? rows : [{ text: "暂无启用的计划。", tone: "muted" }],
      hint: [page("words") && "/aoa:words open → 设置", page("news") && "/aoa:news open → 定时计划"]
        .filter(Boolean)
        .join("    "),
    };
  });
  command(
    inspectCommand,
    "[基石] 智能体四大基石与最近 Prompt · 选择角色或 last 查看",
    (args) => {
      const card = agentCard(db, host.model(), args);
      if (target && /^main\s+context$/i.test(args))
        card.rows.unshift({ label: "会话", text: target }, { label: "模型", text: host.model() });
      return card;
    },
    completeAgent,
  );
  command(
    "inbox",
    "[机制] 任务追踪 · 任务号、main 或 E1 回查实际四大基石调用",
    (args) => {
      const resolve = args.match(/^resolve (\d+) confirm$/);
      if (resolve && news && db.prepare("SELECT 1 FROM inbox WHERE id=? AND app='news'").get(resolve[1]))
        return news.resolve(resolve[1]);
      if (resolve && words) {
        const result = db
          .prepare(
            "UPDATE inbox SET status='failed',error='监护人已核对，不再重试',updated=? WHERE app='words' AND id=? AND kind='chat_task' AND status='unknown'",
          )
          .run(Date.now(), resolve[1]);
        return result.changes ? "已核对，不再重试。" : "没有这项待核对的操作。";
      }
      if (args) return callAuditCard(args, callHistory(db, args));
      const jobs = db
        .prepare(
          `
        SELECT id, kind, json_extract(payload, '$.source') AS source, status, attempts, error
        FROM inbox ORDER BY id DESC LIMIT 8
      `,
        )
        .all() as InboxJobRow[];
      if (!jobs.length) return "Inbox 暂无记录。";
      return inboxListCard(jobs);
    },
    (prefix) => {
      if (!ready) return null;
      const recent = db
        .prepare("SELECT id, kind, status FROM inbox ORDER BY id DESC LIMIT 8")
        .all() as { id: number; kind: string; status: string }[];
      const trimmed = prefix.trimStart();
      const items = [
        { value: "main", label: "main", description: "回查主会话实际调用" },
        ...recent.map((job) => ({
          value: String(job.id),
          label: String(job.id),
          description: `${job.kind} · ${job.status}`,
        })),
        ...recent
          .filter((job) => job.status === "unknown")
          .map((job) => ({
            value: `resolve ${job.id} confirm`,
            label: `resolve ${job.id} confirm`,
            description: "核对结果未知的任务",
          })),
      ].filter((item) => item.value.startsWith(trimmed) && item.value !== prefix.trim());
      return items.length ? items : null;
    },
  );
}
