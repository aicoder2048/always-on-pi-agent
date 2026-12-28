import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { parseTelegram } from "../channels/telegram/config.ts";
import {
  openTelegram,
  telegramPhoto,
  telegramRich,
  type AcceptReply,
  type NLRule,
  type OpenTelegramOptions,
  type Receiver,
  type ResendResult,
  type TelegramActionSpec,
} from "../channels/telegram/index.ts";
import type { App, AppApi } from "./capabilities.ts";
import type { AppTelegramReply } from "./app-api.ts";
import type { Host } from "./bridge.ts";
import { transaction } from "./db.ts";
import { inboxItem, inboxItems, type InboxItem } from "./inbox.ts";
import { jobStatus } from "../channels/tui/views.ts";
import { groups, hostCommands, usageOf } from "./commands.ts";
import { agentName } from "../core/config.ts";
import { appName } from "./registry.ts";
import {
  appReply,
  decodeRichMessage,
  encodeRichMessage,
  TelegramActionRegistry,
  type IntentSource,
} from "./telegram-actions.ts";
import { createTelegramRouter, remoteThread, type IntentClassifier, type RemoteChatBridge } from "./telegram-router.ts";
import { createTelegramNav } from "./telegram-nav.ts";
import { formatTelegramMarkdown, formatTelegramRich } from "./telegram-format.ts";

export type { IntentClassification, IntentClassifier } from "./telegram-router.ts";

const reserved = new Set(["core", "start", "confirm", "cancel", ...groups.map(({ name }) => name)]);

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function addonNlRule(appId: string, subcommand?: string, keywords?: readonly string[]): NLRule {
  const escapedId = escapeRegex(appId);
  const escapedSub = subcommand ? escapeRegex(subcommand) : "";
  const addressed = subcommand
    ? new RegExp(
        `^(?:帮我|请)?(?:用|运行|执行|调用|让)\\s*${escapedId}(?:\\s+${escapedSub})(?:\\s+(.*))?$`,
        "i",
      )
    : new RegExp(
        `^(?:帮我|请)?(?:用|运行|执行|调用|让)\\s*${escapedId}(?:处理|执行|运行)?(?:\\s+(.*))?$`,
        "i",
      );
  const keywordRegex = keywords?.length
    ? new RegExp(`^(?:帮我|请)?(?:${keywords.map(escapeRegex).join("|")})(?:[：:\\s]+(.*))?$`, "i")
    : undefined;
  return {
    match(text) {
      const m1 = addressed.exec(text);
      if (m1) return { args: (m1[1] ?? "").trim(), confidence: 0.92 };
      const m2 = keywordRegex?.exec(text);
      if (m2) return { args: (m2[1] ?? "").trim(), confidence: 0.9 };
    },
  };
}

