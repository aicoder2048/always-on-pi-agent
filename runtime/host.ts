import { addonReceiver, connectTelegram } from "./telegram.ts";
import { scopedDatabase } from "./storage.ts";
import type { LiveApp } from "./app-api.ts";
import { openIdentity } from "../core/identity.ts";
import {
  goalsCommand,
  goalSummary,
  goalUsages,
  grantedApps,
  history,
  installGoals,
  evidenceActions,
} from "../core/goals.ts";
import { heartbeatMs, heartbeatCard, setHeartbeatState } from "./heartbeat.ts";
import { notes, remember } from "../core/notes.ts";
import { installed, loadApp } from "./registry.ts";
import { mail, transaction, version, type Action } from "./db.ts";
import { complete, type Command, type Display, type Host } from "./bridge.ts";
import { openSessionHost } from "./session-host.ts";
import { jobLabel, openApp } from "./capabilities.ts";
import { callHistory } from "./calls.ts";
import type { DatabaseSync } from "node:sqlite";
import { type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { agentName, checkRetired, configureIdentity } from "../core/config.ts";
import { CommandEditor } from "../channels/tui/command-editor.ts";
import { agentCard, completeAgent, inspectCommand, listAgents, toolNames } from "../core/agent.ts";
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
  appName,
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
  parseIdentitySections,
  type InboxJobRow,
  type WaitingApprovalRow,
} from "../channels/tui/views.ts";

import type { WebApp } from "../channels/web/app.ts";
import { launchBrowser, localWeb } from "../channels/web/local.ts";
import { webActions } from "./web-actions.ts";

export type MountOptions = {
  launch?: typeof launchBrowser;
  /** 按应用标识注入测试替身，应用在 `host.double` 取用。 */
  doubles?: Record<string, unknown>;
  /** 测试用，设为 false 时不连接 Telegram。 */
  telegram?: false;
};

