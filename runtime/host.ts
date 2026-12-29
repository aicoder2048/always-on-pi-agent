import { imageView } from "./images.ts";
import { localImage, terminalImages, showPicture } from "../channels/tui/images.ts";
import { addonReceiver, connectTelegram } from "./telegram.ts";
import { decide } from "./approvals.ts";
import { extensionApp, loadExtensionTools, type ExtensionTool } from "./extension-tools.ts";
import type { AppChange, AppRuntime, AppSessions, HostContext, LiveApp } from "./app-api.ts";
import { openIdentity } from "../core/identity.ts";
import {
  goalsCommand,
  goalsView,
  goalSummary,
  goalUsages,
  grantedApps,
  installGoals,
  evidenceActions,
  forgetGoalApp,
} from "../core/goals.ts";
import { children, displayText, hostCommands, menu, groups, piNotice, usageOf, versionText } from "./commands.ts";
import { inboxItem, inboxItems, taskNumber, type InboxItem } from "./inbox.ts";
import { heartbeatMs, heartbeatCard, setHeartbeatState } from "./heartbeat.ts";
import { notes, remember } from "../core/notes.ts";
import {
  deleteMemory,
  indexMentionsPath,
  listMemory,
  memoryLoadMode,
  readMemory,
  suggestMemoryPaths,
  type MemoryLoadMode,
} from "../core/memory.ts";
import { appFlag, appName, installed, loadApp, reloadApp } from "./registry.ts";
import { transaction, withOriginSession } from "./db.ts";
import { complete, type Display, type Host } from "./bridge.ts";
import { createIntentClassifier } from "./intent-classifier.ts";
import { openSessionHost, wakesCard, type SessionMail } from "./session-host.ts";
import { appReply } from "./telegram-actions.ts";
import { configureMorning, morningCard, morningTimerRow, readMorningState } from "./morning.ts";
import { checkApp, jobLabel, openApp, type App } from "./capabilities.ts";
import { callHistory, forgetJobDetails } from "./calls.ts";
import type { DatabaseSync } from "node:sqlite";
import { type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { agentName, checkRetired, configureIdentity } from "../core/config.ts";
import { CommandEditor } from "../channels/tui/command-editor.ts";
import { agentCard, completeAgent, listAgents, toolNames } from "../core/agent.ts";
import { clean, renderCard, type Card, type Row } from "../channels/tui/cards.ts";
import {
  consoleSnapshot,
  renderConsoleHeader,
  renderConsoleDashboard,
  renderConsoleFooter,
  type ConsoleApp,
} from "../channels/tui/console.ts";
import { openInspector } from "../channels/tui/inspector.ts";
import {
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
  jobCard,
  type WaitingApprovalRow,
} from "../channels/tui/views.ts";

import type { WebApp } from "../channels/web/app.ts";
import { launchBrowser, localWeb } from "../channels/web/local.ts";
import { webActions } from "./web-actions.ts";

type CommandSpec = [
  description: string,
  run: (args: string) => Display | void | Promise<Display | void>,
  complete?: (prefix: string) => { value: string; label: string; description?: string }[] | null,
];

export type MountOptions = {
  launch?: typeof launchBrowser;
  /** 按应用标识注入测试替身，应用在 `host.double` 取用。 */
  doubles?: Record<string, unknown>;
  /** 测试用，设为 false 时不连接 Telegram。 */
  telegram?: false;
};

export async function mountHost(pi: ExtensionAPI, options: MountOptions = {}) {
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
  /** 属于应用的命令。Pi 的命令登记后撤不掉，卸载后仍在，执行时再看应用在不在。 */
  const appCommands = new Set<string>();
  const completing: string[] = [];
  let entries = installed();
  const modules = new Map<string, App>();
  /** 没能启动的应用和原因。它的数据保持原样，任务、审批和命令都暂不处理。 */
  const failed = new Map<string, string>();
  const fail = (id: string, error: unknown) => failed.set(id, error instanceof Error ? error.message : String(error));
  const failure = (id: string) => `${appName(id)} 启动失败：${failed.get(id)?.replace(/。$/, "")}。数据没有改动，修好后重启${agentName}。`;
  for (const { id } of entries) {
    try {
      const app = await loadApp(id);
      if (app) modules.set(id, app);
    } catch (error) {
      fail(id, error);
    }
  }
  const running = new Map<string, ReturnType<typeof openApp>>();
  /** 逐个停下应用用的开关。 */
  const halts = new Map<string, AbortController>();
  /** 正在更换的应用，不给它派新任务。 */
  const paused = new Set<string>();
  /** 更换应用时停止收发 Telegram。 */
  let telegramHeld = false;
  let telegramConfig: { tailscaleReports?: string } | undefined;
  let sessionsOf: (app: string) => AppSessions;
  /** 排队更换应用，一次一个。 */
  let replacing: Promise<unknown> = Promise.resolve();
  /** 启动失败的应用正在进行的收尾，退出时等它们结束。 */
  const leaving: Promise<void>[] = [];
  let ready = false;
  let detach: (() => void) | undefined;
  let target = "";
  let consoleView: ReturnType<typeof consoleSnapshot>;
  const unit = process.env.AOA_UNIT === "minute" ? "minute" : "day";
  let db: DatabaseSync;
  let workspace: ReturnType<typeof openIdentity>;
  let lastBeat = "";
  const pending = new Set<Promise<string>>();

  /** 已启动的应用，按安装顺序。只读信息都从这里遍历。 */
  let live: readonly LiveApp[] = [];
  let extensionTools: readonly ExtensionTool[] = [];
  /** 主智能体手上有工具的各方：应用，加上扩展。和应用重名的不算。 */
  function equipped() {
    const taken = new Set(live.flatMap(({ toolUses = {} }) => Object.keys(toolUses)));
    return [...live, ...extensionApp(extensionTools.filter(({ name }) => !taken.has(name)))];
  }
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
    if ("app" in content) {
      const app = modules.get(content.app);
      if (!app?.render) return new Text(`${appName(content.app)} 应用未启用，无法显示这条记录。`, 1, 0);
      return { render: (width) => app.render!(content.view, theme, width), invalidate() {} };
    }
    // 会话历史里可能有升级前保存的统计，格式已经换了。
    if (!("rows" in content)) return new Text("旧版统计记录，请重新打开查看。", 1, 0);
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
    const model = host.model();
    const nickname = notes(db).name;
    const relation = extractRelationship(workspace.identity.document);
    const mission = extractMission(workspace.identity.document);
    const agents = listAgents(db, model, equipped());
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
        context: session.startsWith("/aoa:bot thread") ? "新会话待启" : session,
        tools: toolNames(equipped()) || "无工具",
        roles: agents.map((a) => a.id).join(" + "),
      },
      agents,
      apps: appViews(),
      telegram: telegram?.status(),
      commands: registered,
    });
    const activity = host.activity();
    const working = live.flatMap((app) => app.status?.() ?? [])[0];
    const status = snapshot.inbox.waiting
      ? "等你批准"
      : working
        ? working.text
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
  const entryViews = () => entries.map((entry) => ({ ...entry, failure: failed.get(entry.id) }));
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
      entries: entryViews(),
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
      (tui, theme, keybindings) => new CommandEditor(tui, theme, keybindings, { embedWorkingStatus: true, completing: () => completing }),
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
  /** 逐个通知应用，一个出错只提示。 */
  function each(run: (app: LiveApp) => void) {
    for (const app of live) {
      try {
        run(app);
      } catch (error) {
        report(error);
      }
    }
  }
  function poll() {
    for (const [id, app] of running) if (!paused.has(id)) app.poll().catch(report);
    if (!telegramHeld) telegram?.poll();
    try {
      host.reportFinishedJobs();
      host.runMorningCheck();
      host.deliver();
      paint();
    } catch (error) {
      report(error);
    }
  }

  /** 启动一个应用，用一个事务。出错时撤回它的全部登记再抛出，不影响其他应用。 */
  function openOne(app: App) {
    const halt = new AbortController();
    stop.signal.addEventListener("abort", () => halt.abort(), { once: true, signal: halt.signal });
    const context: Partial<HostContext> = {
      models: ctx.modelRegistry,
      sessions: sessionsOf(app.id),
      apps: { replace: (id, change) => replaceApp(app.id, id, change) },
      identityVersion: workspace.identity.version,
      unit,
      tui: ctx.mode === "tui",
      show,
      report,
      notify: (message, level = "info") => ctx.ui.notify(message, level),
      channelStatus: () => telegram?.status() ?? "Telegram 已关闭",
      hasWeb: () => !!page(app.id),
      double: doubles[app.id],
    };
    let own: AppRuntime | undefined;
    try {
      checkApp(app);
      const taken = new Set([...running.values()].flatMap(({ toolUses = {} }) => Object.keys(toolUses)));
      const clash = Object.keys(app.tools ?? {}).find((name) => taken.has(name));
      if (clash) throw new Error("工具重复 " + clash);
      const started = transaction(db, () => {
        const started = openApp(db, app, halt.signal, context, (result) => (own = result));
        probe(started);
        return started;
      });
      running.set(app.id, started);
      halts.set(app.id, halt);
      return started;
    } catch (error) {
      halt.abort();
      forgetGoalApp(db, app.id);
      forgetJobDetails(db, app.id);
      leaving.push((async () => void (await own?.close?.()))().catch(report));
      throw error;
    }
  }
  /** 按安装顺序逐个启动。 */
  function startApps(sessions: (app: string) => AppSessions) {
    sessionsOf = sessions;
    for (const app of modules.values()) {
      if (failed.has(app.id)) continue;
      try {
        openOne(app);
      } catch (error) {
        fail(app.id, error);
      }
    }
    for (const id of failed.keys()) ctx.ui.notify(failure(id), "error");
    const outdated = piNotice();
    if (outdated) ctx.ui.notify(outdated, "warning");
    live = [...running.values()];
    return live;
  }
  /** 停下一个应用并撤掉它的登记，数据不动。 */
  async function closeOne(id: string) {
    const app = running.get(id);
    running.delete(id);
    live = live.filter((item) => item.id !== id);
    host.useApps(live);
    pages.delete(id);
    halts.get(id)?.abort();
    halts.delete(id);
    forgetGoalApp(db, id);
    forgetJobDetails(db, id);
    if (!app) return;
    // 收发 Telegram 正停着，不能陪一个关不掉的旧版一直等。
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>((done) => {
      timer = setTimeout(() => done(report(new Error(`${appName(id)} 的旧版没有按时停下，不再等它。`))), 5000);
    });
    await Promise.race([app.close().catch(report), late]);
    clearTimeout(timer);
  }

  /** 更换应用的唯一入口。`by` 是发起的应用，它不能换自己，否则会一直等自己做完。 */
  function replaceApp(by: string, id: string, change: AppChange) {
    if (by === id) throw new Error(id + " 不能更换自己");
    const result = replacing.then(() => swap(id, change));
    replacing = result.catch(() => {});
    return result;
  }
  async function swap(id: string, { apply, undo, active }: AppChange): Promise<boolean> {
    const flag = appFlag(id);
    const before = { module: running.has(id) ? modules.get(id) : undefined, flag: process.env[flag], failure: failed.get(id) };
    const restore = () => {
      // 文件退不回去时说明原因，内存里的旧版仍能接着用。
      try {
        undo();
      } catch (error) {
        report(error);
      }
      if (before.flag === undefined) delete process.env[flag];
      else process.env[flag] = before.flag;
    };
    /** 文件已经退回，让原来的版本接着运行。启动时就失败的，按退回后的文件再试一次。 */
    const revive = async (reason: unknown) => {
      try {
        use(id, before.module ?? (before.failure === undefined ? undefined : await reloadApp(id)));
      } catch (error) {
        await closeOne(id);
        fail(id, error);
        useRunning();
        if (before.module) throw new Error(`${reason instanceof Error ? reason.message : reason}。换回旧版也没成功，${failure(id)}`, { cause: error });
      }
      throw reason;
    };
    paused.add(id);
    try {
      await calm(id);
      telegramHeld = true;
      await telegram?.quiet();
      stop.signal.throwIfAborted();
      let next: App | undefined;
      try {
        apply();
        if (active !== undefined) process.env[flag] = active ? "on" : "off";
        // 旧版还开着。新代码加载不了，就当什么都没发生。
        next = await reloadApp(id);
        if (next && registered.has(id) && !appCommands.has(id)) throw new Error("命令重复 /aoa:" + id);
        if (next) checkApp(next);
      } catch (error) {
        restore();
        if (before.failure !== undefined) await revive(error);
        throw error;
      }
      stop.signal.throwIfAborted();
      await closeOne(id);
      stop.signal.throwIfAborted();
      try {
        use(id, next);
      } catch (error) {
        await closeOne(id);
        restore();
        await revive(error);
      }
      return !!next;
    } finally {
      paused.delete(id);
      telegramHeld = false;
      if (ready) paint();
    }
  }
  /** 等应用手上的事做完。 */
  async function calm(id: string) {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${appName(id)} 还有任务没做完，这次没有更换。`)), 10 * 60_000);
      stop.signal.addEventListener("abort", () => reject(stop.signal.reason), { once: true });
    });
    try {
      await Promise.race([running.get(id)?.idle(), late]);
    } finally {
      clearTimeout(timer);
    }
  }
  /** 让会话和 Telegram 改用现在运行的应用。 */
  function useRunning() {
    entries = installed();
    live = entries.flatMap(({ id }) => running.get(id) ?? []);
    host.useApps(live);
    telegram?.replace(telegramApps());
  }
  /** 启动这个版本，再让各处改用现在的应用清单。没有传入版本就是卸载或停用。 */
  function use(id: string, app: App | undefined) {
    failed.delete(id);
    if (app) modules.set(id, app);
    else {
      modules.delete(id);
      appActions.delete(id);
      if (completing.includes(id)) completing.splice(completing.indexOf(id), 1);
    }
    const started = app && openOne(app);
    useRunning();
    if (!started) return;
    if (started.web && ctx.mode === "tui" && process.env.AOA_WEB !== "off") pages.set(id, started.web);
    appCommand(id);
    // 和启动时一样，这里出错只提示，应用照常用。
    try {
      if (telegramConfig) started.channelReady?.(telegramConfig);
    } catch (error) {
      report(error);
    }
  }

  /** 推到 Telegram 的输出由应用决定样子。应用出错时照原文推送。 */
  function dressPush({ app, output }: { app: string; output: number }) {
    const push = live.find(({ id }) => id === app)?.mail?.push;
    if (!push) return;
    try {
      const mail = db
        .prepare("SELECT o.app,o.id,o.job_id,o.kind,o.body,i.payload FROM outbox o JOIN inbox i ON o.job_id=i.id AND o.app=i.app WHERE o.app=? AND o.id=?")
        .get(app, output) as SessionMail | undefined;
      const reply = mail && push(mail);
      return reply && appReply(app, reply);
    } catch (error) {
      report(error);
    }
  }
  function telegramApps() {
    const own = live.flatMap((app) => app.telegram ?? []);
    return {
      receivers: [...running.values()].flatMap(
        (app) => app.telegram ?? addonReceiver(db, modules.get(app.id)!, app.api, own) ?? [],
      ),
      pushes: [
        { app: "core", title: agentName },
        ...live
          .filter(({ capabilities = [], channels = [] }) =>
            channels.includes("telegram") && ["deliver", "telegram"].every((name) => capabilities.includes(name)))
          .map(({ id }) => ({ app: id, title: appName(id) })),
      ],
    };
  }

  /** 首屏马上要读这些，读不出来就算没启动成功。 */
  function probe(app: LiveApp) {
    app.summary?.();
    app.timers?.();
    app.agents?.("");
    app.status?.();
  }

  /** 会话先停，应用再收尾，不会有运行中的对话继续派单。一个关不掉不影响其他。 */
  async function closeApps() {
    const [session] = await Promise.allSettled([host?.close()]);
    const apps = await Promise.allSettled([...Array.from(running.values(), async (app) => app.close()), replacing, ...leaving]);
    const failure = [session, ...apps].find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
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
      extensionTools = await loadExtensionTools(report);
      host = await openSessionHost({
        db,
        ctx,
        pi,
        show,
        report,
        paint,
        busy,
        open: startApps,
        absence: (id) => (failed.has(id) ? "启动失败" : "已停用"),
        jobLabel: (app, kind, source) => jobLabel(modules.get(app) ?? { id: app }, kind, source),
        followUp: (app, kind) => !!modules.get(app)?.followUp?.includes(kind),
        identityVersion: workspace.identity.version,
        memoryTools: true,
        resultTool: true,
        extensionTools,
      });
      if (options.telegram !== false) {
        telegram = connectTelegram(db, {
          ...telegramApps(),
          apps: entries.filter((e) => e.active && !failed.has(e.id)).map((e) => e.id),
          remote: host.remote,
          dress: dressPush,
          warn: (text) => ctx.ui.notify(text, "warning"),
          onReady(config) {
            telegramConfig = config;
            each((app) => app.channelReady?.(config));
          },
          stop: stopJob,
          view,
          classifier: createIntentClassifier(
            db,
            () => ctx,
            extensionTools.some(({ name, places }) => name === "web_search" && places.includes("telegram")),
          ),
        });
      }
      if (ctx.mode === "tui" && process.env.AOA_WEB !== "off") {
        for (const { id, web } of live) if (web) pages.set(id, web);
      }
    } catch (error) {
      stop.abort();
      await telegram?.close();
      await Promise.allSettled([closeApps()]);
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
        closeApps(),
        ...pending,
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
    ctx.ui.notify("请用 /aoa:bot thread new 或 /aoa:bot thread 编号 切换会话。", "warning");
    return { cancel: true };
  }
  pi.on("session_before_switch", keepHost);
  pi.on("session_before_fork", keepHost);
  pi.on("session_before_tree", keepHost);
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
    if (!ready) return { action: "handled" };
    try {
      const { text, images } = terminalImages(event);
      if (images.length) host.input(text, images);
      else return { action: input(text) ? "handled" : "continue" };
    } catch (error) {
      ctx.ui.notify(String(error), "error");
    }
    return { action: "handled" };
  });
  pi.on("user_bash", (event) => {
    if (!input((event.excludeFromContext ? "!!" : "!") + event.command)) return;
    return { result: { output: "已作为输入处理", exitCode: 0, cancelled: false, truncated: false } };
  });

  function command(name: string, ...[description, run, getArgumentCompletions]: CommandSpec) {
    if (registered.has(name) && !appCommands.has(name)) throw new Error("命令重复 /aoa:" + name);
    registered.add(name);
    const handler = async (args: string) => {
      if (!ready) return;
      try {
        if (name === "bot") ctx.ui.setWidget("aoa-image", undefined);
        const result = await withOriginSession(host?.selectedSessionId(), () => run(args.trim()));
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
  function waitingApprovals() {
    return db
      .prepare("SELECT id, app, kind, pending_action FROM inbox WHERE status='waiting' ORDER BY id")
      .all() as WaitingApprovalRow[];
  }
  function decideApproval(id: number, approve: boolean) {
    const owner = String(db.prepare("SELECT app FROM inbox WHERE id=? AND status='waiting'").get(id)?.app);
    if (failed.has(owner)) return `${failure(owner)}任务 #${id} 暂不处理。`;
    const app = running.get(decide(db, id, approve));
    if (app?.decided) return app.decided(id, approve);
    return approve ? `已批准，任务 #${id} 重新排队。` : `已拒绝，任务 #${id} 不会执行。`;
  }
  function stopJob(id: number) {
    const job = inboxItem(db, id);
    if (!job) return `没有任务 #${id}。`;
    if (failed.has(job.app)) return `${failure(job.app)}任务 #${id} 暂不处理。`;
    const app = running.get(job.app);
    if (!app) return `请先启用 ${job.app}，再停止它的任务。`;
    return app.stop?.(id) ?? `${appName(job.app)} 的任务不能中途停止。`;
  }
  const jobOrigin = (job: InboxItem) => jobLabel(modules.get(job.app) ?? { id: job.app }, job.kind, job.source ?? "");
  /** 任务号在 inbox 和各应用命令里通用，打开的是同一份结果。 */
  function openJob(id: number): Display | void {
    const job = inboxItem(db, id);
    if (!job) return `没有任务 #${id}。`;
    if (failed.has(job.app)) return failure(job.app);
    if (job.status === "waiting") return approvalsCard([job]);
    const result = host.result(id);
    return result ? result.view : jobCard({ ...job, origin: jobOrigin(job) }, appName(job.app));
  }
  function permissions() {
    const apps = equipped();
    const tools = toolNames(apps);
    return hostPermissionsCard({
      mainTools: tools ? `${tools}（应用工具只派单至 Inbox） · Telegram 聊天可用　${apps.flatMap(({ remoteTools = [] }) => remoteTools).join(" · ") || "无"}` : "主 Agent 无工具。应用工具已停用，原审批保留。",
      waitingCount: waitingApprovals().length,
      appSections: live.flatMap(({ id, permissions }) =>
        permissions ? [{ title: "应用权限 · " + appName(id), rows: permissions() }] : [],
      ),
    });
  }
  function timerPlans(): Card {
    const appPlans = timers();
    const plans = [morningTimerRow(readMorningState(db)), ...appPlans];
    const pages = appPlans.filter((plan) => plan.page && page(plan.app));
    return {
      title: "Timer · 定时计划",
      badge: `${plans.length} 项计划`,
      badgeTone: plans.length ? "brand" : "muted",
      rows: plans.length ? plans.map(({ label, text }) => ({ label, text })) : [{ text: "暂无启用的计划。", tone: "muted" }],
      hint: [...new Set(pages.map((plan) => `/aoa:${plan.app} open → ${plan.page}`))].join("    "),
    };
  }
  function morning(args: string): Display {
    if (!args) return morningCard(readMorningState(db));
    if (args.trim().toLowerCase() === "now") return host.runCheckNow().message;
    return configureMorning(db, args).message;
  }
  function inbox(args: string): Display | void {
    if (!args) {
      const jobs = inboxItems(db);
      if (!jobs.length) return "Inbox 暂无记录。";
      return inboxListCard(jobs.map((job) => ({ ...job, origin: jobOrigin(job) })));
    }
    const id = taskNumber(args);
    if (id) return openJob(id);
    const act = /^(?:(stop|approve|deny)\s+#?([1-9]\d{0,14})|resolve\s+#?([1-9]\d{0,14})\s+confirm)$/i.exec(args);
    if (!act) return usageOf("alwayson inbox", "/aoa:");
    const verb = act[1]?.toLowerCase();
    if (verb === "stop") return stopJob(Number(act[2]));
    if (verb) return decideApproval(Number(act[2]), verb === "approve");
    const owner = String(db.prepare("SELECT app FROM inbox WHERE id=?").get(act[3])?.app ?? "");
    if (failed.has(owner)) return `${failure(owner)}任务 #${act[3]} 暂不处理。`;
    const app = running.get(owner);
    if (owner && !app) return `请先启用 ${owner}，再核对它的任务。`;
    return app?.resolve?.(Number(act[3])) ?? "没有这项待核对的操作。";
  }
  function completeInbox(prefix: string) {
    const recent = inboxItems(db);
    const typed = prefix.trimStart();
    const items = [
      ...recent.map((job) => ({ value: String(job.id), description: `${job.kind} · ${job.status}` })),
      ...recent.flatMap((job) => {
        const verbs =
          job.status === "waiting" ? ["approve", "deny"]
          : job.status === "unknown" ? ["resolve"]
          : ["pending", "running"].includes(job.status) ? ["stop"]
          : [];
        return verbs.map((verb) => ({
          value: `${verb} ${job.id}${verb === "resolve" ? " confirm" : ""}`,
          description: verb === "resolve" ? "核对结果未知的任务" : job.kind,
        }));
      }),
    ].filter((item) => item.value.startsWith(typed) && item.value !== prefix.trim());
    return items.length ? items.map((item) => ({ ...item, label: item.value })) : null;
  }
  function loadModeLabel(mode: MemoryLoadMode): string {
    if (mode === "full") return "每次对话带全文";
    if (mode === "summary") return "每次对话带摘要";
    return "不会自动带上";
  }
  function missingMemory(path: string): string {
    const similar = suggestMemoryPaths(db, path);
    if (!similar.length) return `未找到记忆：${path}`;
    return `未找到记忆：${path}。相近的路径：\n${similar.map((p) => `- ${p}`).join("\n")}`;
  }
  function memory(args: string): Display {
    if (args) {
      const showMatch = /^show\s+(\S+)$/i.exec(args);
      if (showMatch) {
        const path = showMatch[1];
        const found = readMemory(db, path);
        if (!found) return missingMemory(path);
        const rows: Card["rows"] = [
          { label: "路径", text: found.path },
          { label: "类型", text: `${found.kind} · ${loadModeLabel(memoryLoadMode(found))}` },
          { label: "更新", text: new Date(found.updated).toLocaleString("zh-CN") },
        ];
        if (found.summary) rows.push({ label: "摘要", text: found.summary });
        rows.push({ divider: true, label: "全文", text: "" }, { text: found.content });
        return {
          title: `Memory · ${found.path}`,
          badge: found.kind,
          badgeTone: "brand",
          rows,
          hint: `/aoa:alwayson memory delete ${found.path}`,
        };
      }
      const deleteMatch = /^delete\s+(\S+)(?:\s+(\S+))?$/i.exec(args);
      if (deleteMatch) {
        const [, path, confirmation] = deleteMatch;
        const found = readMemory(db, path);
        if (!found) return missingMemory(path);
        if (confirmation && confirmation.toLowerCase() !== "confirm") {
          return usageOf("alwayson memory", "/aoa:");
        }
        if (!confirmation) {
          return {
            title: `准备删除记忆 · ${found.path}`,
            badge: "待确认",
            badgeTone: "warning",
            rows: [
              { label: "路径", text: found.path },
              { label: "类型", text: `${found.kind} · ${loadModeLabel(memoryLoadMode(found))}` },
              { label: "更新", text: new Date(found.updated).toLocaleString("zh-CN") },
              { divider: true, label: "将删除以下内容", text: "" },
              { text: found.content },
            ],
            hint: `确认请运行：/aoa:alwayson memory delete ${found.path} confirm`,
          };
        }
        const mentionedInIndex = found.path !== "index.md" && indexMentionsPath(db, found.path);
        deleteMemory(db, found.path);
        return mentionedInIndex
          ? `已删除记忆：${found.path}。\n提示：index.md 中仍提到 ${found.path}，未自动修改，请按需手动更新。`
          : `已删除记忆：${found.path}。`;
      }
      const entry = /^set\s+([^\s]{1,80})\s+(.{1,2000})$/u.exec(args);
      if (!entry) return usageOf("alwayson memory", "/aoa:");
      const [, key, value] = entry;
      if (key === "name") return "请用 Pi 的 /name 设置昵称。";
      const owner = entries.find((entry) => key.startsWith(entry.id + "."))?.id;
      if (owner) {
        const app = live.find(({ id }) => id === owner);
        if (failed.has(owner)) return failure(owner);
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
    const agentEntries = listMemory(db);
    const card = memoryCard(coreNotes, appNotes);
    if (agentEntries.length) {
      if (card.rows.length === 1 && card.rows[0].label === "记忆") card.rows = [];
      card.rows.push(
        { divider: true, label: `${agentName}长期记忆（show 查看全文，delete 删除）`, text: "" },
        ...agentEntries.map((entry) => ({
          label: entry.path,
          text: `[${loadModeLabel(memoryLoadMode(entry))}] ${entry.summary || entry.kind}`,
        })),
      );
      card.badge = `${Object.keys(coreNotes).length + appNotes.length + agentEntries.length} 条`;
    }
    return card;
  }
  function completeMemory(prefix: string) {
    const sub = /^(show|delete)\s+(.*)$/i.exec(prefix.trimStart());
    if (sub) {
      const verb = sub[1].toLowerCase();
      const rest = sub[2];
      return (
        complete(
          listMemory(db).map((entry) => entry.path),
          rest,
        )?.map((item) => ({ ...item, value: `${verb} ${item.value}` })) ?? null
      );
    }
    return complete(["set ", "show ", "delete "], prefix);
  }
  async function changeGoals(args: string) {
    const work = goalsCommand(db, args);
    pending.add(work);
    try {
      each((app) => app.goalsChanged?.());
      return formatGoalsCard(await work, args);
    } finally {
      pending.delete(work);
    }
  }
  function agents(args: string, session = target): Card | string {
    const log = /^log(?:\s+(.+))?$/i.exec(args);
    if (log) {
      const target = log[1] ?? "main";
      const history = callHistory(db, target);
      return history.startsWith("用法") ? history : callAuditCard(target, history);
    }
    const card = agentCard(db, host.model(), args, equipped(), { tools: true });
    if (session && /^main\s+context$/i.test(args))
      card.rows.unshift({ label: "会话", text: session }, { label: "模型", text: host.model() });
    return card;
  }
  /** 本体概况。 */
  function botCard(thread = host.currentSession().replace(/^\/aoa:.*/, "还没有话题")): Card {
    return {
      title: `本体 · ${agentName}`,
      rows: [
        { label: "identity", text: `${agentName} · ${workspace.identity.agentId.slice(0, 8)} · 版本 ${workspace.identity.version}`, tone: "brand" },
        { label: "goal", text: goalSummary(db) },
        { label: "thread", text: thread },
      ],
      hint: children("bot").map(({ path }) => "/aoa:" + path).join("    "),
    };
  }
  /** 心跳和五大机制，一屏看全。 */
  function alwaysOnCard(): Card {
    paint();
    const { inbox, unread, timers, memory, pulse, status, uptime } = consoleView;
    const channel = telegram?.status() ?? "Telegram 已关闭";
    return {
      title: "常驻 · 心跳与五大机制",
      rows: [
        { label: "心跳", text: `${status} · ${pulse} · 已运行 ${uptime}`, tone: consoleView.overdue ? "warning" : "success" },
        { label: "Timer", text: `${timers.active} 项运行 · ${timers.paused} 项暂停` },
        {
          label: "Inbox",
          text: `执行中 ${inbox.running} · 排队 ${inbox.pending}${inbox.unknown ? ` · 待核对 ${inbox.unknown}` : ""}`,
          tone: inbox.unknown ? "warning" : undefined,
        },
        { label: "Outbox", text: `${unread} 项未读`, tone: unread ? "warning" : undefined },
        { label: "Memory", text: `${memory} 条笔记` },
        { label: "Permission", text: `${inbox.waiting} 项待审批`, tone: inbox.waiting ? "warning" : undefined },
        { label: "渠道", text: channel },
      ],
      hint: children("alwayson").map(({ path }) => "/aoa:" + path).join("    "),
    };
  }
  /** 只列已启用的应用。没启动成功的写明原因。 */
  function helpCard(): Card {
    const apps = entries
      .filter((entry) => entry.active && registered.has(entry.id))
      .map(({ id }): Row =>
        failed.has(id)
          ? { label: "/aoa:" + id, text: `应用 · ${appName(id)} 启动失败`, detail: failed.get(id), tone: "error" }
          : { label: "/aoa:" + id, text: "应用 · " + appName(id), detail: appUsage(id).slice(1).join(" · "), tone: "accent" },
      );
    const rows = menu().map(({ name, about, next }): Row => ({
      label: "/aoa:" + name,
      text: about,
      detail: name === "image" ? "add · " + next.join(" · ") : next.join(" · "),
      tone: "brand",
    }));
    rows.splice(-1, 0, ...apps); // help 放在最后
    return { title: `${agentName} · 命令`, rows, hint: "输入一级命令看概况，后面加二级命令看细节。" };
  }

  type Section = {
    run(args: string): Display | void | Promise<Display | void>;
    complete?(prefix: string): { value: string; label: string; description?: string }[] | null;
  };
  /** 每条宿主命令的实现，与 commands.ts 的命令表一一对应。 */
  const sections: Record<string, Section> = {
    "bot identity": {
      run: () =>
        identityCard({
          identity: workspace.identity,
          lastBeat,
          goals: goalSummary(db),
          nickname: notes(db).name,
          activeGrants: activeGrantsCount(),
        }),
    },
    "bot goal": {
      run(args) {
        const view = goalsView(db, args);
        return view === undefined ? changeGoals(args) : formatGoalsCard(view, args);
      },
      complete: completeGoals,
    },
    "bot thread": { run: (args) => host.thread(args), complete: (prefix) => host.completeThread(prefix) },
    "alwayson heartbeat": { run: () => heartbeatCard(db, Date.now(), timers()) },
    "alwayson wake": { run: () => wakesCard(host.wakes(10)) },
    "alwayson timer": { run: timerPlans },
    "alwayson check": { run: morning, complete: (prefix) => complete(["on", "off", "08:00", "now"], prefix) },
    "alwayson inbox": { run: inbox, complete: completeInbox },
    "alwayson outbox": {
      run(args) {
        const id = taskNumber(args);
        return id ? openJob(id) : args ? usageOf("alwayson outbox", "/aoa:") : host.outbox();
      },
      complete: (prefix) => host.completeOutbox(prefix),
    },
    "alwayson memory": { run: memory, complete: completeMemory },
    "alwayson permission": { run: permissions },
    image: {
      run(args) {
        ctx.ui.setWidget("aoa-image", undefined);
        if (args === "hide") return;
        const add = /^add\s+(?:"([^"]+)"|'([^']+)'|([^"'\s]+))(?:\s+([\s\S]+))?$/.exec(args);
        if (add) {
          host.input(add[4] ?? "", [localImage(add[1] ?? add[2] ?? add[3])]);
          return;
        }
        const save = /^save(?:\s|$)/.test(args);
        const view = imageView(db, host.selectedSessionId(), save ? "show" + args.slice(4) : args, "/aoa:");
        if (view.photo) {
          const hint = showPicture(ctx, view.photo, save);
          return hint ? view.text + " · " + hint : view.text;
        }
        return args ? view.text : view.text + '\n/aoa:image add "图片路径" [问题] · 也可按 Ctrl+V 粘贴图片。';
      },
      complete: prefix => complete(["add ", "list", "show", "save", "hide"], prefix),
    },
    agent: { run: (args) => agents(args), complete: completeAgents },
    help: {
      run: (args) => (args === "version" ? versionText() : args && args !== "menu" ? usageOf("help", "/aoa:") : helpCard()),
      complete: (prefix) => complete(["menu", "version"], prefix),
    },
  };
  function completeAgents(prefix: string) {
    const log = /^log\s+(.*)$/.exec(prefix.trimStart());
    if (log)
      return (
        complete(["main", "classifier", ...inboxItems(db).map((job) => String(job.id))], log[1])?.map((item) => ({ ...item, value: "log " + item.value })) ?? null
      );
    const roles = completeAgent(prefix, live) ?? [];
    const own = !/\s/.test(prefix.trim()) && "log".startsWith(prefix.trim()) && !prefix.endsWith("log ");
    const items = own ? [...roles, { value: "log ", label: "log", description: "回查过去的模型调用" }] : roles;
    return items.length ? items : null;
  }
  function completeGoals(prefix: string) {
    const rows = db.prepare("SELECT id, objective FROM goals ORDER BY id DESC LIMIT 12").all() as {
      id: number;
      objective: string;
    }[];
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
      ...goalUsages(db, "feedback").map(({ app }) => `feedback ${app} `),
      ...evidenceActions(db).map((action) => action + " "),
    ];
    return complete(base, prefix);
  }
  const overviews: Record<string, () => Card> = { bot: () => botCard(), alwayson: alwaysOnCard };
  /** 没有参数的命令后面多写了内容时说明用法，不悄悄忽略。 */
  function runSection(path: string, args: string) {
    if (args && !hostCommands.find((item) => item.path === path)?.usage) return usageOf(path, "/aoa:");
    return sections[path].run(args);
  }
  function runGroup(group: string, args: string) {
    if (sections[group]) return runSection(group, args);
    if (!args) return overviews[group]();
    const [name] = args.split(/\s+/, 1);
    const path = `${group} ${name.toLowerCase()}`;
    return sections[path] ? runSection(path, args.slice(name.length).trim()) : usageOf(group, "/aoa:");
  }
  const DIRECT_VIEW = { value: "", label: "直接查看", description: "不带参数直接查看" };
  function completeGroup(group: string, prefix: string) {
    if (!ready) return null;
    if (sections[group]) {
      const items = sections[group].complete?.(prefix) ?? null;
      if (prefix === "" || prefix.trim() === "") {
        return items ? [DIRECT_VIEW, ...items] : null;
      }
      return items;
    }
    const typed = prefix.trimStart();
    const [name] = typed.split(/\s+/, 1);
    if (/\s/.test(typed)) {
      const rest = typed.slice(name.length).trimStart();
      const items = sections[`${group} ${name}`]?.complete?.(rest);
      const mapped = items?.map((item) => ({ ...item, value: `${name} ${item.value}` })) ?? null;
      if (rest === "" && hostCommands.some((item) => item.path === `${group} ${name}` && !item.telegramOnly)) {
        return [{ value: name, label: "直接查看", description: "不带参数直接查看" }, ...(mapped ?? [])];
      }
      return mapped;
    }
    // Exact match on a complete command name with NO trailing space: return null so Enter executes immediately.
    if (typed && children(group).some((item) => !item.telegramOnly && item.name === typed)) {
      return null;
    }
    const next = children(group).filter((item) => !item.telegramOnly && item.name.startsWith(typed));
    return next.length
      ? next.map((item) => ({ value: item.name + (item.usage ? " " : ""), label: item.name, description: item.about }))
      : null;
  }
  for (const { name, about } of groups) {
    command(name, about, (args) => runGroup(name, args), (prefix) => completeGroup(name, prefix));
    completing.push(name);
  }
  /** Telegram 查看宿主内容，与终端走同一份实现，但不带本机会话。能否查看由命令表决定。 */
  function view(path: string, args: string, remote: { chat: boolean }) {
    const full = `${path} ${args}`.trim();
    if (/^bot\s+thread\b/i.test(full)) return "请在本机终端查看。";
    if (full === "bot") return displayText(botCard(remote.chat ? "发 /bot thread 查看" : "远程对话未开启"));
    if (path === "image") return "请使用 /image list 或 /image show。";
    if (path === "agent") return displayText(agents(args, ""));
    const result = sections[path] ? runSection(path, args) : runGroup(path, args);
    if (result === undefined || result instanceof Promise) return "请在本机终端查看。";
    return displayText(result);
  }

  /** 应用自己的命令名，写在应用标识后面。与标识同名的命令自己处理全部参数。 */
  const appVerbs = (id: string) => Object.entries(modules.get(id)?.commands ?? {}).filter(([name]) => name !== id);
  function appUsage(id: string) {
    const app = running.get(id);
    return ["", "任务号", ...(page(id) ? ["open"] : []), ...appVerbs(id).map(([name]) => name), ...(app?.usage ?? [])];
  }
  /**
   * 每个应用只有一个入口 `/aoa:<标识>`。不带参数看概况，`open` 打开网页，任务号打开结果。
   * 运行中会换版本，所以执行时才去取现在的应用。
   */
  function appCommand(id: string) {
    const module = modules.get(id);
    if (module && !module.channels.includes("tui")) return;
    const late = ready && !appCommands.has(id);
    command(
      id,
      module ? `[应用] ${appName(id)}` : "[应用] 启动失败，查看原因",
      (args) => {
        if (failed.has(id)) return failure(id);
        const app = running.get(id);
        if (!app) return paused.has(id) ? `${appName(id)} 正在更换版本，请稍后再试。` : `${appName(id)} 没有启用，数据保留。`;
        if (modules.get(id)?.commands?.[id]) return app.run(id, args);
        if (args === "open") return openWeb(id);
        const job = taskNumber(args);
        if (job) return openJob(job);
        if (args) {
          const [name] = args.split(/\s+/, 1);
          if (appVerbs(id).some(([own]) => own === name)) return app.run(name, args.slice(name.length).trim());
          return app.command?.(args) ?? "用法 " + appUsage(id).map((text) => `/aoa:${id} ${text}`.trim()).join(" · ");
        }
        const summary = app.summary();
        const view = app.stats?.() ?? (typeof summary === "string" ? summary : summary.text);
        return typeof view === "string" ? appStatsCard(id, view, !!page(id)) : view;
      },
      (prefix) => {
        if (modules.get(id)?.commands?.[id]) return null;
        const own = (running.get(id)?.usage ?? []).filter((text) => /^[a-z]/.test(text));
        return complete(
          [...(page(id) ? ["open"] : []), ...appVerbs(id).map(([name]) => name), ...own.map((text) => text.replace(/\s.*/, " "))],
          prefix,
        );
      },
    );
    appCommands.add(id);
    // Pi 只在启动时收集一次补全，套一层空的让它重新收集。
    if (late) ctx.ui.addAutocompleteProvider?.((current) => current);
    if (!module) return;
    if (!module.commands?.[id] && !completing.includes(id)) completing.push(id);
    const [verb] = appVerbs(id)[0] ?? [];
    appActions.set(id, ["/aoa:" + id, ...(verb ? [`/aoa:${id} ${verb}`] : [])]);
  }
  for (const { id, active } of entries) {
    // Pi 的命令登记后撤不掉，先查应用标识是否与宿主命令重名。
    if (registered.has(id)) fail(id, "命令重复 /aoa:" + id);
    else if (modules.has(id) || active) appCommand(id);
  }
}