/** 简单应用只写了处理函数时，由宿主接成接收器。`others` 已占用的命令不能再用。 */
export function addonReceiver(
  db: DatabaseSync,
  app: App,
  api: AppApi,
  others: readonly Receiver[] = [],
): Receiver | undefined {
  const taken = others.flatMap(({ app, actions = [] }) => [
    "/" + app,
    ...actions.flatMap(({ slash, aliases = [] }) => [slash, ...aliases].map((text) => text.split(" ")[0])),
  ]);
  const handler = app.telegram;
  const declared = app.telegramActions?.length ? app.telegramActions : undefined;
  if (
    (!handler && !declared) ||
    reserved.has(app.id) ||
    taken.includes("/" + app.id) ||
    !app.channels.includes("telegram") ||
    !app.capabilities.includes("telegram")
  )
    return;
  const name = "/" + app.id;
  const actions: TelegramActionSpec[] = declared
    ? declared.map((act, index) => ({
        id: `${app.id}.${act.id}`,
        app: app.id,
        slash: act.subcommand ? `${name} ${act.subcommand}` : name,
        menuCommand: index === 0 ? { command: app.id, description: act.description } : undefined,
        scope: "manager",
        risk: act.risk ?? "write",
        confirmOnNL: Boolean(act.confirm),
        typed: act.typed,
        description: act.description,
        examples: act.examples,
        nlRules: act.typed ? [] : [addonNlRule(app.id, act.subcommand, act.keywords)],
      }))
    : [
        {
          id: `${app.id}.run`,
          app: app.id,
          slash: name,
          menuCommand: { command: app.id, description: `运行 ${app.id}` },
          scope: "manager",
          risk: "write",
          description: `应用 ${app.id}`,
          examples: [`用 ${app.id} 执行任务`],
          nlRules: [addonNlRule(app.id)],
        },
      ];

  const sortedDeclared = declared
    ? [...declared].sort((a, b) => (b.subcommand?.length ?? 0) - (a.subcommand?.length ?? 0))
    : undefined;

  return {
    app: app.id,
    help: declared ? `${app.id} · ${actions.map((a) => a.slash).join(" · ")}` : name,
    actions,
    accept({ manager, text }) {
      if (!manager || (text !== name && !text.startsWith(name + " "))) return;
      const rest = text.slice(name.length).trim();
      let runFn: ((args: string, api: AppApi) => string | AppTelegramReply) | undefined;
      let args = rest;
      if (sortedDeclared) {
        for (const act of sortedDeclared) {
          if (act.subcommand) {
            if (rest === act.subcommand) {
              runFn = act.run;
              args = "";
              break;
            }
            if (rest.startsWith(act.subcommand + " ")) {
              runFn = act.run;
              args = rest.slice(act.subcommand.length + 1).trim();
              break;
            }
          } else {
            runFn = act.run;
            args = rest;
            break;
          }
        }
      }
      if (!runFn) runFn = handler;
      if (!runFn) return;
      try {
        return transaction(db, () => {
          const result = runFn!(args, api);
          const body = typeof result === "string" ? result : result?.text;
          if (typeof body !== "string" || !body.trim()) throw new Error("应用未提供 Telegram 文本回执。");
          if (typeof result === "string") return { managed: true, kind: "receipt", job: null, body };
          const { ask } = result;
          return {
            app: "core", managed: true, kind: "rich", job: null, body: encodeRichMessage(appReply(app.id, result)),
            ...(result.authorization && { authorization: result.authorization }),
            ...(ask !== undefined && { ask: ask && { action: `${app.id}.${ask.action}`, args: ask.args ?? "" } }),
          };
        });
      } catch {
        return { managed: true, kind: "reply", job: null, body: name + " 执行失败，请在本机检查应用。" };
      }
    },
    scheduled: () => [],
    finished: () => false,
    message: ({ kind, body }) => (kind === "reply" || kind === "receipt" ? { text: body } : false),
  };
}

/** 宿主命令的自然说法。 */
function phrases(): Record<string, { examples: readonly string[]; match: RegExp }> {
  const name = escapeRegex(agentName);
  const said = (body: string) => new RegExp(`^(?:${body})[?？!！。]*$`, "i");
  return {
    help: {
      examples: ["你能做什么", "有哪些应用"],
      match: said(
        "帮助|使用说明|怎么用|有哪些(?:命令|功能|指令)|你能做什么|你会什么|菜单|help|(?:看看|查一下|查看|列出)?(?:已启用|当前|安装了)?(?:什么|哪些)?应用(?:列表)?|有哪些应用|apps",
      ),
    },
    alwayson: {
      examples: ["状态怎么样", `${agentName}在线吗`],
      match: said(
        `(?:看看|查一下|查看|查询)?(?:${name}|系统|宿主|当前|运行)?(?:状态|心跳)(?:怎么样|正常吗)?|${name}(?:在线吗|还在吗|正常吗)|心跳正常吗|status`,
      ),
    },
    "bot identity": {
      examples: ["你是谁", "查看身份"],
      match: said(`你是谁|查看身份|自我介绍|(?:看看|查一下)?(?:${name}的?)?身份(?:信息)?|identity`),
    },
    "bot goal": {
      examples: ["我的目标是什么", "看看长期目标"],
      match: said("(?:看看|查一下|查看|列出)?(?:我的?)?(?:长期)?目标(?:进度|列表|状态)?|我的目标是什么|goals?"),
    },
    "alwayson inbox": {
      examples: ["最近有什么任务", "有什么待审批"],
      match: said(
        "(?:看看|查一下|查看|列出)?(?:最近(?:有什么)?|当前)?(?:任务|inbox)(?:列表|进度|状态)?|最近有什么任务|(?:看看|查一下|查看|列出)?(?:待审批|审批)(?:列表|任务)?|有(?:什么|没有)?待审批(?:任务)?吗?|需要我(?:批准|审批)(?:什么)?吗?",
      ),
    },
    "alwayson outbox": {
      examples: ["有未读输出吗", "看看未读"],
      match: said("(?:看看|查一下|查看|列出)?(?:未读(?:输出|结果)?|outbox)|有(?:什么|没有)?(?:未读|新)(?:输出|结果)吗?"),
    },
    "alwayson timer": {
      examples: ["看看定时任务", "有哪些定时计划"],
      match: said(
        "(?:看看|查一下|查看|列出)?(?:所有|全部)?(?:定时任务|定时计划|定时器)(?:状态|列表)?|有哪些定时(?:任务|计划)|timers?",
      ),
    },
  };
}

