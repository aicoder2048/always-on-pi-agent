import type { ImageView, Picture } from "./images.ts";
import { looksLikeCode } from "./authorization.ts";
import type { DatabaseSync as DB } from "node:sqlite";
import type { Incoming, IncomingCallback } from "../channels/telegram/config.ts";
import { agentName } from "../core/config.ts";
import type {
  AcceptReply,
  AsyncSink,
  Receiver,
  TelegramActionSpec,
  TelegramInlineButton,
  TelegramMessagePayload,
} from "../channels/telegram/index.ts";
import { isTransientDbError, transaction, withOriginSession } from "./db.ts";
import { localOnly } from "./commands.ts";
import { taskNumber } from "./inbox.ts";
import { installed } from "./registry.ts";
import { fallbackAppButtons } from "./telegram-nav.ts";
import {
  clearAsk,
  setAsk,
  takeAsk,
  consumeConfirmation,
  createConfirmation,
  encodeRichMessage,
  installTelegramActionTables,
  parseBotFromBinding,
  peekLatestConfirmation,
  recordAudit,
  TelegramActionRegistry,
  type IntentSource,
  type PendingClarifyCandidate,
} from "./telegram-actions.ts";

export type IntentClassification =
  | { kind: "action"; actionId: string; args?: string; confidence: number }
  | { kind: "clarify"; candidates: Array<{ actionId: string; args?: string; label?: string }> }
  | { kind: "chat" }
  | { kind: "ignore" };

export type IntentClassifier = (request: {
  text: string;
  manager: boolean;
  actions: readonly {
    id: string;
    app: string;
    slash: string;
    description: string;
    examples?: readonly string[];
    risk: string;
  }[];
  signal: AbortSignal;
}) => Promise<IntentClassification>;

export function buildClassifierPrompt(request: {
  text: string;
  actions: readonly {
    id: string;
    app: string;
    slash: string;
    description: string;
    examples?: readonly string[];
    risk: string;
  }[];
  /** 手机聊天能不能上网。 */
  web?: boolean;
}): string {
  const catalog = request.actions.map((a) => ({
    id: a.id,
    slash: a.slash,
    description: a.description,
    risk: a.risk,
    examples: a.examples ?? [],
  }));
  return [
    "你是 Telegram 意图路由器。你不能调用任何工具，只能根据可用动作清单输出严格 JSON。",
    "规则：",
    "1. 只能选择下方 actions 中的 id；禁止编造动作，禁止执行本机审批/授权/撤权/取消目标。",
    "2. 明确对应某个动作时输出：{\"kind\":\"action\",\"actionId\":\"...\",\"args\":\"...\",\"confidence\":0.0-1.0}",
    "3. 存在多个合理候选时输出：{\"kind\":\"clarify\",\"candidates\":[{\"actionId\":\"...\",\"args\":\"...\",\"label\":\"...\"}]}",
    "4. 普通聊天或无匹配动作时输出：{\"kind\":\"chat\"}",
    ...(request.web
      ? [
          "5. 聊天助手自己能搜索和读网页。想上网看看、查一下、搜一下，或随口问新闻和近况，都输出 chat。只有用户明说要某个动作做的事（如调研、出报告）时，才选会上网检索的动作。",
        ]
      : []),
    "",
    "可用动作清单：",
    JSON.stringify(catalog),
    "",
    `用户输入：${request.text}`,
  ].join("\n");
}

export function parseClassifierResponse(raw: string): IntentClassification {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return { kind: "chat" };
  }
  if (!parsed || typeof parsed !== "object") return { kind: "chat" };
  const record = parsed as Record<string, unknown>;
  if (record.kind === "ignore") return { kind: "ignore" };
  if (record.kind === "chat") return { kind: "chat" };
  if (
    record.kind === "action" &&
    typeof record.actionId === "string" &&
    record.actionId.trim() &&
    typeof record.confidence === "number" &&
    Number.isFinite(record.confidence)
  ) {
    return {
      kind: "action",
      actionId: record.actionId.trim(),
      args: typeof record.args === "string" ? record.args.trim() : "",
      confidence: Math.max(0, Math.min(1, record.confidence)),
    };
  }
  if (record.kind === "clarify" && Array.isArray(record.candidates)) {
    const candidates = record.candidates
      .filter((item): item is Record<string, unknown> => !!item && typeof item === "object")
      .filter((item) => typeof item.actionId === "string" && item.actionId.trim().length > 0)
      .slice(0, 4)
      .map((item) => ({
        actionId: String(item.actionId).trim(),
        args: typeof item.args === "string" ? item.args.trim() : "",
        label: typeof item.label === "string" ? item.label.trim() : undefined,
      }));
    if (candidates.length) return { kind: "clarify", candidates };
  }
  return { kind: "chat" };
}

export type CoreExecutor = (
  actionId: string,
  args: string,
  input: { chat: string; binding: string; key: string; manager: boolean },
  source: IntentSource,
) => AcceptReply | undefined;

export type RemoteTopicSummary = {
  id: number;
  title: string;
  updatedAt: number;
  active: boolean;
  interrupted?: number;
  storage: string;
};

export type RemoteSwitchResult =
  | { ok: true; sessionId: number; title: string; updatedAt: number; interrupted?: number }
  | { ok: false; message: string };

export type RemoteChatBridge = {
  submit(binding: string, key: string, text: string): number;
  submitImage?(binding: string, key: string, caption: string, image: Picture): number;
  images?(binding: string, args: string): ImageView;
  finished(event: number): boolean;
  result(event: number): string | undefined;
  newTopic?(binding: string, title?: string): number;
  listTopics?(binding: string): RemoteTopicSummary[];
  switchTopic?(binding: string, sessionId: number): RemoteSwitchResult;
  pausedNotice?(binding: string, eventId: number): string | undefined;
  resend?(binding: string, chat: string, limit?: number, key?: string): string;
};

export const REMOTE_CHAT_OFF = "远程对话未开启，手机上没有话题可以查看或切换。";

