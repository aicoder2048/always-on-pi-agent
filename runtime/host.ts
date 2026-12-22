import { addonReceiver, connectTelegram } from "./telegram.ts";
import { scopedDatabase } from "./storage.ts";
import type { Provider } from "../apps/news/types.ts";
import { openIdentity } from "../core/identity.ts";
import { goalsCommand, history, installGoals, goalSummary } from "../core/goals.ts";
import { heartbeatMs, heartbeatCard, origin, setHeartbeatState } from "./heartbeat.ts";
import { notes, remember } from "../core/notes.ts";
import { enabled, installed, loadApp } from "./registry.ts";
import { transaction, version } from "./db.ts";
import { complete, type Command, type Display, type Host } from "./bridge.ts";
import { openApp, type AppSummary } from "./capabilities.ts";
import { callHistory, startCall } from "./calls.ts";
import type { DatabaseSync } from "node:sqlite";
import { type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { agentName, configureIdentity, newsEnabled, wordsEnabled } from "../core/config.ts";
import { CommandEditor } from "../channels/tui/command-editor.ts";
import { agentCard, completeAgent, inspectCommand } from "../core/agent.ts";
import { clean, renderCard, type Card } from "../channels/tui/cards.ts";
import {
  consoleSnapshot,
  renderConsoleHeader,
  renderConsoleDashboard,
  renderConsoleFooter,
  type ConsoleApp,
} from "../channels/tui/console.ts";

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
  function paint() {
    const session = "currentSession" in host ? host.currentSession() : "Pi 单会话";
    const input = coach?.inputTarget() ?? ("destination" in host ? host.destination() : undefined) ?? "聊天";
    target = session + " · 输入 → " + input;
    coach?.refresh();
    const snapshot = consoleSnapshot(db, {
      identity: agentName,
      agentId: workspace.identity.agentId,
      session,
      input,
      model: host.model(),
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
    redraw?.();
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
    if (ctx.mode !== "tui") return show({ title, rows: [{ text: clean(text) }] });
    reading = true;
    try {
      await newsModule!.briefPanel(ctx, title, text);
    } finally {
      reading = false;
    }
  }
  function busy() {
    return reading || ctx.mode !== "tui" || !ctx.isIdle() || !!ctx.ui.getEditorText().trim();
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
      if ("cancel" in host) {
        const stopRun = host.cancel;
        detach = ctx.ui.onTerminalInput((data) => {
          if (!reading && data === "\x1b" && stopRun()) return { consume: true };
        });
      }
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
      "列出会话 · new 新建 · open 切换 · stop 停止 · resolve 确认中断",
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
    pi.registerCommand("aoa:" + name, {
      description,
      getArgumentCompletions,
      async handler(args) {
        if (!ready) return;
        try {
          const result = await run(args.trim());
          if (!ready) return;
          if (result !== undefined) show(result);
          paint();
        } catch (error) {
          ctx.ui.notify(String(error), "error");
        }
      },
    });
  }
  command("identity", "查看本地身份、登记方式和生效版本", () => {
    const { agentId, registeredAt, origin, document, version } = workspace.identity;
    return [
      agentId,
      `${origin === "created" ? "新建" : "V1 首次登记"} · ${new Date(registeredAt).toLocaleString("zh-CN")}`,
      `上次心跳 ${lastBeat} · 身份版本 ${version}`,
      document,
      goalSummary(db),
    ].join("\n");
  });
  command(
    "goals",
    [
      "目标与历史 · new / pause / resume / cancel / history",
      words && "Words 授权 grant / revoke",
      useNews && "News 授权 grant G1 news 天数 轮数 兴趣编号 [flex]",
    ]
      .filter(Boolean)
      .join(" · "),
    async (args) => {
      const events = /^history(?:\s+(.+))?$/.exec(args);
      if (events) return history(db, events[1] ?? "");
      const grant = /^grant\s+(G[1-9]\d{0,14})\s+news(?:\s+(.*))?$/i.exec(args);
      if (grant) return news ? news.grant(grant[1], grant[2] ?? "") : "请先启用 News。";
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
        return await work;
      } finally {
        pending.delete(work);
      }
    },
    (prefix) =>
      complete(
        [
          "new ",
          "history",
          "pause ",
          "resume ",
          "cancel ",
          "grant ",
          "revoke ",
          "accept ",
          "reject ",
          ...(words ? ["feedback ", "plan ", "correct ", "retract ", "resolve "] : []),
        ],
        prefix,
      ),
  );
  command("heartbeat", "心跳概览 · 活性、频率与超时规则", () => heartbeatCard(db));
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
      `查看统计 · /aoa:${id} open 打开网页`,
      (args) => {
        if (!args) return stats();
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
  command("app", "查看安装状态、应用统计和网页入口", () => {
    const views = new Map(appViews().map((app) => [app.id, app]));
    return {
      title: "应用与能力",
      rows: [
        { label: agentName, text: "直接聊天 · 会话 · 心跳" },
        { label: "渠道", text: telegram?.status() ?? "Telegram 已关闭" },
        ...entries.map(({ id, available, active }) => {
          const app = views.get(id);
          return {
            label: id[0].toUpperCase() + id.slice(1),
            text: !available ? "不可用 · 未安装" : active ? "已安装 · 已启用" : "已安装 · 已停用，数据保留",
            detail: app
              ? [
                  typeof app.summary === "string" ? app.summary : app.summary.text,
                  [...app.actions, app.web].filter(Boolean).join("    "),
                ]
                  .filter(Boolean)
                  .join("\n")
              : undefined,
          };
        }),
      ],
      hint: "退出后调整 AOA_应用名=on 或 off，历史数据保留。",
    };
  });
  command("permissions", "查看本次可用的工具权限", () =>
    words
      ? wordModule!.permissionCard(scopedDatabase(db, "words"))
      : "主 Agent 无工具。应用工具已停用，原审批保留。",
  );
  command(
    "memory",
    "查看长期记忆 · set 键 内容",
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
      const rows = Object.entries(notes(db)).map(([label, text]) => ({ label, text }));
      if (wordModule) {
        const store = scopedDatabase(db, "words");
        const preferences = wordModule.preferences(store);
        for (const [key, text] of Object.entries(preferences)) rows.push({ label: "words." + key, text });
      }
      return {
        title: "Memory · 长期记忆",
        rows: rows.length ? rows : [{ label: "记忆", text: "暂无记忆笔记。" }],
        hint: "/aoa:memory set 键 内容",
      };
    },
    (prefix) => complete(["set "], prefix),
  );
  command(
    "approvals",
    "查看待审批操作 · approve 或 deny 任务号",
    (args) => {
      if (!coach) return "当前没有启用需要审批的应用。已停用应用的审批保留。";
      if (!args) return coach.approvals();
      const decision = /^(approve|deny)\s+([1-9]\d{0,14})$/.exec(args);
      if (!decision) return "用法 /aoa:approvals approve 任务号 或 /aoa:approvals deny 任务号";
      return coach.decide(Number(decision[2]), decision[1] === "approve");
    },
    (prefix) => {
      if (!ready || !coach) return null;
      const verbs = ["approve ", "deny "];
      return complete(
        prefix.includes(" ") ? verbs.flatMap((verb) => coach.waiting().map((job) => verb + job.id)) : verbs,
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
    "打开下一项输出 · list 只看未读清单",
    (args) => {
      if (words && args !== "list") coach?.restore();
      return host.outbox(args);
    },
    (prefix) => (ready ? host.completeOutbox(prefix) : null),
  );
  command("timer", "查看所有启用应用的定时计划", (args) => {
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
      rows: rows.length ? rows : [{ text: "暂无启用的计划。" }],
      hint: [page("words") && "/aoa:words open → 设置", page("news") && "/aoa:news open → 定时计划"]
        .filter(Boolean)
        .join("    "),
    };
  });
  command(
    inspectCommand,
    "智能体 · 选择 main 或 worker 查看四大基石",
    (args) => {
      const card = agentCard(db, host.model(), args);
      if (target && /^main\s+context$/i.test(args))
        card.rows.unshift({ label: "会话", text: target }, { label: "模型", text: host.model() });
      return card;
    },
    completeAgent,
  );
  command("inbox", "查看任务 · 任务号、main 或 E1 回查实际调用", (args) => {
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
    if (args) return callHistory(db, args);
    const jobs = db
      .prepare(
        `
      SELECT id, kind, json_extract(payload, '$.source') AS source, status, attempts, error
      FROM inbox ORDER BY id DESC LIMIT 8
    `,
      )
      .all();
    if (!jobs.length) return "Inbox 暂无记录。";
    return {
      title: "Inbox · 任务记录",
      badge: "最新在前",
      rows: jobs.map((job) => ({
        label: `#${job.id}`,
        text: `${origin(String(job.kind), String(job.source))} · ${job.kind} · ${job.status} · ${job.attempts} 次`,
        tone: job.status === "failed" ? "error" : job.status === "waiting" ? "warning" : undefined,
        detail: job.status === "unknown" ? String(job.error) : undefined,
      })),
      hint: "/aoa:inbox 任务号 回查实际使用的模型、提示词和上下文。",
    };
  });
}