/** 从宿主命令表生成 Telegram 动作。一级命令进菜单。 */
function buildCoreActions(): readonly TelegramActionSpec[] {
  const said = phrases();
  const overviews = groups.filter(({ name }) => !hostCommands.some(({ path }) => path === name));
  const all = [
    ...hostCommands.map(({ path, about }) => ({ path, about })),
    ...overviews.map(({ name, about }) => ({ path: name, about })),
  ];
  return all.map(({ path, about }): TelegramActionSpec => {
    const phrase = said[path];
    const top = groups.find(({ name }) => name === path);
    return {
      id: "core." + path.split(" ").at(-1),
      ...(path === "image" && { typed: true }),
      app: "core",
      slash: "/" + path,
      ...(top && { menuCommand: { command: top.name, description: top.about } }),
      ...((path === "alwayson inbox" || path === "alwayson outbox") && { tasks: true as const }),
      scope: "manager",
      risk: "read",
      description: about,
      examples: phrase?.examples,
      nlRules: phrase && [{ match: (text) => (phrase.match.test(text) ? { args: "", confidence: 0.95 } : undefined) }],
    };
  });
}

export type ConnectTelegramOptions = {
  apps: string[];
  receivers: Receiver[];
  /** 主动推送输出的应用。没有自己的接收器时，只发不收。 */
  pushes?: readonly { app: string; title: string }[];
  remote?: RemoteChatBridge & {
    sourceLabel?(binding: string, eventId: number): string | undefined;
    wakes?(binding: string): number[];
  };
  warn(message: string): void;
  /** 连接成功且能发消息时调用。 */
  onReady?(config: { tailscaleReports?: string }): void;
  /** 查看宿主内容，与终端是同一份实现。 */
  view?: (path: string, args: string, remote: { chat: boolean }) => string;
  classifier?: IntentClassifier;
  confirmMode?: "smart" | "always";
  now?: () => number;
  /** 推送要换成的样子，例如加按钮。 */
  dress?: OpenTelegramOptions["dress"];
  /** 停止一项任务，返回回执。 */
  stop?: (job: number) => string;
};

function tableExists(db: DatabaseSync, name: string) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
}