/** 手机上的话题，只涉及这个聊天自己的。不带编号列清单，带编号切换。 */
export function remoteThread(chat: RemoteChatBridge | undefined, binding: string, id?: number): string {
  if (!chat?.listTopics || !chat.switchTopic) return REMOTE_CHAT_OFF;
  if (id) {
    const result = chat.switchTopic(binding, id);
    if (!result.ok) return result.message;
    const when = new Date(result.updatedAt).toLocaleString("zh-CN");
    const pauseLine = result.interrupted
      ? `\n⚠️ 该会话已暂停（事件 ${result.interrupted}），请回本机终端检查后用 /aoa:bot thread resolve ${result.interrupted} 继续，或发 /bot new 开新话题。`
      : "";
    return `已切换到会话 #${result.sessionId}「${result.title}」（最近活动 ${when}）。${pauseLine}`;
  }
  const topics = chat.listTopics(binding);
  if (!topics.length) return "还没有远程话题。直接发文字开始聊天，或发 /bot new 标题 新建。";
  const lines = topics.map((t) => {
    const mark = t.active ? "▶ " : "";
    const flags = [
      t.active ? "当前" : "",
      t.interrupted ? "已暂停" : "",
      t.storage === "unavailable" ? "不可用" : "",
    ]
      .filter(Boolean)
      .join(" · ");
    const when = new Date(t.updatedAt).toLocaleString("zh-CN");
    return `${mark}#${t.id} · ${t.title}${flags ? `（${flags}）` : ""} · ${when}`;
  });
  return ["📱 你的话题（发 /bot thread 编号 切换，发 /bot new 标题 新建）", ...lines].join("\n");
}

export type RouterOptions = {
  db: DB;
  registry: TelegramActionRegistry;
  appReceivers: ReadonlyMap<string, Receiver>;
  coreExecute: CoreExecutor;
  /** 按任务号打开结果。 */
  openTask(job: number): AcceptReply;
  chat?: RemoteChatBridge;
  classifier?: IntentClassifier;
  confirmMode?: "smart" | "always";
  now?: () => number;
  nav?: {
    handleCallback(input: IncomingCallback): AcceptReply | undefined;
  };
};

const CASUAL_GREETING =
  /^(?:你好|您好|嗨|哈喽|早安|晚安|早上好|中午好|下午好|晚上好|在吗|在不在|谢谢|多谢|感谢|辛苦了|再见|拜拜|嗯|哦|哈哈+|hi|hello|hey|thanks|thank you|bye|ok|okay)[!！。.~～?？\s]*$/i;

const CONFIRM_YES = /^(?:\/confirm|确认|确认执行|好的?|是的?|执行|同意执行|yes|y)[!！。.\s]*$/i;
const CONFIRM_NO = /^(?:\/cancel|取消|算了|不用了?|不要|否|no|n)[!！。.\s]*$/i;

/** 没有这样的命令，但用意明确，直接说明去哪里做。 */
const LOCAL_ONLY_APPROVAL_SLASH = /^\/(?:approve|deny)(?:\s|$)/i;
const LOCAL_ONLY_GOAL_SLASH = /^\/(?:grant|revoke)(?:\s|$)/i;

