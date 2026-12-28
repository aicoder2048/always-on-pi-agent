import { downloadPicture, photoForm } from "./images.ts";
import { imageError, maxImages, type Picture } from "../../runtime/images.ts";
import { looksLikeCode, authorizations, type AuthorizationTicket } from "../../runtime/authorization.ts";
import type { DatabaseSync as DB } from "node:sqlite";
import { isTransientDbError, transaction } from "../../runtime/db.ts";
import {
  authenticate,
  authenticateCallback,
  credential,
  type Incoming,
  type IncomingCallback,
  type TelegramConfig,
} from "./config.ts";

export type BotCommand = {
  command: string;
  description: string;
};

export type TelegramInlineButton = {
  text: string;
  url?: string;
  callback_data?: string;
};

export const telegramPhoto = Symbol("telegramPhoto");
/** 原生富消息的内容块。键是 Symbol，不会随 sendMessage 发出；text 和 entities 始终是被拒时的备用版本。 */
export const telegramRich = Symbol("telegramRich");
export type TelegramMessagePayload = {
  [telegramPhoto]?: Picture;
  [telegramRich]?: object[];
  text: string;
  entities?: unknown[];
  reply_markup?: { inline_keyboard: TelegramInlineButton[][] };
};

export type ActionScope = "manager" | "whitelist";
export type ActionRisk = "read" | "write" | "costly" | "local_only";

export type NLMatch = {
  args: string;
  confidence: number;
  confirm?: boolean;
};

export type NLRule = {
  match(text: string): NLMatch | undefined;
};

export type TelegramActionSpec = {
  id: string;
  app: string;
  slash: string;
  aliases?: readonly string[];
  /** 每个应用只有一个菜单入口，名字就是应用标识。其他功能写成它后面的参数，或做成按钮。 */
  menuCommand?: BotCommand;
  /** 命令后面的编号就是任务号，由宿主打开结果，不交给应用。 */
  tasks?: true;
  /** 能回答笼统的「看看进度」。多个应用都能答时，请用户挑一个。 */
  progress?: true;
  scope: ActionScope;
  risk: ActionRisk;
  confirmOnNL?: boolean;
  /** 只认打出来的命令。平常说的话交给主智能体，不拿来猜这条命令。 */
  typed?: boolean;
  description: string;
  examples?: readonly string[];
  nlRules?: readonly NLRule[];
  toSlash?(args: string): string;
};

export type AsyncSink = {
  bot: string;
  enqueue(entry: {
    key: string;
    app: string;
    chat: string;
    managed: boolean;
    job: number | null;
    kind: string;
    body: string;
  }): void;
};

export type AcceptReply = {
  app?: string;
  managed: boolean;
  job: number | null;
  kind: string;
  body: string;
  toast?: string;
  react?: string;
  typing?: boolean;
  authorization?: AuthorizationTicket;
  /** 仅用于普通数字。验证码优先交给平台。 */
  ask?: { action: string; args: string } | null;
  /** 仅用于导航回调原地编辑原消息；推送、提醒和聊天回复不设置。 */
  editMessageId?: number;
};

export type SendErrorKind = "connect" | "timeout" | "bad_response" | "interrupted" | "unknown";

export type ResendResult = {
  resent: number;
  message: string;
};

const PRE_CONNECT_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

function errorCodeOf(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const record = err as { code?: unknown; cause?: unknown };
  if (typeof record.code === "string") return record.code;
  if (record.cause && typeof record.cause === "object") {
    const causeCode = (record.cause as { code?: unknown }).code;
    if (typeof causeCode === "string") return causeCode;
  }
  return undefined;
}

class BadResponseError extends Error {
  constructor() {
    super("bad_response");
    this.name = "BadResponseError";
  }
}

export function classifySendError(err: unknown, abortedByClose = false): SendErrorKind {
  if (abortedByClose) return "interrupted";
  if (err instanceof BadResponseError) return "bad_response";
  const code = errorCodeOf(err);
  if (code && PRE_CONNECT_CODES.has(code)) return "connect";
  if (err && typeof err === "object") {
    const name = (err as { name?: unknown }).name;
    if (name === "TimeoutError" || name === "AbortError") return "timeout";
    if (err instanceof SyntaxError) return "bad_response";
  }
  return "unknown";
}

/** 只给错误类型。原文里可能有消息正文。 */
function errorType(error: unknown) {
  return error instanceof Error ? error.name : typeof error;
}

const TRUNCATE_SUFFIX = "\n…完整内容请到本机查看。";

/** 按 Unicode 码点安全截断，不拆代理对，保留尾部提示。 */
function truncateText(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text;
  const limit = Math.max(0, maxUnits - TRUNCATE_SUFFIX.length);
  let end = 0;
  for (const ch of text) {
    if (end + ch.length > limit) break;
    end += ch.length;
  }
  return text.slice(0, end) + TRUNCATE_SUFFIX;
}

/** 去掉超出正文范围的格式标记。 */
function entitiesWithin(entities: unknown[], length: number) {
  return entities.filter((e) => {
    if (!e || typeof e !== "object") return false;
    const item = e as { offset?: unknown; length?: unknown };
    return (
      typeof item.offset === "number" &&
      typeof item.length === "number" &&
      item.offset >= 0 &&
      item.length > 0 &&
      item.offset + item.length <= length
    );
  });
}

/** 发送前截断到 Telegram 的长度上限。 */
function fitPayload(payload: TelegramMessagePayload): TelegramMessagePayload {
  if (payload.text.length <= 4000) return payload;
  const text = truncateText(payload.text, 4000);
  const { entities, ...rest } = payload;
  const kept = entities && entitiesWithin(entities, text.length);
  return { ...rest, text, ...(kept?.length ? { entities: kept } : {}) };
}