function buildCoreHostReceiver(
  db: DatabaseSync,
  options: ConnectTelegramOptions,
  appReceivers: Receiver[],
  bridge?: RemoteChatBridge,
  site?: string,
  resend?: (chat: string, limit?: number, key?: string) => ResendResult,
): { receiver: Receiver; registry: TelegramActionRegistry } {
  const { newTopic, switchTopic } = bridge ?? {};
  // 命令和按钮都从这里换话题，换之前先把没判断完的话交给原来的话题。
  const chat: RemoteChatBridge | undefined = bridge && {
    ...bridge,
    newTopic:
      newTopic &&
      ((binding, title) => {
        if (!router.flushToChat(binding)) throw new Error("前面的话还没交给原话题。");
        return newTopic(binding, title);
      }),
    switchTopic:
      switchTopic &&
      ((binding, id) => {
        if (!router.flushToChat(binding)) return { ok: false, message: "刚才的话还没处理完，没有切换。请稍后再试。" };
        return switchTopic(binding, id);
      }),
  };
  const registry = new TelegramActionRegistry();
  registry.registerMany(buildCoreActions());
  if (!registry.get("core.resend")) {
    registry.register({
      id: "core.resend",
      app: "core",
      slash: "/bot resend",
      scope: "manager",
      risk: "write",
      description: "重发最近未送达的回复",
    });
  }
  if (chat?.newTopic) {
    registry.register({
      id: "core.bot_new",
      app: "core",
      slash: "/bot new",
      scope: "manager",
      risk: "write",
      description: "开启新话题会话（可选标题）",
    });
  }
  const byApp = new Map<string, Receiver>();
  const extraHelpLines: string[] = [];
  const appHelp = new Map<string, string>();
  for (const r of appReceivers) {
    byApp.set(r.app, r);
    if (r.help) appHelp.set(r.app, r.help);
    if (r.actions?.length) registry.registerMany(r.actions);
    else if (r.help) extraHelpLines.push(r.help);
  }

  const imageDigest = (data: string) => createHash("sha256").update(data).digest("hex");

  function respond(body: string, job: number | null = null): AcceptReply {
    return { app: "core", managed: true, kind: "reply", body, job };
  }

  const jobLine = (job: InboxItem) =>
    `#${job.id} · ${appName(job.app)} · ${job.kind} · ${jobStatus(job.status)}${job.unread ? " · 未读" : ""}`;

  function formatInbox() {
    const jobs = tableExists(db, "inbox") ? inboxItems(db) : [];
    if (!jobs.length) return "Inbox · 暂无任务。";
    return ["Inbox · 任务清单", ...jobs.map(jobLine), "发 /alwayson inbox 335 看结果，/alwayson inbox stop 335 停止。审批请在本机做。"].join("\n");
  }

  function formatOutbox() {
    const rows = tableExists(db, "outbox")
      ? db.prepare("SELECT app,kind,job_id FROM outbox WHERE status='unread' ORDER BY id LIMIT 10").all()
      : [];
    if (!rows.length) return "Outbox 暂无未读输出。";
    return [
      `Outbox · ${rows.length} 项未读（查看不改变本机未读状态）`,
      ...rows.map((r) => `#${r.job_id} · ${appName(String(r.app))} · ${r.kind}`),
      "发 /alwayson outbox 335 查看内容。",
    ].join("\n");
  }

  /** 只给看已接入 Telegram 的应用。查看不改变本机未读状态。 */
  function openTask(id: number): AcceptReply {
    const job = tableExists(db, "inbox") ? inboxItem(db, id) : undefined;
    if (!job) return respond(`没有任务 #${id}。发 /alwayson inbox 查看清单。`);
    const target = byApp.get(job.app);
    if (!target && !options.pushes?.some((push) => push.app === job.app))
      return respond(`#${id} 来自 ${appName(job.app)}，它没有接入 Telegram，请在本机终端用 /aoa:alwayson inbox ${id} 查看。`);
    if (job.status === "waiting")
      return respond(`${jobLine(job)}\n🔒 请在本机终端用 /aoa:alwayson inbox ${id} 核对，再用 approve 或 deny 审批。`);
    const origin = site && target?.origin?.() === site ? site : undefined;
    // 应用能给出更合适的展示就用它的，例如带阅读按钮的主题清单。
    const view = target?.message({ kind: "open", job: id, body: "", manager: true, site: origin });
    const row = db.prepare("SELECT body FROM outbox WHERE app=? AND job_id=? ORDER BY id DESC LIMIT 1").get(job.app, id);
    const body = row ? String(row.body) : (job.error ?? "还没有结果。");
    const text = body.length > 3800 ? Array.from(body).slice(0, 3700).join("") + "\n…完整内容请到本机查看。" : body;
    return {
      app: "core",
      managed: true,
      kind: "rich",
      job: null,
      body: encodeRichMessage(view && view.text ? view : { text: `📬 ${jobLine(job)}\n\n${text}` }),
    };
  }

  function rich(payload: Parameters<typeof encodeRichMessage>[0]): AcceptReply {
    return { app: "core", managed: true, kind: "rich", job: null, body: encodeRichMessage(payload) };
  }

  const view = (path: string, args: string) =>
    options.view?.(path, args, { chat: !!chat }) ?? "请在本机终端查看。";
  const nav = createTelegramNav({
    db,
    chat,
    view,
    openTask,
    now: options.now,
  });

  /** 只能在本机做的参数已由路由器拦下，这里只放行命令表写明的写法。 */
  function coreExecute(
    actionId: string,
    given: string,
    input: { chat: string; binding: string; key: string; manager: boolean },
    source: IntentSource,
  ): AcceptReply {
    const path = registry.get(actionId)!.slash.slice(1);
    // 自然语言分类可能带出多余的词，只有明确输入的命令或按钮确认才核对并透传参数。
    const args = source === "slash" || source === "confirm" ? given : "";
    if (path === "image") {
      if (!input.manager || source !== "slash") return respond("请直接输入 /image 命令。");
      if (!chat?.images) return respond("远程图片对话未开启。");
      const view = chat.images(input.binding, args);
      if (!view.photo) return respond(view.text);
      const body = JSON.stringify({ ref: view.ref, digest: imageDigest(view.photo.data) });
      return { ...respond(body), kind: "photo" };
    }
    const command = hostCommands.find((item) => item.path === path);
    if (args && !command?.remote?.test(args))
      return respond(`无法执行「/${path} ${args.slice(0, 80)}」。${usageOf(path, "/")}`);
    if (path === "bot resend") {
      if (!input.manager) return respond("无法执行「/bot resend」。");
      const result = resend?.(input.chat, 5, input.key);
      if (!result || result.resent === 0) return respond("没有需要重发的回复");
      return { app: "core", managed: true, kind: "ack", job: null, body: "" };
    }
    if (input.manager && !args && (path === "alwayson" || path === "bot" || path === "agent")) {
      return rich(nav.groupMenu(path));
    }
    if (path === "alwayson inbox") {
      const job = /^stop\s+#?(\d+)$/i.exec(args);
      return respond(job ? (options.stop?.(Number(job[1])) ?? "请在本机终端停止任务。") : formatInbox());
    }
    if (path === "alwayson outbox") return respond(formatOutbox());
    if (path === "bot thread") return respond(remoteThread(chat, input.binding, Number(args.replace("#", ""))));
    if (path === "help" && args !== "version") {
      const payload = registry.buildHelpPayload({ hasChat: Boolean(chat), extraHelpLines, appHelp });
      if (chat?.newTopic) {
        payload.text = payload.text.replace(
          /(^\/bot .+\n    .+)/m,
          "$1 · new [标题]（新话题）",
        );
      }
      return rich(payload);
    }
    return rich({ text: view(path, args) });
  }

  const router = createTelegramRouter({
    db,
    registry,
    appReceivers: byApp,
    coreExecute,
    openTask,
    chat,
    classifier: options.classifier,
    confirmMode: options.confirmMode,
    now: options.now,
    nav,
  });

  const receiver: Receiver = {
    app: "core",
    accept: router.accept,
    acceptImage: router.acceptImage,
    acceptCallback: router.acceptCallback,
    processAsync: router.processAsync,
    finished: (event) => !!chat?.finished(event),
    scheduled: (binding) => (chat && options.remote?.wakes?.(binding)) || [],
    message({ kind, body, job, binding, resend }) {
      if (kind === "rich") return decodeRichMessage(body);
      if (kind === "photo") {
        if (!binding || !chat?.images) return false;
        const { ref, digest } = JSON.parse(body);
        const view = chat.images(binding, "show " + ref);
        if (!view.photo || imageDigest(view.photo.data) !== digest)
          return { text: "图片已变更或不在当前话题，请重新选择图片。" };
        return { text: view.text, [telegramPhoto]: view.photo };
      }
      if (kind === "reply") return job !== null && !chat ? false : { text: body };
      if (!chat || kind !== "done" || job === null) return false;
      const text = chat.result(job);
      if (!text) return false;
      const sourceLabel = binding ? options.remote?.sourceLabel?.(binding, job) : undefined;
      const sourcePrefix = sourceLabel ? sourceLabel + "\n" : "";
      const reserve = sourcePrefix.length + (resend ? 3 : 0);
      const maxText = Math.max(200, 4000 - reserve);
      const suffix = "\n…完整回复请到本机查看。";
      let formatted = formatTelegramMarkdown(text);
      let outText = formatted.text;
      let outEntities = formatted.entities;
      if (outText.length > maxText) {
        formatted = formatTelegramMarkdown(text, Math.max(100, maxText - suffix.length));
        outText = formatted.text + suffix;
        outEntities = formatted.entities;
      }
      const finalText = sourcePrefix + outText;
      const blocks = formatTelegramRich(text);
      const shifted = sourcePrefix
        ? outEntities
            .map((e) => ({ ...e, offset: e.offset + sourcePrefix.length }))
            .filter((e) => e.offset >= 0 && e.length > 0 && e.offset + e.length <= finalText.length)
        : outEntities;
      return {
        text: finalText,
        ...(shifted.length ? { entities: shifted } : {}),
        ...(blocks
          ? { [telegramRich]: sourceLabel ? [{ type: "paragraph", text: sourceLabel }, ...blocks] : blocks }
          : {}),
      };
    },
  };

  return { receiver, registry };
}