export function mountHost(pi: ExtensionAPI, options: MountOptions = {}) {
  const { launch = launchBrowser, doubles = {} } = options;
  checkRetired();
  const pages = new Map<string, WebApp>();
  let telegram: ReturnType<typeof connectTelegram> | undefined;
  let web: ReturnType<typeof localWeb> | undefined;
  function page(id: string) {
    if (ready && process.env.AOA_WEB !== "off") return pages.get(id);
  }
  const registered = new Set<string>();
  const commandRunners = new Map<string, (args: string) => Promise<void>>();
  const appActions = new Map<string, string[]>();
  const entries = installed();
  const wordModule = loadApp("words");
  const addons = entries.filter((e) => e.active && e.id !== "words").map((e) => loadApp(e.id)!);
  const mailApps = addons
    .filter((app) => app.channels.includes("tui") && app.capabilities.includes("mail"))
    .map((app) => app.id);
  const deliverApps = addons.filter((app) => app.capabilities.includes("deliver"));
  const extra = new Map<string, ReturnType<typeof openApp>>();
  const modules = new Map(
    [wordModule, ...addons].flatMap((app) => (app ? [[app.id, app] as const] : [])),
  );
  const words = !!wordModule;
  let ready = false;
  let detach: (() => void) | undefined;
  let target = "";
  let consoleView: ReturnType<typeof consoleSnapshot>;
  const unit = process.env.AOA_UNIT === "minute" ? "minute" : "day";
  let db: DatabaseSync;
  let workspace: ReturnType<typeof openIdentity>;
  let lastBeat = "";
  const pending = new Set<Promise<string>>();

  const coach = wordModule?.mount({ unit, show, report, getHost: () => host });
  /** 已启动的应用，按安装顺序。只读信息都从这里遍历。 */
  let live: LiveApp[] = [];
  const timers = () => live.flatMap((app) => (app.timers?.() ?? []).map((timer) => ({ ...timer, app: app.id })));
  let host: Host;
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
  function show(content: Display) {
    pi.appendEntry("coach", content);
  }
  function appViews(): ConsoleApp[] {
    return live.map(({ id, summary }) => ({
      id,
      summary: summary?.() ?? "",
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
    const session = host.currentSession();
    const input = host.destination() ?? "聊天";
    target = session + " · 输入 → " + input;
    coach?.refresh();
    const model = host.model();
    const nickname = notes(db).name;
    const relation = extractRelationship(workspace.identity.document);
    const mission = extractMission(workspace.identity.document);
    const agents = listAgents(db, model, live);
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
        tools: toolNames(live) || "无工具",
        roles: agents.map((a) => a.id).join(" + "),
      },
      agents,
      apps: appViews(),
      telegram: telegram?.status(),
      commands: registered,
    });
    const activity = host.activity();
    const status = snapshot.inbox.waiting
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
  function busy() {
    return reading || inspecting || ctx.mode !== "tui" || !ctx.isIdle() || !!ctx.ui.getEditorText().trim();
  }
  function report(error: unknown) {
    const message = String(error);
    if (message !== lastError) ctx.ui.notify(message, "error");
    lastError = message;
  }
  function poll() {
    for (const runner of extra.values()) runner.poll().catch(report);
    telegram?.poll();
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
    stop = new AbortController();
    try {
      workspace = openIdentity();
      db = workspace.db;
      configureIdentity(workspace.identity);
      const last = db.prepare("SELECT beat FROM heartbeat WHERE name='main'").get()?.beat;
      lastBeat = last ? new Date(Number(last)).toLocaleString("zh-CN") : "无";
      installGoals(db, workspace.identity.agentId);

      db.exec("UPDATE model_calls SET state='结果未知' WHERE state='调用中'");
      transaction(db, () => {
        if (wordModule) version(db, wordModule.id, wordModule.version);
        coach?.start(scopedDatabase(db, "words"), ctx, stop.signal);
      });
      for (const app of addons) {
        const context = {
          models: ctx.modelRegistry,
          identityVersion: workspace.identity.version,
          notify: (message: string, level: "info" | "warning" | "error" = "info") => ctx.ui.notify(message, level),
          channelStatus: () => telegram?.status() ?? "Telegram 已关闭",
          hasWeb: () => !!page(app.id),
          double: doubles[app.id],
        };
        extra.set(app.id, transaction(db, () => openApp(db, app, stop.signal, context)));
      }
      const started = new Map<string, LiveApp>(extra);
      if (coach) started.set(wordModule!.id, { id: wordModule!.id, tools: wordModule!.tools, ...coach });
      live = entries.flatMap(({ id }) => started.get(id) ?? []);
      host = await openSessionHost({
        db,
        unit,
        ctx,
        pi,
        show,
        paint,
        busy,
        timer: coach?.timer,
        apps: live,
        mailApps,
        deliverApps: deliverApps.map((app) => app.id).filter((id) => mailApps.includes(id)),
        ...coach?.hooks,
        identityVersion: workspace.identity.version,
      });
      coach?.attach();
      if (coach) Object.assign(started.get(wordModule!.id)!, { telegram: host.telegram, web: host.web });
      if (options.telegram !== false) {
        const receivers = live.flatMap((app) => {
          const runner = extra.get(app.id);
          return app.telegram ?? (runner && addonReceiver(db, modules.get(app.id)!, runner.api)) ?? [];
        });
        telegram = connectTelegram(db, {
          receivers,
          pushes: deliverApps
            .filter((app) => app.channels.includes("telegram") && app.capabilities.includes("telegram"))
            .map(({ id }) => ({ app: id, title: appName(id) })),
          apps: entries.filter((e) => e.active).map((e) => e.id),
          remote: host.remote,
          warn: (text) => ctx.ui.notify(text, "warning"),
          onReady(config) {
            for (const app of live) app.channelReady?.(config);
          },
          identity: workspace.identity,
          summaries: () =>
            appViews().map((app) => ({
              id: app.id,
              text: typeof app.summary === "string" ? app.summary : app.summary.text,
            })),
          timers,
          model: () => host.model(),
        });
      }
      if (ctx.mode === "tui" && process.env.AOA_WEB !== "off") {
        for (const { id, web } of live) if (web) pages.set(id, web);
      }
    } catch (error) {
      stop.abort();
      await telegram?.close();
      await Promise.allSettled(Array.from(extra.values(), (runner) => runner.close()));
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
      const stopRun = host.cancel;
      detach = ctx.ui.onTerminalInput((data) => {
        if (!reading && !inspecting && data === "\x1b" && stopRun()) return { consume: true };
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
        host.close(),
        coach?.close(),
        ...pending,
        ...Array.from(extra.values(), (runner) => runner.close()),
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
    (args) => host.thread(args),
    (prefix) => (ready ? host.completeThread(prefix) : null),
  );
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
      appActions.set(id, [...(appActions.get(id) ?? []), "/aoa:" + name]);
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
    "[本体] 长期目标与授权 · new / pause / resume / cancel / history · grant G1 应用 / revoke G1 应用",
    async (args) => {
      const events = /^history(?:\s+(.+))?$/.exec(args);
      if (events) return formatGoalsCard(history(db, events[1] ?? ""), args);
      const work = goalsCommand(db, args);
      pending.add(work);
      try {
        for (const app of live) app.goalsChanged?.();
        coach?.interrupt();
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
      const [firstWord, secondWord, target = "", ...more] = trimmed.split(/\s+/);
      if (trimmed.includes(" ") && refVerbs.includes(firstWord)) {
        if (more.length) return null;
        const argPrefix = (secondWord ?? "").toUpperCase();
        const usages = firstWord === "grant" ? goalUsages(db, "grant") : [];
        const items = rows.flatMap((row) => {
          const ref = "G" + row.id;
          if (!ref.startsWith(argPrefix)) return [];
          const targets =
            firstWord === "grant"
              ? usages.map(({ app, usage }) => ({ app, text: usage }))
              : firstWord === "revoke"
                ? grantedApps(db, row.id).map((app) => ({ app, text: `撤回 ${app} 授权` }))
                : [{ app: "", text: "" }];
          return targets.filter(({ app }) => app.startsWith(target.toLowerCase())).map(({ app, text }) => ({
            value: [firstWord, ref, app].filter(Boolean).join(" "),
            label: [ref, app].filter(Boolean).join(" "),
            description: [text, row.objective].filter(Boolean).join(" · "),
          }));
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
        ...(ready ? goalUsages(db, "feedback").map(({ app }) => `feedback ${app} `) : []),
        ...(ready ? evidenceActions(db).map((action) => action + " ") : []),
      ];
      return complete(base, prefix);
    },
  );
  command("heartbeat", "[本体] 心跳概览 · 活性、频率与超时规则", () => heartbeatCard(db, Date.now(), timers()));
  async function openWeb(id: string) {
    const entry = installed().find((entry) => entry.id === id);
    if (!entry?.available) return id + " 未安装。";
    if (!entry.active) return id + " 已停用，数据保留。请退出后运行 just apps add " + id + "，再启动。";
    if (ctx.mode !== "tui") return "请在 TUI 打开应用。";
    if (process.env.AOA_WEB === "off") return "本机网页已关闭。请取消 AOA_WEB=off 后重启。";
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
  /** `/aoa:<标识>` 看统计，`open` 打开网页。 */
  function appEntry(id: string) {
    appCommand(id)(
      id,
      `[应用] 查看统计 · /aoa:${id} open 打开网页`,
      (args) => {
        if (!args) {
          const app = live.find((app) => app.id === id);
          const summary = app?.summary?.() ?? "";
          const view = app?.stats?.() ?? (typeof summary === "string" ? summary : summary.text);
          return typeof view === "string" ? appStatsCard(id, view, !!page(id)) : view;
        }
        if (args === "open") return openWeb(id);
        if (!page(id)) return `用 /aoa:${id} 看统计。网页当前不可用。`;
        return `用 /aoa:${id} 看统计，/aoa:${id} open 打开网页。`;
      },
      (prefix) => (page(id) ? complete(["open"], prefix) : null),
    );
  }
  if (coach) appEntry("words");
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
    const appSections = live.flatMap(({ id, permissions }) =>
      permissions ? [{ title: "应用权限 · " + appName(id), rows: permissions() }] : [],
    );
    const tools = toolNames(live);
    return hostPermissionsCard({
      mainTools: tools ? `${tools}（仅派单至 Inbox）` : "主 Agent 无工具。应用工具已停用，原审批保留。",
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
        const owner = entries.find((entry) => key.startsWith(entry.id + "."))?.id;
        if (owner) {
          const app = live.find(({ id }) => id === owner);
          if (!app) return `请先启用 ${owner}，再设置它的偏好。`;
          if (!app.notes) return `${owner} 没有可设置的偏好。`;
          app.notes.set(key.slice(owner.length + 1), value);
        } else {
          remember(db, key, value);
        }
        return `已记住 ${key} = ${value}`;
      }
      const coreNotes = notes(db);
      const appNotes = live.flatMap(({ id, notes }) =>
        Object.entries(notes?.list() ?? {}).map(([key, text]) => ({ label: `${id}.${key}`, text })),
      );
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
    for (const [name, spec] of Object.entries(app.commands ?? {})) {
      const description = typeof spec === "function" ? app.id : spec.description;
      appCommand(app.id)(name, description, (args) => extra.get(app.id)!.run(name, args));
    }
    if (!app.commands?.[app.id]) appEntry(app.id);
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
    const plans = timers();
    const rows = plans.map(({ label, text }) => ({ label, text }));
    const pages = plans.filter((plan) => plan.page && page(plan.app));
    return {
      title: "Timer · 定时计划",
      badge: `${rows.length} 项计划`,
      badgeTone: rows.length ? "brand" : "muted",
      rows: rows.length ? rows : [{ text: "暂无启用的计划。", tone: "muted" }],
      hint: [...new Set(pages.map((plan) => `/aoa:${plan.app} open → ${plan.page}`))].join("    "),
    };
  });
  command(
    inspectCommand,
    "[基石] 智能体四大基石与最近 Prompt · 选择角色或 last 查看",
    (args) => {
      const card = agentCard(db, host.model(), args, live);
      if (target && /^main\s+context$/i.test(args))
        card.rows.unshift({ label: "会话", text: target }, { label: "模型", text: host.model() });
      return card;
    },
    (prefix) => completeAgent(prefix, live),
  );
  command(
    "inbox",
    "[机制] 任务追踪 · 任务号、main 或 E1 回查实际四大基石调用",
    (args) => {
      const resolve = args.match(/^resolve (\d+) confirm$/);
      const owner = resolve && db.prepare("SELECT app FROM inbox WHERE id=?").get(resolve[1])?.app;
      if (resolve && owner !== "words") {
        const app = live.find(({ id }) => id === owner);
        if (owner && !app) return `请先启用 ${owner}，再核对它的任务。`;
        return app?.resolve?.(Number(resolve[1])) ?? "没有这项待核对的操作。";
      }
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
        SELECT id, app, kind, json_extract(payload, '$.source') AS source, status, attempts, error
        FROM inbox ORDER BY id DESC LIMIT 8
      `,
        )
        .all() as (Omit<InboxJobRow, "origin"> & { app: string; source: string | null })[];
      if (!jobs.length) return "Inbox 暂无记录。";
      return inboxListCard(
        jobs.map((job) => ({ ...job, origin: jobLabel(modules.get(job.app) ?? { id: job.app }, job.kind, job.source ?? "") })),
      );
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
