import { existsSync, readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { parseTelegram } from "../channels/telegram/config.ts";
import {
  openTelegram,
  type AcceptReply,
  type NLRule,
  type Receiver,
  type TelegramActionSpec,
} from "../channels/telegram/index.ts";
import type { App, AppApi } from "./capabilities.ts";
import type { Host } from "./bridge.ts";
import { transaction } from "./db.ts";
import { inboxItem, inboxItems, type InboxItem } from "./inbox.ts";
import { jobStatus } from "../channels/tui/views.ts";
import { heartbeat, state as heartbeatState } from "./heartbeat.ts";
import { agentName } from "../core/config.ts";
import { appName } from "./registry.ts";
import {
  decodeRichMessage,
  encodeRichMessage,
  TelegramActionRegistry,
  type IntentSource,
} from "./telegram-actions.ts";
import { createTelegramRouter, type IntentClassifier } from "./telegram-router.ts";

export type { IntentClassification, IntentClassifier } from "./telegram-router.ts";

const reserved = new Set([
  "core",
  "start",
  "help",
  "status",
  "identity",
  "goals",
  "apps",
  "inbox",
  "outbox",
  "approvals",
  "timers",
  "confirm",
  "cancel",
  "approve",
  "deny",
  "grant",
  "revoke",
]);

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
        description: act.description,
        examples: act.examples,
        nlRules: [addonNlRule(app.id, act.subcommand, act.keywords)],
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
      let runFn: ((args: string, api: AppApi) => string) | undefined;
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
          const body = runFn!(args, api);
          if (typeof body !== "string" || !body.trim()) throw new Error("应用未提供 Telegram 文本回执。");
          return { managed: true, kind: "receipt", job: null, body };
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

function buildCoreActions(): readonly TelegramActionSpec[] {
  const escapedAgent = escapeRegex(agentName);
  const statusRegex = new RegExp(
    `^(?:(?:看看|查一下|查看|查询)?(?:${escapedAgent}|系统|宿主|当前|运行)?(?:状态|心跳)(?:怎么样|正常吗)?|${escapedAgent}(?:在线吗|还在吗|正常吗)|心跳正常吗|status)[?？!！。]*$`,
    "i",
  );
  const identityRegex = new RegExp(
    `^(?:你是谁|查看身份|自我介绍|(?:看看|查一下)?(?:${escapedAgent}的?)?身份(?:信息)?|identity)[?？!！。]*$`,
    "i",
  );
  return [
  {
    id: "core.help",
    app: "core",
    slash: "/help",
    aliases: ["/start"],
    menuCommand: { command: "help", description: `查看${agentName}与已启用应用的命令及自然语言示例` },
    scope: "manager",
    risk: "read",
    description: "查看帮助与可用能力",
    examples: ["你能做什么", "帮助"],
    nlRules: [
      {
        match(text) {
          if (
            /^(?:帮助|使用说明|怎么用|有哪些(?:命令|功能|指令)|你能做什么|你会什么|菜单|help)[?？!！。]*$/i.test(
              text,
            )
          )
            return { args: "", confidence: 0.96 };
        },
      },
    ],
  },
  {
    id: "core.status",
    app: "core",
    slash: "/status",
    menuCommand: { command: "status", description: `查看${agentName}心跳、任务与应用总览` },
    scope: "manager",
    risk: "read",
    description: `${agentName}系统状态与心跳`,
    examples: ["状态怎么样", `${agentName}在线吗`],
    nlRules: [
      {
        match(text) {
          if (statusRegex.test(text)) return { args: "", confidence: 0.95 };
        },
      },
    ],
  },
  {
    id: "core.identity",
    app: "core",
    slash: "/identity",
    menuCommand: { command: "identity", description: `查看${agentName}身份与使命摘要` },
    scope: "manager",
    risk: "read",
    description: `${agentName}身份信息`,
    examples: ["你是谁", "查看身份"],
    nlRules: [
      {
        match(text) {
          if (identityRegex.test(text)) return { args: "", confidence: 0.95 };
        },
      },
    ],
  },
  {
    id: "core.goals",
    app: "core",
    slash: "/goals",
    menuCommand: { command: "goals", description: "查看当前长期目标（只读）" },
    scope: "manager",
    risk: "read",
    description: "查看长期目标",
    examples: ["我的目标是什么", "看看长期目标"],
    nlRules: [
      {
        match(text) {
          if (
            /^(?:(?:看看|查一下|查看|列出)?(?:我的?)?(?:长期)?目标(?:进度|列表|状态)?|我的目标是什么|goals)[?？!！。]*$/i.test(
              text,
            )
          )
            return { args: "", confidence: 0.95 };
        },
      },
    ],
  },
  {
    id: "core.apps",
    app: "core",
    slash: "/apps",
    menuCommand: { command: "apps", description: "查看已启用的应用与摘要" },
    scope: "manager",
    risk: "read",
    description: "查看已启用应用",
    examples: ["有哪些应用", "已启用什么应用"],
    nlRules: [
      {
        match(text) {
          if (
            /^(?:(?:看看|查一下|查看|列出)?(?:已启用|当前|安装了)?(?:什么|哪些)?应用(?:列表)?|有哪些应用|apps)[?？!！。]*$/i.test(
              text,
            )
          )
            return { args: "", confidence: 0.95 };
        },
      },
    ],
  },
  {
    id: "core.inbox",
    app: "core",
    slash: "/inbox",
    menuCommand: { command: "inbox", description: "任务清单，后面写任务号看结果" },
    tasks: true,
    scope: "manager",
    risk: "read",
    description: "任务列表 (Inbox)",
    examples: ["最近有什么任务", "看看任务列表"],
    nlRules: [
      {
        match(text) {
          if (
            /^(?:(?:看看|查一下|查看|列出)?(?:最近(?:有什么)?|当前)?(?:任务|inbox)(?:列表|进度|状态)?|最近有什么任务|inbox)[?？!！。]*$/i.test(
              text,
            )
          )
            return { args: "", confidence: 0.94 };
        },
      },
    ],
  },
  {
    id: "core.outbox",
    app: "core",
    slash: "/outbox",
    replaced: { "/outbox": "/inbox" },
    scope: "manager",
    risk: "read",
    description: "未读输出清单 (Outbox 只读)",
    examples: ["有未读输出吗", "看看 outbox"],
    nlRules: [
      {
        match(text) {
          if (
            /^(?:(?:看看|查一下|查看|列出)?(?:未读(?:输出|结果)?|outbox)|有(?:什么|没有)?(?:未读|新)(?:输出|结果)吗?|outbox)[?？!！。]*$/i.test(
              text,
            )
          )
            return { args: "", confidence: 0.94 };
        },
      },
    ],
  },
  {
    id: "core.approvals",
    app: "core",
    slash: "/approvals",
    replaced: { "/approvals": "/inbox" },
    scope: "manager",
    risk: "read",
    description: "查看待审批任务",
    examples: ["有什么待审批", "需要我批准什么吗"],
    nlRules: [
      {
        match(text) {
          if (
            /^(?:(?:看看|查一下|查看|列出)?(?:待审批|审批)(?:列表|任务)?|有(?:什么|没有)?待审批(?:任务)?吗?|需要我(?:批准|审批)(?:什么)?吗?|approvals)[?？!！。]*$/i.test(
              text,
            )
          )
            return { args: "", confidence: 0.95 };
        },
      },
    ],
  },
  {
    id: "core.timers",
    app: "core",
    slash: "/timers",
    menuCommand: { command: "timers", description: "查看已启用应用的定时计划总览" },
    scope: "manager",
    risk: "read",
    description: "定时计划总览",
    examples: ["看看定时任务", "有哪些定时计划"],
    nlRules: [
      {
        match(text) {
          if (
            /^(?:(?:看看|查一下|查看|列出)?(?:所有|全部)?(?:定时任务|定时计划|定时器)(?:状态|列表)?|有哪些定时(?:任务|计划)|timers)[?？!！。]*$/i.test(
              text,
            )
          )
            return { args: "", confidence: 0.93 };
        },
      },
    ],
  },
];
}

export type ConnectTelegramOptions = {
  apps: string[];
  receivers: Receiver[];
  /** 主动推送输出的应用。没有自己的接收器时，只发不收。 */
  pushes?: readonly { app: string; title: string }[];
  remote?: Host["remote"];
  warn(message: string): void;
  /** 连接成功且能发消息时调用。 */
  onReady?(config: { tailscaleReports?: string }): void;
  identity?: {
    agentId: string;
    name: string;
    version: string;
    registeredAt: number;
    origin: string;
    document: string;
  };
  summaries?: () => Array<{ id: string; text: string }>;
  timers?: () => Array<{ label: string; text: string }>;
  model?: () => string;
  classifier?: IntentClassifier;
  confirmMode?: "smart" | "always";
  now?: () => number;
  /** 停止一项任务，返回回执。 */
  stop?: (job: number) => string;
};

function tableExists(db: DatabaseSync, name: string) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
}