export function connectTelegram(
  db: DatabaseSync,
  options: ConnectTelegramOptions,
  env: NodeJS.ProcessEnv = process.env,
) {
  const { remote, warn } = options;
  const disabled = (message: string) => ({
    status: () => message,
    poll() {},
    async syncMenu() {
      return false;
    },
    async close() {},
    async idle() {},
    async quiet() {},
    replace(_: Pick<ConnectTelegramOptions, "receivers" | "pushes">) {},
  });
  if (env.AOA_TELEGRAM === "off") return disabled("Telegram 已关闭");
  const retired = [
    env.AOA_NEWS_TELEGRAM === "on" && env.AOA_TELEGRAM === undefined && "AOA_NEWS_TELEGRAM",
    env.AOA_NEWS_CHANNELS && !env.AOA_CHANNELS && "AOA_NEWS_CHANNELS",
  ].filter(Boolean);
  if (retired.length) {
    // 继续启动可能连到另一个机器人，或把仅限某个应用的权限放宽到整个宿主。
    const names = retired.join("、");
    warn(
      `${names} 已退役，本次不连接 Telegram。请去掉它，改用 context/channels.json（或用 AOA_CHANNELS 指定路径）。`,
    );
    return disabled(`Telegram 未启动，${names} 已退役`);
  }
  const path = env.AOA_CHANNELS || "context/channels.json";
  if (env.AOA_TELEGRAM !== "on" && !existsSync(path)) return disabled("Telegram 未配置");
  try {
    const config = parseTelegram(JSON.parse(readFileSync(path, "utf8")).telegram);
    if (env.AOA_TELEGRAM !== "on" && config.enabled === false) return disabled("Telegram 已关闭");
    const chatEnabled =
      env.AOA_TELEGRAM_CHAT === "on" || (env.AOA_TELEGRAM_CHAT !== "off" && config.chat !== false);
    const chat = chatEnabled ? remote : undefined;
    let resendImpl: ((chat: string, limit?: number, key?: string) => ResendResult) | undefined;
    /** 由应用清单得出接收器、推送和菜单。换应用时重算一次。 */
    function assemble({ receivers, pushes = [] }: Pick<ConnectTelegramOptions, "receivers" | "pushes">) {
      const { receiver, registry } = buildCoreHostReceiver(
        db,
        { ...options, receivers, pushes },
        receivers,
        chat,
        config.tailscaleReports && "https://" + config.tailscaleReports,
        (targetChat, limit, key) =>
          resendImpl ? resendImpl(targetChat, limit, key) : { resent: 0, message: "没有需要重发的回复" },
      );
      for (const { app, command } of registry.strayMenus())
        warn(`/${command} 没有放进 Telegram 菜单。每个应用只有一个入口，请改成 /${app} 后面的参数。`);
      const silent = pushes
        .filter(({ app }) => app !== receiver.app && !receivers.some((r) => r.app === app))
        .map(({ app }): Receiver => ({
          app,
          accept: () => undefined,
          finished: () => false,
          scheduled: () => [],
          message: () => false,
        }));
      return { receivers: [receiver, ...receivers, ...silent], pushes, menuCommands: registry.menuCommands() };
    }
    const first = assemble(options);
    const channel = openTelegram(db, config, first.receivers, {
      pushes: first.pushes,
      warn,
      dress: options.dress,
      syncMenu: env.AOA_TELEGRAM_MENU !== "off",
      menuCommands: first.menuCommands,
      refreshMarkup: ({ kind, payload }) => {
        if (kind !== "rich" || !payload.reply_markup) return payload;
        const rows = payload.reply_markup.inline_keyboard
          .map((row) =>
            row.filter(
              (btn) =>
                !btn.callback_data ||
                (!btn.callback_data.startsWith("cb:confirm:") &&
                  !btn.callback_data.startsWith("cb:pick:") &&
                  !btn.callback_data.startsWith("cb:chat:")),
            ),
          )
          .filter((row) => row.length > 0);
        if (rows.length) return { ...payload, reply_markup: { inline_keyboard: rows } };
        const { reply_markup: _markup, ...rest } = payload;
        return rest;
      },
    });
    resendImpl = channel.enqueueResends;
    if (config.notify) options.onReady?.({ tailscaleReports: config.tailscaleReports });
    const scope =
      chat && config.notify && (config.interestChatId || config.chatIds.length === 1)
        ? "管理私聊已开启"
        : "宿主命令";
    return {
      ...channel,
      status: () => channel.status() + " · " + scope,
      /** 换上新的应用清单。先停止轮询并等到 `quiet()`。 */
      replace(apps: Pick<ConnectTelegramOptions, "receivers" | "pushes">) {
        const next = assemble(apps);
        channel.replace(next.receivers, next);
      },
    };
  } catch {
    const error = "Telegram 未启动，请检查渠道配置文件、白名单及凭据。";
    warn(error);
    return disabled(error);
  }
}