/** 存库前截断：rich JSON 只缩短 text 字段，绝不直接截断 JSON 字符串，保留全部按钮。 */
function normalizeStoredBody(kind: string, body: string): string {
  if (kind === "rich" || body.startsWith("{")) {
    try {
      const parsed = JSON.parse(body) as TelegramMessagePayload;
      if (parsed && typeof parsed === "object" && typeof parsed.text === "string") {
        if (parsed.text.length > 4000) {
          const text = truncateText(parsed.text, 4000);
          const entities = Array.isArray(parsed.entities)
            ? entitiesWithin(parsed.entities, text.length)
            : undefined;
          return JSON.stringify({
            ...parsed,
            text,
            ...(entities ? (entities.length ? { entities } : { entities: undefined }) : {}),
          });
        }
        return JSON.stringify(parsed);
      }
    } catch {
      // 不是合法 JSON，按普通文本处理。
    }
  }
  return truncateText(body, 4000);
}

function shiftEntities(entities: unknown[] | undefined, prefixLength: number): unknown[] | undefined {
  if (!entities?.length) return undefined;
  return entities.map((entity) => {
    if (!entity || typeof entity !== "object") return entity;
    const item = entity as Record<string, unknown>;
    if (typeof item.offset === "number") return { ...item, offset: item.offset + prefixLength };
    return entity;
  });
}

export type Receiver = {
  app: string;
  help?: string;
  actions?: readonly TelegramActionSpec[];
  origin?(): string | undefined;
  accept(input: Incoming): AcceptReply | undefined;
  acceptImage?(input: Incoming, image: Picture): AcceptReply | undefined;
  acceptCallback?(input: IncomingCallback): AcceptReply | undefined;
  processAsync?(signal: AbortSignal, sink: AsyncSink): Promise<void>;
  finished(job: number): boolean;
  scheduled(binding: string): number[];
  message(input: {
    job: number | null;
    kind: string;
    body: string;
    manager: boolean;
    site?: string;
    binding?: string;
    resend?: true;
  }): TelegramMessagePayload | false | undefined;
};

export type OpenTelegramOptions = {
  syncMenu?: boolean;
  menuCommands?: readonly BotCommand[];
  /** 这些应用的输出主动推给管理私聊，每条一次。 */
  pushes?: readonly { app: string; title: string }[];
  /** 终端提示回调（不得包含 URL、token 或消息正文）。 */
  warn?: (message: string) => void;
  /** 推送要换成的样子，例如加按钮。省略或返回 undefined 时照原文发。 */
  dress?: (push: { app: string; output: number; text: string }) => TelegramMessagePayload | undefined;
  /** 重发时刷新或去掉已过期的按钮。 */
  refreshMarkup?: (input: {
    app: string;
    job: number | null;
    kind: string;
    chat: string;
    payload: TelegramMessagePayload;
  }) => TelegramMessagePayload;
};

function ensureTelegramEventColumns(db: DB) {
  const existing = new Set(
    db
      .prepare("SELECT name FROM pragma_table_info('telegram_events')")
      .all()
      .map((row) => String(row.name)),
  );
  const additions: Array<[string, string]> = [
    ["track_unknown", "INTEGER NOT NULL DEFAULT 0"],
    ["error_at", "INTEGER"],
    ["error_kind", "TEXT"],
    ["unknown_notified", "INTEGER"],
    ["resent_at", "INTEGER"],
    ["notice_for", "INTEGER"],
    ["resend_of", "TEXT"],
    ["edit_message_id", "INTEGER"],
  ];
  for (const [name, definition] of additions) {
    if (!existing.has(name)) {
      db.exec(`ALTER TABLE telegram_events ADD COLUMN ${name} ${definition}`);
    }
  }
}