function goalStateLabel(state: string) {
  switch (state) {
    case "active":
      return "进行中";
    case "paused":
      return "已暂停";
    case "proposed":
      return "待采纳";
    case "completed":
      return "已结束";
    case "cancelled":
      return "已取消";
    case "rejected":
      return "已拒绝";
    default:
      return state;
  }
}

function buildCoreHostReceiver(
  db: DatabaseSync,
  options: ConnectTelegramOptions,
  appReceivers: Receiver[],
  chat?: Host["remote"],
  site?: string,
): { receiver: Receiver; registry: TelegramActionRegistry } {
  const registry = new TelegramActionRegistry();
  registry.registerMany(buildCoreActions());
  const byApp = new Map<string, Receiver>();
  const extraHelpLines: string[] = [];
  const appHelp = new Map<string, string>();
  for (const r of appReceivers) {
    byApp.set(r.app, r);
    if (r.help) appHelp.set(r.app, r.help);
    if (r.actions?.length) registry.registerMany(r.actions);
    else if (r.help) extraHelpLines.push(r.help);
  }

  function respond(body: string, job: number | null = null): AcceptReply {
    return { app: "core", managed: true, kind: "reply", body, job };
  }

  function formatStatus() {
    const lines: string[] = [`🕊️ ${agentName} · 系统状态`];
    if (tableExists(db, "heartbeat")) {
      const h = heartbeat(db);
      if (h) {
        const now = (options.now ?? Date.now)();
        const st = heartbeatState(h, now);
        const mins = h.pid ? Math.max(0, Math.floor((now - h.started) / 60_000)) : 0;
        lines.push(`心跳：${st}${h.pid ? ` · 累计 ${h.beats} 次 · 已运行 ${mins} 分钟` : ""}`);
      }
    }
    if (options.model) lines.push(`主模型：${options.model()}`);
    if (tableExists(db, "inbox")) {
      const counts = db
        .prepare(
          `SELECT
            count(*) FILTER (WHERE status='pending') AS pending,
            count(*) FILTER (WHERE status='running') AS running,
            count(*) FILTER (WHERE status='waiting') AS waiting
           FROM inbox`,
        )
        .get() as { pending: number; running: number; waiting: number };
      lines.push(`Inbox：执行中 ${counts.running} · 排队 ${counts.pending} · 待审批 ${counts.waiting}`);
    }
    if (tableExists(db, "outbox")) {
      const unread = Number(
        db.prepare("SELECT count(*) AS n FROM outbox WHERE status='unread'").get()?.n ?? 0,
      );
      lines.push(`Outbox：${unread} 项未读（Telegram 仅只读预览）`);
    }
    const summaries = options.summaries?.() ?? [];
    if (summaries.length) {
      for (const item of summaries) {
        lines.push(`${appName(item.id)}：${item.text}`);
      }
    } else if (options.apps.length) {
      lines.push(`已启用应用：${options.apps.join(" · ")}`);
    } else {
      lines.push("已启用应用：无");
    }
    return lines.join("\n");
  }

  function formatIdentity() {
    const id = options.identity;
    if (!id) {
      return `🕊️ ${agentName} · 常驻智能体\n身份详情请在本机终端使用 /aoa:identity 查看。`;
    }
    const missionMatch = /##[ \t]+使命\s+([\s\S]*?)(?:\n##[ \t]+|$)/.exec(id.document);
    const mission = missionMatch?.[1]?.trim().split("\n")[0];
    return [
      `🕊️ ${id.name}`,
      `身份标识：${id.agentId.slice(0, 8)}… · 版本 ${id.version}`,
      `登记方式：${id.origin === "created" ? "新建" : "V1 首次登记"} · ${new Date(id.registeredAt).toLocaleString("zh-CN")}`,
      mission && `使命：${mission}`,
    ]
      .filter(Boolean)
      .join("\n");
  }

  function formatGoals() {
    if (!tableExists(db, "goals")) return "暂无长期目标。请在本机用 /aoa:goals new 创建。";
    const rows = db
      .prepare(
        "SELECT id, parent, objective, state FROM goals WHERE state IN ('active','paused','proposed') ORDER BY id LIMIT 10",
      )
      .all() as Array<{ id: number; parent: number | null; objective: string; state: string }>;
    if (!rows.length) return "当前没有进行中或暂停的目标。请在本机用 /aoa:goals new 创建。";
    return [
      "🎯 长期目标（只读）",
      ...rows.map(
        (g) => `${g.parent ? "  ↳ " : ""}G${g.id} · ${goalStateLabel(g.state)} · ${g.objective}`,
      ),
      "🔒 创建、授权或撤权请回本机使用 /aoa:goals。",
    ].join("\n");
  }

  function formatApps() {
    if (!options.apps.length) return "暂无启用的应用。";
    const summaries = new Map((options.summaries?.() ?? []).map((s) => [s.id, s.text]));
    const lines = ["已启用 · " + options.apps.join(" · ")];
    for (const id of options.apps) {
      const text = summaries.get(id);
      if (text) lines.push(`• ${appName(id)}：${text}`);
    }
    return lines.join("\n");
  }

  const jobLine = (job: InboxItem) =>
    `#${job.id} · ${appName(job.app)} · ${job.kind} · ${jobStatus(job.status)}${job.unread ? " · 未读" : ""}`;

  function formatInbox() {
    const jobs = tableExists(db, "inbox") ? inboxItems(db) : [];
    if (!jobs.length) return "Inbox · 暂无任务。";
    return ["Inbox · 任务清单", ...jobs.map(jobLine), "发 /inbox 任务号 看结果，后面加 stop 停止。"].join("\n");
  }

  function formatOutbox() {
    const rows = tableExists(db, "outbox")
      ? db.prepare("SELECT app,kind,job_id FROM outbox WHERE status='unread' ORDER BY id LIMIT 10").all()
      : [];
    if (!rows.length) return "Outbox 暂无未读输出。";
    return [
      `Outbox · ${rows.length} 项未读（查看不改变本机未读状态）`,
      ...rows.map((r) => `#${r.job_id} · ${appName(String(r.app))} · ${r.kind}`),
      "发 /inbox 任务号 查看内容。",
    ].join("\n");
  }

  /** 只给看已接入 Telegram 的应用。查看不改变本机未读状态。 */
  function openTask(id: number): AcceptReply {
    const job = tableExists(db, "inbox") ? inboxItem(db, id) : undefined;
    if (!job) return respond(`没有任务 #${id}。发 /inbox 查看清单。`);
    const target = byApp.get(job.app);
    if (!target && !options.pushes?.some((push) => push.app === job.app))
      return respond(`#${id} 来自 ${appName(job.app)}，它没有接入 Telegram，请在本机终端用 /aoa:inbox ${id} 查看。`);
    if (job.status === "waiting")
      return respond(`${jobLine(job)}\n🔒 请在本机终端用 /aoa:inbox ${id} 核对，再用 approve 或 deny 审批。`);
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

  function formatApprovals() {
    const rows = tableExists(db, "inbox") ? inboxItems(db).filter((job) => job.status === "waiting") : [];
    if (!rows.length) return "没有待审批任务。";
    return ["请在本机用 /aoa:inbox 核对并审批", ...rows.map(jobLine)].join("\n");
  }

  function formatTimers() {
    const items = options.timers?.() ?? [];
    if (!items.length) return "暂无启用的定时计划。";
    return ["⏱️ 定时计划总览（只读）", ...items.map((item) => `• ${item.label}：${item.text}`)].join("\n");
  }

  function coreExecute(
    actionId: string,
    args: string,
    _input: unknown,
    source: IntentSource,
  ): AcceptReply | undefined {
    const stopped = actionId === "core.inbox" && source === "slash" && /^#?([1-9]\d{0,14})\s+stop$/i.exec(args);
    if (stopped) return respond(options.stop?.(Number(stopped[1])) ?? "请在本机终端停止任务。");
    // 旧写法用的是输出编号，换成它所属的任务。
    const output = actionId === "core.outbox" && /^open\s+(\d{1,15})$/.exec(args);
    if (output) {
      const row = db.prepare("SELECT job_id FROM outbox WHERE id=?").get(output[1]);
      return row ? openTask(Number(row.job_id)) : respond(`没有输出 #${output[1]}。发 /inbox 查看清单。`);
    }
    // 自然语言分类可能带出多余的词，只有明确输入的命令才核对参数。/start 会带平台附加的参数。
    const listing = actionId === "core.outbox" && args === "list";
    if (source === "slash" && args && !listing && actionId !== "core.help") {
      const usage = ["core.inbox", "core.outbox", "core.approvals"].includes(actionId)
        ? "/inbox、/inbox 任务号 或 /inbox 任务号 stop"
        : registry.get(actionId)!.slash;
      return respond(`不支持参数「${args.slice(0, 80)}」。用法 ${usage}`);
    }
    switch (actionId) {
      case "core.help":
        return {
          app: "core",
          managed: true,
          kind: "rich",
          job: null,
          body: encodeRichMessage(
            registry.buildHelpPayload({ hasChat: Boolean(chat), extraHelpLines, appHelp }),
          ),
        };
      case "core.status":
        return respond(formatStatus());
      case "core.identity":
        return respond(formatIdentity());
      case "core.goals":
        return respond(formatGoals());
      case "core.apps":
        return respond(formatApps());
      case "core.inbox":
        return respond(formatInbox());
      case "core.outbox":
        return respond(formatOutbox());
      case "core.approvals":
        return respond(formatApprovals());
      case "core.timers":
        return respond(formatTimers());
      default:
        return undefined;
    }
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
  });

  const receiver: Receiver = {
    app: "core",
    accept: router.accept,
    acceptCallback: router.acceptCallback,
    processAsync: router.processAsync,
    finished: (event) => !!chat?.finished(event),
    scheduled: () => [],
    message({ kind, body, job }) {
      if (kind === "rich") return decodeRichMessage(body);
      if (kind === "reply") return job !== null && !chat ? false : { text: body };
      if (!chat || kind !== "done" || job === null) return false;
      const text = chat.result(job);
      if (!text) return false;
      return {
        text:
          text.length > 4000 ? Array.from(text).slice(0, 3900).join("") + "\n…完整回复请到本机查看。" : text,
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
  const { receivers, remote, warn } = options;
  const disabled = (message: string) => ({
    status: () => message,
    poll() {},
    async syncMenu() {
      return false;
    },
    async close() {},
    async idle() {},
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
    const { receiver, registry } = buildCoreHostReceiver(
      db,
      options,
      receivers,
      chat,
      config.tailscaleReports && "https://" + config.tailscaleReports,
    );
    const { pushes = [] } = options;
    const silent = pushes
      .filter(({ app }) => !receivers.some((receiver) => receiver.app === app))
      .map(({ app }): Receiver => ({
        app,
        accept: () => undefined,
        finished: () => false,
        scheduled: () => [],
        message: () => false,
      }));
    const channel = openTelegram(db, config, [receiver, ...receivers, ...silent], {
      pushes,
      syncMenu: env.AOA_TELEGRAM_MENU !== "off",
      menuCommands: registry.menuCommands(),
    });
    if (config.notify) options.onReady?.({ tailscaleReports: config.tailscaleReports });
    const scope =
      chat && config.notify && (config.interestChatId || config.chatIds.length === 1)
        ? "管理私聊已开启"
        : "宿主命令";
    return { ...channel, status: () => channel.status() + " · " + scope };
  } catch {
    const error = "Telegram 未启动，请检查渠道配置文件、白名单及凭据。";
    warn(error);
    return disabled(error);
  }
}