const LOCAL_ONLY_APPROVAL_NL =
  /(?:帮我|请|立即|直接|马上)?(?:批准|通过|拒绝|驳回)(?:一下)?(?:\s*(?:任务|审批|待审批|请求))?(?:\s*#?\d+|\s*全部|\s*所有)?$/i;
const LOCAL_ONLY_APPROVAL_QUERY = /(?:什么|哪|有没有|吗|查看|看看|查一下|列出|列表)/;

/** 停用的应用也算，免得换个说法就绕过。 */
const localOnlyGrant = () =>
  new RegExp(
    String.raw`(?:帮我|请)?(?:授予|授权|赋予|撤回|撤销|收回|取消)(?:一下)?.*(?:权限|授权|长期目标|目标\s*G?\d*|G\d+|${installed()
      .map(({ id }) => id)
      .join("|")})`,
    "i",
  );

function checkLocalOnlyGuard(text: string, manager: boolean, grant: RegExp): { actionId: string; message: string } | undefined {
  if (!manager) return undefined;
  const path = localOnly(text);
  if (path) {
    return {
      actionId: path === "alwayson inbox" ? "core.local_only_approval" : path === "bot goal" ? "core.local_only_goal" : "core.local_only",
      message: `🔒 请在本机使用 /aoa:${text.slice(1, 200)}`,
    };
  }
  if (LOCAL_ONLY_APPROVAL_SLASH.test(text)) {
    return {
      actionId: "core.local_only_approval",
      message: "🔒 审批操作仅限本机终端执行，无法在 Telegram 远程批准或拒绝。\n请回本机用 /aoa:alwayson inbox 核对参数，再用 approve 335 或 deny 335 处理。",
    };
  }
  if (LOCAL_ONLY_GOAL_SLASH.test(text)) {
    return {
      actionId: "core.local_only_goal",
      message: "🔒 长期目标变更与授权/撤权仅限本机终端执行。\n请回本机使用 /aoa:bot goal 查看并操作。",
    };
  }
  if (!text.startsWith("/")) {
    if (!LOCAL_ONLY_APPROVAL_QUERY.test(text) && LOCAL_ONLY_APPROVAL_NL.test(text.trim())) {
      return {
        actionId: "core.local_only_approval",
        message: "🔒 审批操作仅限本机终端执行，无法在 Telegram 远程批准或拒绝。\n请回本机用 /aoa:alwayson inbox 核对参数，再用 approve 335 或 deny 335 处理。",
      };
    }
    if (!LOCAL_ONLY_APPROVAL_QUERY.test(text) && grant.test(text.trim())) {
      return {
        actionId: "core.local_only_goal",
        message: "🔒 长期授权、撤权与目标修改仅限本机终端执行。\n请回本机使用 /aoa:bot goal 查看并操作。",
      };
    }
  }
  return undefined;
}

function canonicalSlashFor(action: TelegramActionSpec, args: string): string {
  const cleanArgs = args.trim();
  if (action.toSlash) return action.toSlash(cleanArgs);
  return cleanArgs ? `${action.slash} ${cleanArgs}` : action.slash;
}

function matchSlash(
  text: string,
  actions: readonly TelegramActionSpec[],
): { action: TelegramActionSpec; args: string } | undefined {
  if (!text.startsWith("/")) return undefined;
  // Reject @botname syntax and multi-line/control tricks (security invariant).
  const firstToken = text.split(/\s+/, 1)[0];
  if (firstToken.includes("@")) return undefined;

  // Prefer longest slash/alias match first (e.g. "/tea brew" before "/tea").
  const candidates: Array<{ trigger: string; action: TelegramActionSpec }> = [];
  for (const action of actions) {
    candidates.push({ trigger: action.slash, action });
    for (const alias of action.aliases ?? []) candidates.push({ trigger: alias, action });
  }
  candidates.sort((a, b) => b.trigger.length - a.trigger.length);

  for (const { trigger, action } of candidates) {
    if (text === trigger) return { action, args: "" };
    if (text.startsWith(trigger + " ")) return { action, args: text.slice(trigger.length + 1).trim() };
  }
  return undefined;
}

function formatConfirmCard(label: string, canonicalSlash: string, token: string): TelegramMessagePayload {
  return {
    text: `⚠️ 请确认执行以下操作：\n• ${label}\n• 命令：${canonicalSlash}\n\n点击按钮或回复「确认」执行，「取消」放弃（5 分钟内有效）。`,
    reply_markup: {
      inline_keyboard: [
        [
          { text: "✅ 确认执行", callback_data: `cb:confirm:${token}` },
          { text: "❌ 取消", callback_data: `cb:cancel:${token}` },
        ],
      ],
    },
  };
}

function formatClarifyCard(
  candidates: readonly PendingClarifyCandidate[],
  token: string,
  allowChat: boolean,
): TelegramMessagePayload {
  const lines = ["🤔 请选择你想执行的操作（点击按钮或回复序号）："];
  const buttons: TelegramInlineButton[][] = [];
  candidates.forEach((item, index) => {
    lines.push(`${index + 1}. ${item.label}（${item.canonicalSlash}）`);
    buttons.push([{ text: `${index + 1}. ${item.label}`, callback_data: `cb:pick:${token}:${index}` }]);
  });
  const footer: TelegramInlineButton[] = [{ text: "❌ 取消", callback_data: `cb:cancel:${token}` }];
  if (allowChat) footer.unshift({ text: `💬 直接和${agentName}聊`, callback_data: `cb:chat:${token}` });
  buttons.push(footer);
  return {
    text: lines.join("\n"),
    reply_markup: { inline_keyboard: buttons },
  };
}

const AMBIGUOUS_PROGRESS_QUERY = /^(?:(?:看看|查一下|查看)?(?:我的?)?(?:进度|统计|情况))[?？!！。]*$/;

type PendingIntent = {
  event_key: string;
  bot: string;
  chat: string;
  binding: string;
  managed: number;
  text: string;
  state: string;
};

export function createTelegramRouter(options: RouterOptions) {
  const { db, registry, appReceivers, coreExecute, chat, classifier } = options;
  const now = options.now ?? (() => Date.now());
  const grant = localOnlyGrant();
  installTelegramActionTables(db);

  function executeCanonical(
    action: TelegramActionSpec,
    args: string,
    input: { chat: string; binding: string; key: string; manager: boolean },
    source: IntentSource,
  ): AcceptReply | undefined {
    if (action.risk === "local_only") return undefined;
    if (action.scope === "manager" && !input.manager) return undefined;
    const bot = parseBotFromBinding(input.binding);
    const canonicalSlash = canonicalSlashFor(action, args);

    const activeSessionId = (() => {
      if (!input.manager) return undefined;
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='sm_routes'").get()) {
        return undefined;
      }
      const row = db
        .prepare("SELECT session_id FROM sm_routes WHERE route_key=?")
        .get("remote:" + input.binding);
      return row ? Number(row.session_id) : undefined;
    })();
    let reply: AcceptReply | undefined;
    withOriginSession(activeSessionId, () => {
      if (action.app === "core") {
        reply = coreExecute(action.id, args.trim(), input, source);
      } else {
        const target = appReceivers.get(action.app);
        if (!target) return;
        const accepted = target.accept({
          chat: input.chat,
          binding: input.binding,
          key: input.key,
          manager: input.manager,
          text: canonicalSlash,
        });
        if (!accepted) return;
        const showPrefix = (source === "nl-rule" || source === "nl-llm") && accepted.kind === "reply";
        const { ask, ...rest } = accepted;
        if (ask && input.manager) setAsk(db, { bot, chat: input.chat, ask, now: now() });
        if (ask === null) clearAsk(db, { bot, chat: input.chat });
        reply = {
          ...rest,
          app: accepted.app ?? target.app,
          body: showPrefix ? `🧭 ${canonicalSlash}\n${accepted.body}` : accepted.body,
        };
      }
    });

    if (reply) {
      if (
        source === "slash" &&
        input.manager &&
        action.app !== "core" &&
        !args.trim() &&
        !action.slash.slice(1).includes(" ") &&
        reply.kind === "reply"
      ) {
        const kb = fallbackAppButtons(registry.all().filter((a) => a.app === action.app));
        if (kb.length > 0) {
          reply = {
            ...reply,
            app: "core",
            kind: "rich",
            body: encodeRichMessage({
              text: reply.body,
              reply_markup: { inline_keyboard: kb },
            }),
          };
        }
      }
      recordAudit(db, {
        eventKey: input.key,
        bot,
        chat: input.chat,
        source,
        actionId: action.id,
        canonicalText: action.id === "core.image" ? "/image" : canonicalSlash,
        now: now(),
      });
    }
    return reply;
  }

  function submitChat(input: { chat: string; binding: string; key: string; manager: boolean }, text: string, image?: Picture): AcceptReply | undefined {
    if (!chat || !input.manager) return undefined;
    const bot = parseBotFromBinding(input.binding);
    try {
      const event = image ? chat.submitImage!(input.binding, input.key, text, image) : chat.submit(input.binding, input.key, text);
      recordAudit(db, {
        eventKey: input.key,
        bot,
        chat: input.chat,
        source: "chat",
        actionId: "core.chat",
        canonicalText: image ? "[图片]" : text,
        now: now(),
      });
      const paused = chat.pausedNotice?.(input.binding, event);
      if (paused) {
        return { app: "core", managed: true, kind: "reply", job: event, body: paused };
      }
      return { app: "core", managed: true, kind: "ack", job: event, body: "", react: "👀", typing: true };
    } catch {
      return { app: "core", managed: true, kind: "reply", job: null, body: "无法接收对话，请在本机检查远程私聊。" };
    }
  }

  function matchTierA(
    text: string,
    manager: boolean,
  ):
    | { kind: "match"; action: TelegramActionSpec; args: string; confidence: number; confirm: boolean }
    | { kind: "clarify"; candidates: PendingClarifyCandidate[] }
    | undefined {
    if (!text || text.startsWith("/") || CASUAL_GREETING.test(text)) return undefined;
    const executable = registry.executable(manager);

    // Explicit disambiguation for generic "看看进度/统计" when multiple progress-like actions are active.
    if (manager && AMBIGUOUS_PROGRESS_QUERY.test(text)) {
      const inbox = registry.get("core.inbox");
      const available = [...executable.filter((action) => action.progress), ...(inbox ? [inbox] : [])];
      if (available.length >= 2) {
        return {
          kind: "clarify",
          candidates: available.map((a) => ({
            actionId: a.id,
            args: "",
            canonicalSlash: canonicalSlashFor(a, ""),
            label: a.description,
          })),
        };
      }
      if (available.length === 1) {
        return { kind: "match", action: available[0], args: "", confidence: 0.9, confirm: false };
      }
    }

    const hits: Array<{ action: TelegramActionSpec; args: string; confidence: number; confirm: boolean }> = [];
    for (const action of executable) {
      if (!action.nlRules?.length) continue;
      for (const rule of action.nlRules) {
        const matched = rule.match(text);
        if (!matched) continue;
        hits.push({
          action,
          args: matched.args.trim(),
          confidence: matched.confidence,
          confirm: Boolean(matched.confirm || action.confirmOnNL),
        });
        break;
      }
    }
    if (!hits.length) return undefined;
    hits.sort((a, b) => b.confidence - a.confidence);

    if (
      hits.length >= 2 &&
      hits[0].confidence < 0.9 &&
      Math.abs(hits[0].confidence - hits[1].confidence) <= 0.1
    ) {
      return {
        kind: "clarify",
        candidates: hits.slice(0, 3).map((h) => ({
          actionId: h.action.id,
          args: h.args,
          canonicalSlash: canonicalSlashFor(h.action, h.args),
          label: h.action.description,
        })),
      };
    }

    return { kind: "match", ...hits[0] };
  }

  /** 确认卡可能已经到了手机上。还在排队，或没发成也没重发过的，用户没见过，他说的「好」不是在答应它。 */
  function shown(token: string, bot: string, chatId: string) {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='telegram_events'").get()) return true;
    return !db
      .prepare("SELECT 1 FROM telegram_events WHERE bot=? AND chat=? AND (state='pending' OR (state='failed' AND resent_at IS NULL)) AND instr(body,?)")
      .get(bot, chatId, token);
  }

  function handlePendingTextReply(input: Incoming): AcceptReply | undefined {
    const bot = parseBotFromBinding(input.binding);
    const pending = peekLatestConfirmation(db, { bot, chat: input.chat, now: now() });
    if (!pending || !shown(pending.token, bot, input.chat)) return undefined;

    if (CONFIRM_NO.test(input.text)) {
      consumeConfirmation(db, { token: pending.token, bot, chat: input.chat, now: now() });
      return { app: "core", managed: input.manager, kind: "reply", job: null, body: "已取消操作。" };
    }

    if (pending.kind === "confirm" && CONFIRM_YES.test(input.text)) {
      const consumed = consumeConfirmation(db, { token: pending.token, bot, chat: input.chat, now: now() });
      if (!consumed || consumed.kind !== "confirm") return undefined;
      const action = registry.get(consumed.payload.actionId);
      if (!action) {
        return { app: "core", managed: input.manager, kind: "reply", job: null, body: "对应功能已停用，操作已取消。" };
      }
      return (
        executeCanonical(action, consumed.payload.args, input, "confirm") ?? {
          app: "core",
          managed: input.manager,
          kind: "reply",
          job: null,
          body: "参数无效或无权执行该操作。",
        }
      );
    }

    if (pending.kind === "clarify" && /^[1-5]$/.test(input.text)) {
      const idx = Number(input.text) - 1;
      const choice = pending.payload.candidates[idx];
      if (!choice) return undefined;
      consumeConfirmation(db, { token: pending.token, bot, chat: input.chat, now: now() });
      const action = registry.get(choice.actionId);
      if (!action) {
        return { app: "core", managed: input.manager, kind: "reply", job: null, body: "对应功能已停用，操作已取消。" };
      }
      return (
        executeCanonical(action, choice.args, input, "confirm") ?? {
          app: "core",
          managed: input.manager,
          kind: "reply",
          job: null,
          body: "参数无效或无权执行该操作。",
        }
      );
    }

    return undefined;
  }

  const say = (body: string): AcceptReply => ({ app: "core", managed: true, kind: "reply", job: null, body });

  /** 命令后面只写任务号，就由宿主打开结果，`335` 和 `open 335` 一样。 */
  function openedTask(text: string) {
    for (const { tasks, slash } of registry.all()) {
      const id = tasks && text.startsWith(slash + " ") && taskNumber(text.slice(slash.length + 1).trim());
      if (id) return id;
    }
  }

  function acceptSlash(input: Incoming, text: string): AcceptReply | undefined {
    const { manager } = input;
    if (manager && chat?.newTopic && (text === "/bot new" || text.startsWith("/bot new "))) {
      const title = text.slice("/bot new".length).trim() || undefined;
      try {
        const sessionId = chat.newTopic(input.binding, title);
        recordAudit(db, {
          eventKey: input.key,
          bot: parseBotFromBinding(input.binding),
          chat: input.chat,
          source: "slash",
          actionId: "core.bot_new",
          canonicalText: text,
          now: now(),
        });
        const label = title ? `「${title}」` : "";
        return say(`已开启新话题 #${sessionId}${label}，后续消息将发往这个会话。`);
      } catch {
        return say("无法创建新话题，请在本机检查远程私聊。");
      }
    }
    const thread = manager && chat && /^\/bot\s+thread(?:\s+#?([1-9]\d{0,14}))?$/.exec(text);
    if (thread) {
      const body = remoteThread(chat, input.binding, Number(thread[1] ?? 0));
      recordAudit(db, {
        eventKey: input.key,
        bot: parseBotFromBinding(input.binding),
        chat: input.chat,
        source: "slash",
        actionId: "core.thread",
        canonicalText: text,
        now: now(),
      });
      return say(body);
    }
    if (manager && chat?.resend && /^\/bot\s+resend$/.test(text)) {
      recordAudit(db, {
        eventKey: input.key,
        bot: parseBotFromBinding(input.binding),
        chat: input.chat,
        source: "slash",
        actionId: "core.resend",
        canonicalText: text,
        now: now(),
      });
      return say(chat.resend(input.binding, input.chat, 5, input.key));
    }
    const hit = matchSlash(text, registry.executable(manager));
    const task = manager && openedTask(text);
    if (task) {
      recordAudit(db, {
        eventKey: input.key,
        bot: parseBotFromBinding(input.binding),
        chat: input.chat,
        source: "slash",
        actionId: "core.inbox",
        canonicalText: text,
        now: now(),
      });
      return options.openTask(task);
    }
    const reply = hit && executeCanonical(hit.action, hit.args, input, "slash");
    if (reply) return reply;
    // 其他账号不回应，以免试探出有哪些功能。
    if (!manager) return undefined;
    const shown = text.split("\n")[0].slice(0, 80);
    if (!hit) return say(`不认识「${shown}」。发 /help 查看命令。`);
    const help = appReceivers.get(hit.action.app)?.help;
    return say(`无法执行「${shown}」，参数不对，或只能在本机终端做。${help ? "\n" + help : ""}`);
  }

  function accept(message: Incoming): AcceptReply | undefined {
    if (looksLikeCode(message.text)) return { ...say("请仅回复平台专用验证提示。"), managed: message.manager };
    // 带 /aoa: 的终端写法直接粘贴过来也能用。Telegram 打开私聊时固定发 /start，后面可能带附加参数。
    const input = {
      ...message,
      text: message.text.replace(/^\/aoa:(?=\S)/i, "/").replace(/^\/start(?:\s.*)?$/is, "/help"),
    };
    const { text, manager } = input;
    if (!text) return undefined;
    const bot = parseBotFromBinding(input.binding);

    // Stage 1: Pending confirmation / disambiguation text replies ("确认" / "取消" / "1")
    const pendingReply = handlePendingTextReply(input);
    if (pendingReply) return pendingReply;

    const digits = text.replace(/\s/g, "");
    const ask = manager && /^\d{4,}$/.test(digits) ? takeAsk(db, { bot, chat: input.chat, now: now() }) : undefined;
    const asking = ask && registry.get(ask.action);
    if (asking) return executeCanonical(asking, `${ask.args} ${digits}`.trim(), input, "confirm") ?? say("这个应用没有启用，数字没有用上。");

    // Stage 2: Local-only security guard (both Slash & NL)
    const blocked = checkLocalOnlyGuard(text, manager, grant);
    if (blocked) {
      recordAudit(db, {
        eventKey: input.key,
        bot,
        chat: input.chat,
        source: "blocked",
        actionId: blocked.actionId,
        canonicalText: text,
        now: now(),
      });
      return { app: "core", managed: true, kind: "reply", job: null, body: blocked.message };
    }

    // Stage 3: Explicit slash commands (NEVER fall through to NL or remote chat!)
    if (text.startsWith("/")) {
      return acceptSlash(input, text);
    }

    // Stage 4: Tier-A deterministic NL-to-command parser (0ms, 0 tokens, sync)
    const tierA = matchTierA(text, manager);
    if (tierA?.kind === "clarify") {
      const allowChat = Boolean(chat && manager);
      const token = createConfirmation(db, {
        bot,
        chat: input.chat,
        kind: "clarify",
        payload: { originalText: text, candidates: tierA.candidates, allowChat },
        now: now(),
      });
      return {
        app: "core",
        managed: manager,
        kind: "rich",
        job: null,
        body: encodeRichMessage(formatClarifyCard(tierA.candidates, token, allowChat)),
      };
    }

    if (tierA?.kind === "match") {
      const canonicalSlash = canonicalSlashFor(tierA.action, tierA.args);
      const needConfirm =
        tierA.confirm || (options.confirmMode === "always" && tierA.action.risk !== "read");
      if (needConfirm) {
        const token = createConfirmation(db, {
          bot,
          chat: input.chat,
          kind: "confirm",
          payload: {
            actionId: tierA.action.id,
            args: tierA.args,
            canonicalSlash,
            label: tierA.action.description,
            source: "nl-rule",
          },
          now: now(),
        });
        return {
          app: "core",
          managed: tierA.action.scope === "manager" || manager,
          kind: "rich",
          job: null,
          body: encodeRichMessage(formatConfirmCard(tierA.action.description, canonicalSlash, token)),
        };
      }
      const executed = executeCanonical(tierA.action, tierA.args, input, "nl-rule");
      if (executed) return executed;
      // If canonical validation failed (e.g. invalid args), do not silently lose manager's intent.
      if (manager) {
        return {
          app: "core",
          managed: true,
          kind: "reply",
          job: null,
          body: `未能执行「${canonicalSlash}」，请检查参数或发送 /help 查看用法。`,
        };
      }
      return undefined;
    }

    // Stage 5: Tier-B async LLM IntentClassifier (non-blocking, outside SQLite offset tx).
    // 只用于能聊天的管理私聊。其他人的消息和关闭远程对话后的消息，都不耗主模型额度。
    if (classifier && chat && manager && !CASUAL_GREETING.test(text) && registry.executable(manager).length > 0) {
      db.prepare(
        `INSERT OR IGNORE INTO telegram_pending_intents(event_key,bot,chat,binding,managed,text,state,created)
         VALUES (?,?,?,?,?,?,'pending',?)`,
      ).run(input.key, bot, input.chat, input.binding, Number(manager), text, now());
      return { app: "core", managed: manager, kind: "deferred", job: null, body: "", react: "👀", typing: true };
    }

    // Stage 6: Safe fallback to isolated Qingniao remote chat (manager only, tools: [])
    if (manager) flushToChat(input.binding);
    return submitChat(input, text);
  }

  function acceptCallback(input: IncomingCallback): AcceptReply | undefined {
    const bot = parseBotFromBinding(input.binding);
    const data = input.data;

    const edit = input.messageId !== undefined ? { editMessageId: input.messageId } : {};
    const withBack = (reply: AcceptReply, backData = "nav:c:alwayson:inbox", toast?: string): AcceptReply => {
      if (reply.kind === "reply") {
        return {
          ...reply,
          ...edit,
          ...(toast ? { toast } : {}),
          app: "core",
          kind: "rich",
          body: encodeRichMessage({
            text: reply.body,
            reply_markup: { inline_keyboard: [[{ text: "← 返回", callback_data: backData }]] },
          }),
        };
      }
      return { ...reply, ...edit, ...(toast ? { toast } : {}) };
    };

    if (data === "nav:help") {
      if (!input.manager) return undefined;
      const helpReply = coreExecute("core.help", "", input, "callback");
      return helpReply ? { ...helpReply, ...edit } : undefined;
    }

    if (data.startsWith("nav:h:")) {
      if (!input.manager) return undefined;
      const actionId = data.slice("nav:h:".length);
      const action = registry.get(actionId);
      if (!action || action.risk !== "read") return undefined;
      const reply = executeCanonical(action, "", input, "callback");
      if (!reply) return undefined;
      if (reply.kind === "rich") {
        try {
          const parsed = JSON.parse(reply.body) as TelegramMessagePayload;
          const kb = parsed.reply_markup?.inline_keyboard ?? [];
          const hasHelpBack = kb.flat().some((b) => b.callback_data === "nav:help");
          return {
            ...reply,
            ...edit,
            app: "core",
            body: encodeRichMessage({
              ...parsed,
              reply_markup: {
                inline_keyboard: hasHelpBack
                  ? kb
                  : [...kb, [{ text: "← 返回", callback_data: "nav:help" }]],
              },
            }),
            toast: action.description,
          };
        } catch {
          return withBack(reply, "nav:help", action.description);
        }
      }
      return withBack(reply, "nav:help", action.description);
    }

    if (data.startsWith("nav:")) {
      return options.nav?.handleCallback(input);
    }

    // 应用自己的按钮，等于管理私聊发出同一条命令。
    if (data.startsWith("app:")) {
      if (!input.manager) return undefined;
      const [, id = "", args = ""] = /^app:([^:]+):(.*)$/s.exec(data) ?? [];
      const action = registry.get(id);
      const reply = action && action.app !== "core" ? executeCanonical(action, args, input, "callback") : undefined;
      return reply
        ? { ...reply, toast: "收到" }
        : { app: "core", managed: true, kind: "reply", job: null, body: "这个应用没有启用，按钮不能用了。", toast: "不能用了" };
    }

    if (data.startsWith("cb:run:")) {
      const actionId = data.slice("cb:run:".length);
      const action = registry.get(actionId);
      if (!action || action.risk !== "read") return undefined;
      if (action.scope === "manager" && !input.manager) return undefined;
      const reply = executeCanonical(action, "", input, "callback");
      if (!reply) return undefined;
      if (action.app !== "core" && reply.kind === "reply" && input.manager) {
        const appActions = registry.all().filter((a) => a.app === action.app);
        const home = appActions.find(
          (a) => a.slash === "/" + action.app && a.risk === "read" && a.scope === "manager",
        );
        if (home && action.id === home.id) {
          const kb = fallbackAppButtons(appActions);
          if (kb.length > 0) {
            return {
              ...reply,
              ...edit,
              app: "core",
              kind: "rich",
              body: encodeRichMessage({
                text: reply.body,
                reply_markup: { inline_keyboard: kb },
              }),
              toast: action.description,
            };
          }
        } else if (home) {
          const backData = `cb:run:${home.id}`;
          if (Buffer.byteLength(backData, "utf8") <= 64) {
            return withBack(reply, backData, action.description);
          }
        }
      }
      return { ...reply, ...edit, toast: action.description };
    }

    if (data.startsWith("cb:cancel:")) {
      const token = data.slice("cb:cancel:".length);
      const consumed = consumeConfirmation(db, { token, bot, chat: input.chat, now: now() });
      const backData =
        consumed?.kind === "confirm" && consumed.payload.actionId === "core.inbox"
          ? "nav:c:alwayson:inbox"
          : "nav:g:alwayson";
      return withBack(
        {
          app: "core",
          managed: input.manager,
          kind: "reply",
          job: null,
          body: consumed ? "已取消操作。" : "该确认已过期或已处理。",
        },
        backData,
        consumed ? "已取消" : "已过期",
      );
    }

    if (data.startsWith("cb:confirm:")) {
      const token = data.slice("cb:confirm:".length);
      const consumed = consumeConfirmation(db, { token, bot, chat: input.chat, now: now() });
      if (!consumed || consumed.kind !== "confirm") {
        return withBack(
          {
            app: "core",
            managed: input.manager,
            kind: "reply",
            job: null,
            body: "该确认已过期或已执行，请重新发起。",
          },
          "nav:c:alwayson:inbox",
          "确认已过期",
        );
      }
      const backData =
        consumed.payload.actionId === "core.inbox" ? "nav:c:alwayson:inbox" : "nav:g:alwayson";
      const action = registry.get(consumed.payload.actionId);
      if (!action) {
        return withBack(
          {
            app: "core",
            managed: input.manager,
            kind: "reply",
            job: null,
            body: "对应功能已停用，操作已取消。",
          },
          backData,
          "功能已停用",
        );
      }
      const reply = executeCanonical(action, consumed.payload.args, input, "confirm");
      return reply
        ? withBack(reply, backData, "已执行")
        : withBack(
            {
              app: "core",
              managed: input.manager,
              kind: "reply",
              job: null,
              body: "参数无效或无权执行该操作。",
            },
            backData,
            "无法执行",
          );
    }

    if (data.startsWith("cb:pick:")) {
      const rest = data.slice("cb:pick:".length);
      const sep = rest.lastIndexOf(":");
      if (sep <= 0) return undefined;
      const token = rest.slice(0, sep);
      const idx = Number(rest.slice(sep + 1));
      if (!Number.isInteger(idx) || idx < 0) return undefined;
      const consumed = consumeConfirmation(db, { token, bot, chat: input.chat, now: now() });
      if (!consumed || consumed.kind !== "clarify") {
        return {
          app: "core",
          managed: input.manager,
          kind: "reply",
          job: null,
          body: "该选项已过期或已处理，请重新输入。",
          toast: "已过期",
        };
      }
      const choice = consumed.payload.candidates[idx];
      if (!choice) return undefined;
      const action = registry.get(choice.actionId);
      if (!action) {
        return {
          app: "core",
          managed: input.manager,
          kind: "reply",
          job: null,
          body: "对应功能已停用，操作已取消。",
          toast: "功能已停用",
        };
      }
      const reply = executeCanonical(action, choice.args, input, "confirm");
      return reply ? { ...reply, toast: choice.label } : undefined;
    }

    if (data.startsWith("cb:chat:")) {
      const token = data.slice("cb:chat:".length);
      const consumed = consumeConfirmation(db, { token, bot, chat: input.chat, now: now() });
      if (!consumed || consumed.kind !== "clarify" || !consumed.payload.allowChat || !input.manager) {
        return {
          app: "core",
          managed: input.manager,
          kind: "reply",
          job: null,
          body: "该选项已过期或远程对话未开启。",
          toast: "不可用",
        };
      }
      const reply = submitChat(input, consumed.payload.originalText);
      return reply ? { ...reply, toast: `已转交${agentName}对话` } : undefined;
    }

    return undefined;
  }

  /** 正在等模型判断的那条消息。 */
  let judging: { binding: string; controller: AbortController } | undefined;

  /**
   * 换话题，或后面的话要直接进聊天时，先把前面没判断完的交给原来的话题，免得进错话题或颠倒顺序。
   * 回执由 processAsync 补上，相同的键不会重复提交。
   * 有交不进去的就返回 false，留给 processAsync 再试并告诉用户，这时不能换话题。
   */
  function flushToChat(binding: string): boolean {
    if (!classifier || !chat) return true;
    const rows = db
      .prepare(
        "SELECT event_key, text FROM telegram_pending_intents WHERE binding=? AND state IN ('pending','processing') ORDER BY rowid",
      )
      .all(binding);
    for (const row of rows) {
      try {
        chat.submit(binding, `${row.event_key}:nl`, String(row.text));
      } catch {
        return false;
      }
      db.prepare("UPDATE telegram_pending_intents SET state='chat' WHERE event_key=?").run(row.event_key);
    }
    if (judging?.binding === binding) judging.controller.abort();
    return true;
  }

  async function judge(row: PendingIntent, signal: AbortSignal): Promise<IntentClassification> {
    const manager = Boolean(row.managed);
    const controller = new AbortController();
    judging = { binding: row.binding, controller };
    try {
      return await classifier!({
        text: row.text,
        manager,
        actions: registry.buildClassifierCatalog(manager),
        signal: AbortSignal.any([signal, controller.signal, AbortSignal.timeout(15000)]),
      });
    } catch {
      return { kind: "chat" };
    } finally {
      judging = undefined;
    }
  }

  async function processAsync(signal: AbortSignal, sink: AsyncSink) {
    if (!classifier) return;
    // 同时只跑一轮，所以还停在 processing 的，是上次退出或出错时没做完的。
    db.prepare("UPDATE telegram_pending_intents SET state='pending' WHERE bot=? AND state='processing'").run(sink.bot);
    const next = db.prepare(
      `SELECT event_key, bot, chat, binding, managed, text, state FROM telegram_pending_intents
       WHERE bot=? AND state IN ('pending','chat') ORDER BY rowid`,
    );
    const stateOf = db.prepare("SELECT state FROM telegram_pending_intents WHERE event_key=?");
    let failure: unknown;
    while (!signal.aborted) {
      const rows = next.all(sink.bot) as PendingIntent[];
      if (!rows.length) break;
      const [first] = rows;
      // 连着说的几句是在聊天，不逐句判断，一起交过去才会合成一次回答。
      const together = rows.filter((row) => row.chat === first.chat && row.state === first.state);
      if (first.state === "chat" || !chat || together.length > 1) {
        for (const row of together) failure = settleOrGiveUp(row, { kind: "chat" }, sink) ?? failure;
        continue;
      }
      db.prepare("UPDATE telegram_pending_intents SET state='processing' WHERE event_key=?").run(first.event_key);
      const decision = await judge(first, signal);
      // 退出时留着 processing，下次启动重新判断。
      if (signal.aborted) return;
      const flushed = stateOf.get(first.event_key)?.state === "chat";
      failure = settleOrGiveUp(first, flushed ? { kind: "chat" } : decision, sink) ?? failure;
    }
    if (failure) throw failure;
  }

  /** 处理不了的消息只放弃它自己，返回原因，不挡住后面的。 */
  function settleOrGiveUp(row: PendingIntent, decision: IntentClassification, sink: AsyncSink): unknown {
    // 命令没做成会整个回滚，再交给聊天，不让这条消息没有回音。
    for (const attempt of [decision, { kind: "chat" } as const]) {
      try {
        settleIntent(row, attempt, sink);
        return undefined;
      } catch (error) {
        // 数据库暂时写不了，留到下一轮。
        if (isTransientDbError(error)) throw error;
        if (attempt !== decision || decision.kind === "chat") {
          db.prepare("UPDATE telegram_pending_intents SET state='failed', text='' WHERE event_key=?").run(row.event_key);
          return error;
        }
      }
    }
  }

  /** 按判断结果回复一条消息，并标记为处理完。 */
  function settleIntent(row: PendingIntent, decision: IntentClassification, sink: AsyncSink) {
    const manager = Boolean(row.managed);
    const validIds = new Set(registry.buildClassifierCatalog(manager).map((a) => a.id));
    const syntheticInput = {
      chat: row.chat,
      binding: row.binding,
      key: `${row.event_key}:nl`,
      manager,
    };

    transaction(db, () => {
      let reply: AcceptReply | undefined;

      if (decision.kind === "action" && validIds.has(decision.actionId)) {
        const named = registry.get(decision.actionId)!;
        const canonicalSlash = canonicalSlashFor(named, (decision.args ?? "").trim());
        // 参数可能把它变成另一条命令，例如统计后面跟上出题。按实际会执行的那条来看。
        const { action, args } = matchSlash(canonicalSlash, registry.executable(manager)) ?? {
          action: named,
          args: (decision.args ?? "").trim(),
        };
        const confidence = Number.isFinite(decision.confidence) ? decision.confidence : 0;

        // 应用收到参数后做什么，宿主无从得知，所以带参数的都先确认。
        if (action.typed) {
          // 借别的命令绕过来的，也交给聊天。
        } else if (confidence >= 0.85 && action.risk === "read" && !args && options.confirmMode !== "always") {
          reply = executeCanonical(action, args, syntheticInput, "nl-llm");
        } else if (confidence >= 0.55) {
          const token = createConfirmation(db, {
            bot: row.bot,
            chat: row.chat,
            kind: "confirm",
            payload: {
              actionId: action.id,
              args,
              canonicalSlash,
              label: action.description,
              source: "nl-llm",
            },
            now: now(),
          });
          reply = {
            app: "core",
            managed: action.scope === "manager" || manager,
            kind: "rich",
            job: null,
            body: encodeRichMessage(formatConfirmCard(action.description, canonicalSlash, token)),
          };
        }
      } else if (decision.kind === "clarify") {
        const candidates: PendingClarifyCandidate[] = [];
        for (const c of decision.candidates.slice(0, 4)) {
          if (!validIds.has(c.actionId)) continue;
          const action = registry.get(c.actionId)!;
          const args = (c.args ?? "").trim();
          if (matchSlash(canonicalSlashFor(action, args), registry.executable(manager))?.action.typed) continue;
          candidates.push({
            actionId: action.id,
            args,
            canonicalSlash: canonicalSlashFor(action, args),
            label: c.label?.trim() || action.description,
          });
        }
        if (candidates.length >= 2) {
          const allowChat = Boolean(chat && manager);
          const token = createConfirmation(db, {
            bot: row.bot,
            chat: row.chat,
            kind: "clarify",
            payload: { originalText: row.text, candidates, allowChat },
            now: now(),
          });
          reply = {
            app: "core",
            managed: manager,
            kind: "rich",
            job: null,
            body: encodeRichMessage(formatClarifyCard(candidates, token, allowChat)),
          };
        } else if (candidates.length === 1) {
          const only = candidates[0];
          const token = createConfirmation(db, {
            bot: row.bot,
            chat: row.chat,
            kind: "confirm",
            payload: {
              actionId: only.actionId,
              args: only.args,
              canonicalSlash: only.canonicalSlash,
              label: only.label,
              source: "nl-llm",
            },
            now: now(),
          });
          reply = {
            app: "core",
            managed: manager,
            kind: "rich",
            job: null,
            body: encodeRichMessage(formatConfirmCard(only.label, only.canonicalSlash, token)),
          };
        }
      }
      // 普通聊天、命令没执行成、模型说不用理会，都交给聊天。
      reply ??= submitChat(syntheticInput, row.text) ?? say("远程对话已关闭，刚才那条消息没有处理。");

      if (reply.kind !== "deferred") {
        sink.enqueue({
          key: syntheticInput.key,
          app: reply.app ?? "core",
          chat: row.chat,
          managed: reply.managed,
          job: reply.job,
          kind: reply.kind,
          body: reply.body,
        });
      }
      db.prepare("UPDATE telegram_pending_intents SET state='done', text='' WHERE event_key=?").run(row.event_key);
    });
  }

  return {
    accept,
    acceptCallback,
    acceptImage: chat?.submitImage && ((input: Incoming, image: Picture) => {
      if (!flushToChat(input.binding)) return say("前一条消息还没有处理完，请稍后重发图片。");
      return submitChat(input, input.text, image);
    }),
    flushToChat,
    processAsync,
  };
}