function install(db: DB) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS telegram_offsets(bot TEXT PRIMARY KEY, cursor INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS telegram_events(
      event TEXT PRIMARY KEY, app TEXT NOT NULL, bot TEXT NOT NULL, chat TEXT NOT NULL, managed INTEGER NOT NULL,
      job INTEGER, kind TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS telegram_events_pending ON telegram_events(bot,state,due);
    CREATE UNIQUE INDEX IF NOT EXISTS telegram_events_notice ON telegram_events(app,bot,chat,job,kind)
      WHERE job IS NOT NULL;
    CREATE TABLE IF NOT EXISTS telegram_resends(
      key TEXT PRIMARY KEY, bot TEXT NOT NULL, chat TEXT NOT NULL, created INTEGER NOT NULL
    );
  `);
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='news_telegram'").get()) {
    const app = db.prepare("SELECT 1 FROM pragma_table_info('news_telegram') WHERE name='app'").get()
      ? "app"
      : "'news'";
    db.exec(`
      INSERT INTO telegram_events(event,app,bot,chat,managed,job,kind,body,state,attempts,due)
      SELECT event,${app},bot,chat,managed,job,kind,body,state,attempts,due FROM news_telegram ORDER BY rowid;
      DROP TABLE news_telegram;
    `);
  }
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='news_telegram_offsets'").get())
    db.exec(`
      INSERT INTO telegram_offsets(bot,cursor) SELECT bot,cursor FROM news_telegram_offsets;
      DROP TABLE news_telegram_offsets;
    `);
  ensureTelegramEventColumns(db);
  // 旧版本发送成功后仍留着正文。记录本身用来防止重复，不能删。
  db.exec("UPDATE telegram_events SET body='' WHERE state='sent' AND body<>''");
}

/** 每轮收发最多等异步处理这么久。很快做完的当轮就能回复。 */
const ASYNC_WAIT_MS = 1000;

export function openTelegram(
  db: DB,
  config: TelegramConfig,
  receivers: Receiver[],
  options: OpenTelegramOptions = {},
) {
  const routes = new Map(receivers.map((receiver) => [receiver.app, receiver]));
  if (routes.size !== receivers.length) throw new Error("Telegram 应用接收器重复。");
  const { bot, token } = credential(config.keychainBotId);
  const owner = config.interestChatId ?? (config.chatIds.length === 1 ? config.chatIds[0] : undefined);
  const manager = config.notify ? owner : undefined;
  const auth = authorizations(db);
  auth.connect(manager && routes.has("core") ? `telegram:${bot}:${manager}` : undefined);
  const site = config.tailscaleReports && "https://" + config.tailscaleReports;
  const origin = (receiver: Receiver) => (site && site === receiver.origin?.() ? site : undefined);
  const controller = new AbortController();
  const { signal } = controller;
  let work: Promise<void> | undefined;
  let background: Promise<void> | undefined;
  let menuSynced = false;
  let syncedMenu = "";
  let menuDue = 0;
  let menuWait = 60_000;
  const noticeApp = routes.has("core") ? "core" : (receivers[0]?.app ?? "");
  /** 处理失败过一次的更新编号。再失败就跳过。 */
  const failedUpdates = new Set<number>();
  type Hook = "finished" | "scheduled" | "processAsync" | "message";
  /** 正在出错的应用环节。恢复前不重复提示。 */
  const faults = new Set<string>();
  /** 本轮各环节的结果，同一环节有一次出错就算出错。 */
  let round = new Map<string, { app: string; error?: string }>();
  let state = "等待首次轮询";
  transaction(db, () => {
    install(db);
    db.prepare(
      `UPDATE telegram_events SET error_kind='interrupted', error_at=?
      WHERE bot=? AND state='sending' AND track_unknown=1 AND error_kind IS NULL
        AND kind!='notice' AND notice_for IS NULL`,
    ).run(Date.now(), bot);
    for (const app of routes.keys()) suppressStale(app);
    startPushes();
  });

  /** 刚接上的应用，以前没发出去的回复已经过时，不再发。 */
  function suppressStale(app: string) {
    db.prepare(
      `UPDATE telegram_events SET state='silent', body=''
      WHERE app=? AND bot=? AND job IS NULL AND kind NOT IN ('receipt','mail','notice','resend') AND state='pending'`,
    ).run(app, bot);
  }
  function startPushes() {
    if (!options.pushes?.length) return;
    db.exec(`CREATE TABLE IF NOT EXISTS telegram_pushes(
      bot TEXT NOT NULL, app TEXT NOT NULL, cursor INTEGER NOT NULL, PRIMARY KEY(bot,app)
    )`);
    queuePushes(true);
  }

  function eventState(kind: string): "silent" | "acked" | "pending" {
    if (!config.notify || kind === "deferred") return "silent";
    if (kind === "ack") return "acked";
    return "pending";
  }

  function insertEvent(
    eventKey: string,
    targetApp: string,
    chat: string,
    managed: boolean,
    job: number | null,
    kind: string,
    body: string,
    editMessageId?: number,
  ) {
    if (!routes.has(targetApp)) throw new Error("未知的 Telegram 应用路由。");
    const nextState = eventState(kind);
    const trackUnknown = editMessageId === undefined ? 1 : 0;
    db.prepare(
      "INSERT INTO telegram_events(event,app,bot,chat,managed,job,kind,body,state,track_unknown,edit_message_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
    ).run(
      eventKey,
      targetApp,
      bot,
      chat,
      Number(managed),
      job,
      kind,
      nextState === "pending" ? normalizeStoredBody(kind, body) : "",
      nextState,
      trackUnknown,
      editMessageId ?? null,
    );
  }

  function receiveMessage(
    message: unknown,
    pictures: Map<string, Picture | undefined>,
    afterCommit: Array<() => Promise<void>>,
    reactions: Array<{ chat: string; messageId: number; emoji: string }>,
    typingChats: Set<string>,
  ) {
    const input = authenticate(config, bot, manager, message);
    if (!input || db.prepare("SELECT 1 FROM telegram_events WHERE event=?").get(input.key)) return;
    if (input.image !== undefined) {
      if (!input.manager) return;
      const accept = routes.get("core")?.acceptImage;
      const image = pictures.get(input.key);
      const reply = image && accept?.(input, image);
      const failure = input.replyTo || looksLikeCode(input.text)
        ? "请单独发送图片，图注中不要包含验证码。"
        : !accept ? "远程图片对话未开启。" : "未收到图片，请重新发送。" + imageError;
      insertEvent(input.key, noticeApp, input.chat, true, reply?.job ?? null, reply?.kind ?? "reply", reply?.body ?? failure);
      if (reply?.react && input.messageId)
        reactions.push({ chat: input.chat, messageId: input.messageId, emoji: reply.react });
      if (reply?.typing) typingChats.add(input.chat);
      return;
    }
    let sensitive: AcceptReply | undefined;
    try {
      sensitive = auth.answer(input, run => afterCommit.push(async () => {
        const body = await run(signal);
        asyncSink.enqueue({ key: input.key + ":authorization", app: "core", chat: input.chat,
          managed: true, job: null, kind: "reply", body });
      }), () => afterCommit.push(async () => {
        await api("deleteMessage", { chat_id: input.chat, message_id: input.messageId }).catch(() => {});
      }));
    } catch {
      sensitive = { managed: input.manager, job: null, kind: "reply", body: "平台授权服务不可用，未执行。请重新查看卡片。" };
    }
    if (sensitive) {
      insertEvent(input.key, noticeApp, input.chat, sensitive.managed, null, sensitive.kind, sensitive.body);
      return;
    }
    for (const receiver of routes.values()) {
      const reply = receiver.accept(input);
      if (reply === undefined) continue;
      if (reply.managed && !input.manager) throw new Error("私聊无管理权限。");
      insertEvent(
        input.key,
        reply.app ?? receiver.app,
        input.chat,
        reply.managed,
        reply.job,
        reply.kind,
        reply.body,
        reply.editMessageId,
      );
      if (config.notify) {
        if (reply.react && input.messageId !== undefined)
          reactions.push({ chat: input.chat, messageId: input.messageId, emoji: reply.react });
        if (reply.typing) typingChats.add(input.chat);
      }
      return;
    }
  }

  function receiveCallback(
    callbackQuery: unknown,
    acks: Array<{ id: string; text?: string }>,
    typingChats: Set<string>,
  ) {
    const input = authenticateCallback(config, bot, manager, callbackQuery);
    if (!input || db.prepare("SELECT 1 FROM telegram_events WHERE event=?").get(input.key)) return;
    const cancel = auth.cancel(input);
    for (const receiver of routes.values()) {
      let reply = cancel ?? receiver.acceptCallback?.(input);
      if (reply === undefined) continue;
      if (reply.managed && !input.manager) throw new Error("私聊无管理权限。");
      if (reply.authorization) {
        try {
          reply = auth.begin(input, reply.authorization);
        } catch {
          reply = { app: "core", managed: true, job: null, kind: "reply", body: "平台授权服务不可用，未执行。请重新查看卡片。" };
        }
      }
      insertEvent(
        input.key,
        reply.app ?? receiver.app,
        input.chat,
        reply.managed,
        reply.job,
        reply.kind,
        reply.body,
        reply.editMessageId,
      );
      acks.push({ id: input.callbackId, text: reply.toast });
      if (config.notify && reply.typing) typingChats.add(input.chat);
      return;
    }
  }

  /** 终端提示失败不能打断收发。 */
  function warn(message: string) {
    try {
      options.warn?.(message);
    } catch (error) {
      console.error(error);
    }
  }

  function record(app: string, hook: Hook, error?: string) {
    const key = `${app}:${hook}`;
    if (!round.get(key)?.error) round.set(key, { app, error });
  }

  function reportFaults() {
    const results = round;
    round = new Map();
    for (const [key, { app, error }] of results) {
      if (error && !faults.has(key)) warn(`${app} 的 Telegram 消息处理出错（${error}），其他应用不受影响。`);
      if (error) faults.add(key);
      else faults.delete(key);
    }
  }

  /** 应用出错只回滚它自己的写入，并返回 undefined。数据库本身出问题时照常抛出。 */
  function isolate<T>(app: string, hook: Hook, run: () => T): { value: T } | undefined {
    const nested = db.isTransaction;
    try {
      const value = transaction(db, run);
      // 推送和说明不经过应用，发送成功不代表应用已恢复，由 buildPayload 自己记。
      if (hook !== "message") record(app, hook);
      return { value };
    } catch (error) {
      if ((nested && !db.isTransaction) || isTransientDbError(error)) throw error;
      record(app, hook, errorType(error));
    }
  }

  function skipUpdate(update: { message?: unknown; callback_query?: unknown }, acks: Array<{ id: string; text?: string }>) {
    if (update.message) {
      const input = authenticate(config, bot, manager, update.message);
      if (input)
        insertEvent(
          input.key,
          noticeApp,
          input.chat,
          false,
          null,
          "notice",
          "这条消息处理出错，没有执行。请重发，或在本机查看。",
        );
    } else {
      const input = authenticateCallback(config, bot, manager, update.callback_query);
      if (input) acks.push({ id: input.callbackId, text: "处理出错，没有执行。请重试，或在本机查看。" });
    }
  }

  function authorized(chat: string, managed: boolean) {
    return config.chatIds.includes(chat) && (!managed || chat === manager);
  }

  /**
   * 把新输出排进发送队列。位置与事件同一事务保存，重启和重放都不重复。
   * 刚连接时，离线期间的输出只补推一天内仍未读的，首次连接不推历史。
   */
  function queuePushes(connecting = false) {
    if (!manager || !authorized(manager, true)) return;
    for (const { app, title } of options.pushes ?? []) {
      const last = Number(db.prepare("SELECT max(id) id FROM outbox WHERE app=?").get(app)?.id ?? 0);
      const cursor = db.prepare("SELECT cursor FROM telegram_pushes WHERE bot=? AND app=?").get(bot, app)?.cursor;
      if (cursor === last) continue;
      if (cursor !== undefined)
        db.prepare(
          `INSERT OR IGNORE INTO telegram_events(event,app,bot,chat,managed,job,kind,body,track_unknown)
          SELECT 'mail:'||app||':'||?||':'||id,app,?,?,1,NULL,'mail',substr(?||char(10)||body,1,4000),1 FROM outbox
          WHERE app=? AND id>? AND (?=0 OR ((status='unread' OR (app='core' AND kind='morning')) AND created>?)) ORDER BY id`,
        ).run(bot, bot, manager, title, app, cursor, Number(connecting), Date.now() - 86_400_000);
      db.prepare("INSERT OR REPLACE INTO telegram_pushes VALUES(?,?,?)").run(bot, app, last);
    }
  }

  function queueResults() {
    queuePushes();
    const insert = db.prepare(
      "INSERT OR IGNORE INTO telegram_events(event,app,bot,chat,managed,job,kind,track_unknown) VALUES (?,?,?,?,?,?,'done',1)",
    );
    function queue(app: string, chat: string, managed: boolean, job: number) {
      insert.run(`done:${app}:${bot}:${chat}:${job}`, app, bot, chat, Number(managed), job);
    }
    const replies = db.prepare(`
      SELECT job, chat, managed FROM telegram_events t WHERE app=? AND bot=?
        AND ((kind='reply' AND state IN ('sent','failed','sending'))
          OR (kind='ack' AND state='acked'))
        AND job IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM telegram_events d WHERE d.app=t.app AND d.bot=t.bot
          AND d.chat=t.chat AND d.job=t.job AND d.kind='done')
    `);
    for (const receiver of routes.values()) {
      for (const row of replies.all(receiver.app, bot)) {
        const chat = String(row.chat);
        const managed = Boolean(row.managed);
        const job = Number(row.job);
        if (authorized(chat, managed) && isolate(receiver.app, "finished", () => receiver.finished(job))?.value)
          queue(receiver.app, chat, managed, job);
      }
      if (manager && authorized(manager, true))
        for (const job of isolate(receiver.app, "scheduled", () => receiver.scheduled(`telegram:${bot}:${manager}`))
          ?.value ?? [])
          queue(receiver.app, manager, true, job);
    }
  }

  async function api(
    method:
      | "getUpdates"
      | "deleteMessage"
      | "sendPhoto"
      | "sendDocument"
      | "sendMessage"
      | "sendRichMessage"
      | "editMessageText"
      | "answerCallbackQuery"
      | "setMyCommands"
      | "setMessageReaction"
      | "sendChatAction",
    body: object,
  ) {
    const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      redirect: "error",
      ...(body instanceof FormData ? { body } : {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    });
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      signal.throwIfAborted();
      throw new BadResponseError();
    }
    signal.throwIfAborted();
    if (!data || typeof data !== "object") throw new BadResponseError();
    return data as Record<string, any>;
  }

  async function syncMenu() {
    if (!config.notify || !options.menuCommands?.length || signal.aborted) return false;
    let retryAfter = 0;
    const menu = JSON.stringify(options.menuCommands);
    try {
      const result = await api("setMyCommands", { commands: options.menuCommands });
      menuSynced = result.ok === true;
      if (menuSynced) syncedMenu = menu;
      retryAfter = Number(result.parameters?.retry_after) || 0;
    } catch {
      menuSynced = false;
    }
    if (!menuSynced) {
      menuDue = Date.now() + Math.max(menuWait, retryAfter * 1000);
      menuWait = Math.min(menuWait * 2, 3_600_000);
    }
    return menuSynced;
  }

  const asyncSink: AsyncSink = {
    bot,
    enqueue(entry) {
      if (!authorized(entry.chat, entry.managed)) throw new Error("私聊无管理权限。");
      if (!routes.has(entry.app)) throw new Error("未知的 Telegram 应用路由。");
      const nextState = eventState(entry.kind);
      db.prepare(
        "INSERT OR IGNORE INTO telegram_events(event,app,bot,chat,managed,job,kind,body,state,track_unknown) VALUES (?,?,?,?,?,?,?,?,?,1)",
      ).run(
        entry.key,
        entry.app,
        bot,
        entry.chat,
        Number(entry.managed),
        entry.job,
        entry.kind,
        nextState === "pending" ? normalizeStoredBody(entry.kind, entry.body) : "",
        nextState,
      );
    },
  };

  async function prepareUpdateBatch(
    updates: { update_id: number; message?: unknown; callback_query?: unknown }[],
    cursor: number | undefined,
  ) {
    const pictures = new Map<string, Picture | undefined>();
    if (cursor !== undefined && manager && routes.get("core")?.acceptImage) {
      const downloads: Promise<void>[] = [];
      for (const [i, update] of updates.entries()) {
        if (!Number.isSafeInteger(update.update_id) || update.update_id < Number(cursor) || !update.message) continue;
        const input = authenticate(config, bot, manager, update.message);
        if (!input?.manager || !input.image || input.replyTo || looksLikeCode(input.text) ||
            pictures.has(input.key) || db.prepare("SELECT 1 FROM telegram_events WHERE event=?").get(input.key)) continue;
        if (downloads.length === maxImages) {
          updates = updates.slice(0, i);
          break;
        }
        pictures.set(input.key, undefined);
        downloads.push(downloadPicture(token, input.image, signal)
          .then(image => { pictures.set(input.key, image); })
          .catch(() => {}));
      }
      await Promise.all(downloads);
      signal.throwIfAborted();
    }
    return { updates, pictures };
  }

  async function receive() {
    const cursor = db.prepare("SELECT cursor FROM telegram_offsets WHERE bot=?").get(bot)?.cursor;
    const hasCallbacks = [...routes.values()].some((r) => !!r.acceptCallback);
    const data = await api("getUpdates", {
      offset: cursor ?? -1,
      allowed_updates: hasCallbacks ? ["message", "callback_query"] : ["message"],
    });
    if (data.ok !== true || !Array.isArray(data.result)) throw new Error("轮询失败");
    const { updates, pictures } = await prepareUpdateBatch(data.result, cursor === undefined ? undefined : Number(cursor));
    const acks: Array<{ id: string; text?: string }> = [];
    const reactions: Array<{ chat: string; messageId: number; emoji: string }> = [];
    const typingChats = new Set<string>();
    const warnings: string[] = [];
    const afterCommit: Array<() => Promise<void>> = [];
    transaction(db, () => {
      // 首次只记录水位。空响应意味着旧消息均已确认，允许 Telegram 在长期闲置后换序号。
      let next = 0;
      let retry = false;
      for (const update of updates) {
        if (!Number.isSafeInteger(update.update_id) || update.update_id < next)
          throw new Error("更新编号无效");
        next = update.update_id + 1;
        if (cursor === undefined || update.update_id < Number(cursor)) continue;
        const scheduled = afterCommit.length;
        try {
          transaction(db, () => {
            if (update.message) receiveMessage(update.message, pictures, afterCommit, reactions, typingChats);
            else if (update.callback_query) receiveCallback(update.callback_query, acks, typingChats);
          });
        } catch (error) {
          afterCommit.length = scheduled;
          if (!db.isTransaction || isTransientDbError(error)) throw error;
          if (failedUpdates.has(update.update_id)) {
            skipUpdate(update, acks);
            warnings.push(`Telegram 更新 ${update.update_id} 处理出错（${errorType(error)}），已跳过。`);
          } else {
            failedUpdates.add(update.update_id);
            retry = true;
          }
        }
      }
      // 第一次出错可能只是偶发。整批回滚，下一轮再试一次。
      if (retry) throw new Error("有更新处理出错，下一轮重试");
      db.prepare("INSERT OR REPLACE INTO telegram_offsets VALUES(?,?)").run(bot, next);
    });
    failedUpdates.clear();
    await Promise.all(afterCommit.map(run => run()));
    auth.expire((id, body) => {
      if (manager) asyncSink.enqueue({ key: "auth-expired:" + id, app: "core", chat: manager, managed: true, job: null, kind: "reply", body });
    });
    for (const warning of warnings) warn(warning);
    for (const ack of acks) {
      if (signal.aborted) break;
      await api(
        "answerCallbackQuery",
        ack.text ? { callback_query_id: ack.id, text: ack.text.slice(0, 180) } : { callback_query_id: ack.id },
      ).catch(() => {});
    }
    for (const item of reactions) {
      if (signal.aborted) break;
      await api("setMessageReaction", {
        chat_id: item.chat,
        message_id: item.messageId,
        reaction: [{ type: "emoji", emoji: item.emoji }],
      }).catch(() => {});
    }
    for (const chat of typingChats) {
      if (signal.aborted) break;
      await api("sendChatAction", { chat_id: chat, action: "typing" }).catch(() => {});
    }
  }

  const RESEND_PREFIX = "重发\n";
  const RESEND_ELIGIBLE_SQL = `track_unknown=1
    AND kind!='notice' AND notice_for IS NULL
    AND (
      (state='sending' AND (error_kind IS NULL OR error_kind != 'connect'))
      OR state='failed'
    )`;

  type EventRow = {
    event?: unknown;
    app: unknown;
    chat: unknown;
    managed: unknown;
    job: unknown;
    kind: unknown;
    body: unknown;
    resend_of?: unknown;
  };

  function withResendPrefix(payload: TelegramMessagePayload): TelegramMessagePayload {
    if (payload.text.startsWith(RESEND_PREFIX)) return payload;
    const blocks = payload[telegramRich];
    return {
      ...payload,
      text: RESEND_PREFIX + payload.text,
      ...(payload.entities?.length
        ? { entities: shiftEntities(payload.entities, RESEND_PREFIX.length) }
        : {}),
      ...(blocks ? { [telegramRich]: [{ type: "paragraph", text: RESEND_PREFIX.trim() }, ...blocks] } : {}),
    };
  }

  function rootRowOf(row: EventRow): EventRow | undefined {
    if (String(row.kind) !== "resend" || !row.resend_of) return row;
    return db
      .prepare("SELECT event, app, chat, managed, job, kind, body, resend_of FROM telegram_events WHERE event=?")
      .get(String(row.resend_of)) as EventRow | undefined;
  }

  function buildPayload(row: EventRow, resend = false): TelegramMessagePayload | false | undefined {
    const kind = String(row.kind);
    if (kind === "notice") return { text: String(row.body) };
    const isResend = kind === "resend";
    const source = isResend ? rootRowOf(row) : row;
    if (isResend && row.resend_of && !source) return false;
    let payload: TelegramMessagePayload | false | undefined;
    if (source && String(source.kind) === "mail") {
      const text = String(source.body);
      payload = options.dress?.({ app: String(source.app), output: Number(String(source.event).split(":").at(-1)), text }) ?? { text };
    } else if (isResend && (!source || String(source.kind) === "resend")) {
      try {
        payload = JSON.parse(String(row.body)) as TelegramMessagePayload;
      } catch {
        return false;
      }
    } else if (source) {
      const receiver = routes.get(String(source.app));
      if (!receiver) return undefined;
      const chat = String(source.chat);
      payload = receiver.message({
        kind: String(source.kind),
        job: source.job === null ? null : Number(source.job),
        body: String(source.body),
        manager: chat === manager,
        site: origin(receiver),
        binding: `telegram:${bot}:${chat}`,
        ...(resend || isResend ? { resend: true as const } : {}),
      });
      record(String(source.app), "message");
    }
    if (!payload) return payload;
    if ((resend || isResend) && payload.reply_markup && options.refreshMarkup) {
      payload = options.refreshMarkup({
        app: String(source?.app ?? row.app),
        job: source ? (source.job === null ? null : Number(source.job)) : row.job === null ? null : Number(row.job),
        kind: String(source?.kind ?? kind),
        chat: String(row.chat),
        payload,
      });
    }
    return isResend || resend ? withResendPrefix(payload) : payload;
  }

  function queueUnknownNotices(): string[] {
    const warnings: string[] = [];
    const rows = db
      .prepare(
        `SELECT rowid, event, app, chat, managed, job, kind, body, resend_of, error_kind FROM telegram_events
         WHERE bot=? AND unknown_notified IS NULL AND ${RESEND_ELIGIBLE_SQL}
         ORDER BY rowid`,
      )
      .all(bot) as Array<{
      rowid: number;
      event: string;
      app: string;
      chat: string;
      managed: number;
      job: number | null;
      kind: string;
      body: string;
      resend_of: string | null;
      error_kind: string | null;
    }>;
    if (!rows.length) return warnings;
    const now = Date.now();
    const markNotified = db.prepare("UPDATE telegram_events SET unknown_notified=? WHERE event=?");
    const byChat = new Map<string, typeof rows>();
    for (const row of rows) {
      if (!routes.has(row.app) || !authorized(row.chat, Boolean(row.managed))) continue;
      // 提示了就能取回，取不回就不要提示。
      const built = isolate(row.app, "message", () => buildPayload(row, true));
      const retrievable = built ? built.value : false;
      if (retrievable === false || (retrievable !== undefined && !retrievable.text)) {
        markNotified.run(now, row.event);
        continue;
      }
      const list = byChat.get(row.chat) ?? [];
      list.push(row);
      byChat.set(row.chat, list);
    }
    const insertNotice = db.prepare(
      `INSERT OR IGNORE INTO telegram_events(event,app,bot,chat,managed,job,kind,body,state,track_unknown,notice_for)
       VALUES (?,?,?,?,?,NULL,'notice',?,'pending',0,?)`,
    );
    for (const [chat, group] of byChat.entries()) {
      const count = group.length;
      const managed = group.some((r) => Boolean(r.managed)) ? 1 : 0;
      const firstId = group[0].rowid;
      insertNotice.run(
        `notice:${bot}:${chat}:${now}:${firstId}`,
        noticeApp,
        bot,
        chat,
        managed,
        `有 ${count} 条回复可能没送到。发 /bot resend 重看。`,
        count,
      );
      for (const item of group) markNotified.run(now, item.event);
      const kinds = [...new Set(group.map((r) => r.error_kind || "interrupted"))].join("、");
      warnings.push(`Telegram 有 ${count} 条回复可能没送到（${kinds}）。`);
    }
    return warnings;
  }

  function enqueueResends(chat: string, limit = 5, key?: string): ResendResult {
    const max = Math.max(1, Math.min(5, Math.floor(limit)));
    return transaction(db, () => {
      if (key && db.prepare("SELECT 1 FROM telegram_resends WHERE key=?").get(key)) {
        return { resent: 0, message: "没有需要重发的回复" };
      }
      const rows = db
        .prepare(
          `SELECT event, app, chat, managed, job, kind, body, resend_of FROM telegram_events
           WHERE bot=? AND chat=? AND resent_at IS NULL AND ${RESEND_ELIGIBLE_SQL}
           ORDER BY rowid ASC`,
        )
        .all(bot, chat) as Array<{
        event: string;
        app: string;
        chat: string;
        managed: number;
        job: number | null;
        kind: string;
        body: string;
        resend_of: string | null;
      }>;
      const now = Date.now();
      if (!rows.length) {
        if (key) {
          db.prepare("INSERT OR IGNORE INTO telegram_resends(key,bot,chat,created) VALUES (?,?,?,?)").run(
            key,
            bot,
            chat,
            now,
          );
        }
        return { resent: 0, message: "没有需要重发的回复" };
      }
      let resent = 0;
      let handled = 0;
      const markResent = db.prepare("UPDATE telegram_events SET resent_at=? WHERE event=?");
      const insertResend = db.prepare(
        `INSERT OR IGNORE INTO telegram_events(event,app,bot,chat,managed,job,kind,body,state,track_unknown,resend_of)
         VALUES (?,?,?,?,?,NULL,'resend',?,'pending',1,?)`,
      );
      const markSilent = db.prepare("UPDATE telegram_events SET resent_at=?, state='silent', body='' WHERE event=?");
      for (const row of rows) {
        if (handled === max) break;
        handled++;
        if (!authorized(chat, Boolean(row.managed))) continue;
        const built = isolate(row.app, "message", () => buildPayload(row, true));
        if (!built) {
          // 生成不了的不占名额，否则最早的几条会一直挡住后面的。
          handled--;
          continue;
        }
        const rebuilt = built.value;
        if (!rebuilt || !rebuilt.text) {
          markSilent.run(now, row.event);
          continue;
        }
        const rootEvent = row.resend_of ?? row.event;
        insertResend.run(
          `resend:${bot}:${chat}:${row.event}`,
          row.app,
          bot,
          chat,
          row.managed,
          JSON.stringify(rebuilt),
          rootEvent,
        );
        markResent.run(now, row.event);
        resent++;
      }
      if (key) {
        db.prepare("INSERT OR IGNORE INTO telegram_resends(key,bot,chat,created) VALUES (?,?,?,?)").run(
          key,
          bot,
          chat,
          now,
        );
      }
      return {
        resent,
        message: resent ? `已重发 ${resent} 条回复` : "没有需要重发的回复",
      };
    });
  }

  async function deliver() {
    const notices = transaction(db, () => {
      queueResults();
      return queueUnknownNotices();
    });
    for (const warning of notices) warn(warning);
    const pending = db
      .prepare(
        `SELECT event,app,chat,managed,job,kind,body,attempts,track_unknown,notice_for,resend_of,edit_message_id FROM telegram_events
      WHERE bot=? AND state='pending' AND due<=? ORDER BY rowid`,
      )
      .all(bot, Date.now());
    let budget = 20;
    for (const row of pending) {
      if (signal.aborted || !budget) return;
      const chat = String(row.chat);
      const isNotice = row.kind === "notice" || row.notice_for !== null;
      if (!isNotice && !routes.has(String(row.app))) continue;
      if (!authorized(chat, Boolean(row.managed))) continue;
      const built = isolate(String(row.app), "message", () => {
        const payload = buildPayload(row as EventRow);
        return payload && fitPayload(payload);
      });
      const attempts = Number(row.attempts) + 1;
      if (!built) {
        const status = attempts >= 3 ? "failed" : "pending";
        const now = Date.now();
        db.prepare(
          `UPDATE telegram_events SET state=?,attempts=?,due=?,error_at=?,error_kind='render',
            body=CASE WHEN ?='pending' OR track_unknown=1 THEN body ELSE '' END WHERE event=? AND state='pending'`,
        ).run(status, attempts, now + 15_000 * attempts, now, status, row.event);
        continue;
      }
      const message = built.value;
      if (message === false) {
        db.prepare("UPDATE telegram_events SET state='silent',body='' WHERE event=? AND state='pending'").run(
          row.event,
        );
        continue;
      }
      if (!message) continue;
      // Bot API 没有幂等发送键。先落盘，网络中断或崩溃时保留未知状态，避免重发。
      const claimed = db
        .prepare(
          "UPDATE telegram_events SET state='sending',attempts=attempts+1 WHERE event=? AND state='pending'",
        )
        .run(row.event);
      if (!claimed.changes) continue;
      budget--;
      let result: Record<string, any>;
      const editMessageId =
        row.edit_message_id !== null && row.edit_message_id !== undefined
          ? Number(row.edit_message_id)
          : undefined;
      try {
        const photo = message[telegramPhoto];
        if (photo && chat === manager && row.app === "core") {
          const upload = photoForm(chat, message.text, Buffer.from(photo.data, "base64"));
          result = await api(upload.has("photo") ? "sendPhoto" : "sendDocument", upload);
          if (result.ok !== true && result.ok !== false) throw new BadResponseError();
        } else if (editMessageId !== undefined) {
          result = await api("editMessageText", {
            ...message,
            chat_id: chat,
            message_id: editMessageId,
            link_preview_options: { is_disabled: true },
          });
          if (result.ok !== true && result.ok !== false) throw new BadResponseError();
          const desc = String(result.description ?? "");
          if (result.ok === false && /message is not modified/i.test(desc)) {
            result = { ok: true };
          } else if (
            result.ok === false &&
            result.error_code === 400 &&
            /message to edit not found|message can't be edited|MESSAGE_ID_INVALID|no text in the message to edit/i.test(
              desc,
            )
          ) {
            result = await api("sendMessage", {
              ...message,
              chat_id: chat,
              link_preview_options: { is_disabled: true },
            });
            if (result.ok !== true && result.ok !== false) throw new BadResponseError();
          }
        } else {
          const blocks = message[telegramRich];
          const native = blocks && await api("sendRichMessage", {
            chat_id: chat,
            rich_message: { blocks },
            ...(message.reply_markup ? { reply_markup: message.reply_markup } : {}),
          });
          const rejected = native?.ok === false && native.error_code === 400;
          if (rejected) warn(`Telegram 拒绝了原生表格，已改发列表：${String(native.description ?? "未说明原因").slice(0, 200)}`);
          result = native && !rejected ? native : await api("sendMessage", {
            ...message,
            chat_id: chat,
            link_preview_options: { is_disabled: true },
          });
          if (result.ok !== true && result.ok !== false) throw new BadResponseError();
        }
        if (
          result.ok === false &&
          result.error_code === 400 &&
          "entities" in message &&
          Array.isArray(message.entities) &&
          message.entities.length > 0
        ) {
          const { entities: _entities, ...plainMessage } = message;
          result = await api("sendMessage", {
            ...plainMessage,
            chat_id: chat,
            link_preview_options: { is_disabled: true },
          });
          if (result.ok !== true && result.ok !== false) throw new BadResponseError();
        }
      } catch (err) {
        const kind = classifySendError(err, signal.aborted);
        const now = Date.now();
        if (kind === "connect") {
          const status = attempts >= 3 ? "failed" : "pending";
          const delay = 15 * attempts;
          db.prepare(
            "UPDATE telegram_events SET state=?,due=?,error_at=?,error_kind=?,body=CASE WHEN ?='pending' OR track_unknown=1 THEN body ELSE '' END WHERE event=?",
          ).run(status, now + delay * 1000, now, kind, status, row.event);
          continue;
        }
        // 结果未知：不自动重发，保留 body 供 /bot resend 使用。
        db.prepare("UPDATE telegram_events SET error_at=?,error_kind=? WHERE event=?").run(now, kind, row.event);
        continue;
      }
      const status = result.ok ? "sent" : attempts >= 3 ? "failed" : "pending";
      const delay = Math.max(15 * attempts, Number(result.parameters?.retry_after) || 0);
      db.prepare(
        `UPDATE telegram_events SET state=?,due=?,
          body=CASE WHEN ?='pending' OR (?='failed' AND track_unknown=1) THEN body ELSE '' END WHERE event=?`,
      ).run(status, Date.now() + delay * 1000, status, status, row.event);
      if (status === "sent" && chat === manager)
        auth.recordDeliveredCard(`telegram:${bot}:${chat}`, String(row.event), message, result.result?.message_id);
      if (result.error_code === 429) return;
    }
  }

  /** 应用的异步处理，例如等模型判断。同时只跑一轮，没跑完时收发照常。 */
  function processAsync() {
    return (background ??= (async () => {
      for (const receiver of routes.values()) {
        if (signal.aborted) return;
        if (!receiver.processAsync) continue;
        try {
          await receiver.processAsync(signal, asyncSink);
          record(receiver.app, "processAsync");
        } catch (error) {
          if (!signal.aborted) record(receiver.app, "processAsync", errorType(error));
        }
      }
    })().finally(() => {
      background = undefined;
    }));
  }

  function poll() {
    if (work || signal.aborted) return;
    work = receive()
      .then(async () => {
        state = config.notify ? "收件与回执已开启" : "仅接收";
        if (config.notify && !signal.aborted) {
          if (options.syncMenu && !menuSynced && Date.now() >= menuDue) await syncMenu();
          let timer: NodeJS.Timeout | undefined;
          await Promise.race([processAsync(), new Promise<void>((done) => (timer = setTimeout(done, ASYNC_WAIT_MS)))]);
          clearTimeout(timer);
          if (!signal.aborted) await deliver();
        }
      })
      .catch(() => {
        state = "轮询或投递失败，请检查网络和机器人配置。";
      })
      .finally(() => {
        reportFaults();
        work = undefined;
      });
  }

  function status() {
    const failures = db.prepare(
      `SELECT e.app, COUNT(*) n
       FROM telegram_events e
       WHERE e.bot=?
         AND e.track_unknown=1
         AND e.state IN ('sending','failed')
         AND e.kind!='notice'
         AND e.notice_for IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM telegram_events r
           WHERE r.bot=e.bot
             AND r.kind='resend'
             AND (r.resend_of=COALESCE(e.resend_of, e.event) OR r.event='resend:'||e.bot||':'||e.chat||':'||e.event)
             AND r.state IN ('sent','silent')
         )
         AND (
           e.resent_at IS NULL
           OR NOT EXISTS (
             SELECT 1 FROM telegram_events r2
             WHERE r2.bot=e.bot
               AND r2.kind='resend'
               AND r2.resend_of=COALESCE(e.resend_of, e.event)
               AND r2.rowid>e.rowid
           )
         )
       GROUP BY e.app`,
    );
    let count = 0;
    for (const row of failures.all(bot)) if (routes.has(String(row.app))) count += Number(row.n);
    return [
      `Telegram ${state}`,
      [...routes.values()].some((receiver) => origin(receiver)) && "私有网页已连接",
      count && `${count} 条投递失败或结果未知`,
    ]
      .filter(Boolean)
      .join(" · ");
  }

  /**
   * 换上新的接收器、推送清单和菜单，连接和发送队列不变。
   * 调用前要停止轮询并等到 `quiet()`，否则正在处理的消息会一半用旧的、一半用新的。
   */
  function replace(next: Receiver[], changed: Pick<OpenTelegramOptions, "pushes" | "menuCommands">) {
    if (new Set(next.map(({ app }) => app)).size !== next.length) throw new Error("Telegram 应用接收器重复。");
    transaction(db, () => {
      // 旧清单里的先排完，换上后新加入的只补推未读的，和刚连接时一样。
      queuePushes();
      options = { ...options, ...changed };
      for (const { app } of next) if (!routes.has(app)) suppressStale(app);
      startPushes();
    });
    routes.clear();
    for (const receiver of next) routes.set(receiver.app, receiver);
    const menu = JSON.stringify(options.menuCommands ?? []);
    if (menu === syncedMenu) return;
    menuSynced = false;
    menuDue = 0;
    menuWait = 60_000;
  }

  return {
    poll,
    status,
    syncMenu,
    enqueueResends,
    replace,
    async idle() {
      await work;
    },
    /** 收发和后台处理都停下。调用方先停止轮询。 */
    async quiet() {
      await Promise.all([work, background]);
    },
    async close() {
      controller.abort();
      auth.connect();
      await Promise.all([work, background]);
    },
  };
}
