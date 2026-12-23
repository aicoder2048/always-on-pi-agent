import type { DatabaseSync as DB } from "node:sqlite";
import { transaction } from "../../runtime/db.ts";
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

export type TelegramMessagePayload = {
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
};

export type Receiver = {
  app: string;
  help?: string;
  actions?: readonly TelegramActionSpec[];
  origin?(): string | undefined;
  accept(input: Incoming): AcceptReply | undefined;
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
  }): TelegramMessagePayload | false | undefined;
};

export type OpenTelegramOptions = {
  syncMenu?: boolean;
  menuCommands?: readonly BotCommand[];
  /** 这些应用的输出主动推给管理私聊，每条一次。 */
  pushes?: readonly { app: string; title: string }[];
};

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
}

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
  const site = config.tailscaleReports && "https://" + config.tailscaleReports;
  const origin = (receiver: Receiver) => (site && site === receiver.origin?.() ? site : undefined);
  const controller = new AbortController();
  const { signal } = controller;
  let work: Promise<void> | undefined;
  let menuSynced = false;
  let state = "等待首次轮询";
  transaction(db, () => {
    install(db);
    const suppress = db.prepare(
      `UPDATE telegram_events SET state='silent', body=''
      WHERE app=? AND bot=? AND job IS NULL AND kind NOT IN ('receipt','mail') AND state='pending'`,
    );
    for (const app of routes.keys()) suppress.run(app, bot);
    if (!options.pushes?.length) return;
    db.exec(`CREATE TABLE IF NOT EXISTS telegram_pushes(
      bot TEXT NOT NULL, app TEXT NOT NULL, cursor INTEGER NOT NULL, PRIMARY KEY(bot,app)
    )`);
    queuePushes(true);
  });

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
  ) {
    if (!routes.has(targetApp)) throw new Error("未知的 Telegram 应用路由。");
    const nextState = eventState(kind);
    db.prepare(
      "INSERT INTO telegram_events(event,app,bot,chat,managed,job,kind,body,state) VALUES (?,?,?,?,?,?,?,?,?)",
    ).run(
      eventKey,
      targetApp,
      bot,
      chat,
      Number(managed),
      job,
      kind,
      nextState === "pending" ? body.slice(0, 4000) : "",
      nextState,
    );
  }

  function receiveMessage(
    message: unknown,
    reactions: Array<{ chat: string; messageId: number; emoji: string }>,
    typingChats: Set<string>,
  ) {
    const input = authenticate(config, bot, manager, message);
    if (!input || db.prepare("SELECT 1 FROM telegram_events WHERE event=?").get(input.key)) return;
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
    for (const receiver of routes.values()) {
      const reply = receiver.acceptCallback?.(input);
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
      );
      acks.push({ id: input.callbackId, text: reply.toast });
      if (config.notify && reply.typing) typingChats.add(input.chat);
      return;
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
          `INSERT OR IGNORE INTO telegram_events(event,app,bot,chat,managed,job,kind,body)
          SELECT 'mail:'||app||':'||?||':'||id,app,?,?,1,NULL,'mail',substr(?||char(10)||body,1,4000) FROM outbox
          WHERE app=? AND id>? AND (?=0 OR (status='unread' AND created>?)) ORDER BY id`,
        ).run(bot, bot, manager, title, app, cursor, Number(connecting), Date.now() - 86_400_000);
      db.prepare("INSERT OR REPLACE INTO telegram_pushes VALUES(?,?,?)").run(bot, app, last);
    }
  }

  function queueResults() {
    queuePushes();
    const insert = db.prepare(
      "INSERT OR IGNORE INTO telegram_events(event,app,bot,chat,managed,job,kind) VALUES (?,?,?,?,?,?,'done')",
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
        if (authorized(chat, managed) && receiver.finished(job)) queue(receiver.app, chat, managed, job);
      }
      if (manager && authorized(manager, true))
        for (const job of receiver.scheduled(`telegram:${bot}:${manager}`))
          queue(receiver.app, manager, true, job);
    }
  }

  async function api(
    method:
      | "getUpdates"
      | "sendMessage"
      | "answerCallbackQuery"
      | "setMyCommands"
      | "setMessageReaction"
      | "sendChatAction",
    body: object,
  ) {
    const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    });
    const data = await response.json();
    signal.throwIfAborted();
    return data;
  }

  async function syncMenu() {
    if (!config.notify || !options.menuCommands?.length || signal.aborted) return false;
    try {
      const result = await api("setMyCommands", { commands: options.menuCommands });
      menuSynced = true;
      return result?.ok === true;
    } catch {
      return false;
    }
  }

  const asyncSink: AsyncSink = {
    bot,
    enqueue(entry) {
      if (!authorized(entry.chat, entry.managed)) throw new Error("私聊无管理权限。");
      if (!routes.has(entry.app)) throw new Error("未知的 Telegram 应用路由。");
      const nextState = eventState(entry.kind);
      db.prepare(
        "INSERT OR IGNORE INTO telegram_events(event,app,bot,chat,managed,job,kind,body,state) VALUES (?,?,?,?,?,?,?,?,?)",
      ).run(
        entry.key,
        entry.app,
        bot,
        entry.chat,
        Number(entry.managed),
        entry.job,
        entry.kind,
        nextState === "pending" ? entry.body.slice(0, 4000) : "",
        nextState,
      );
    },
  };

  async function receive() {
    const cursor = db.prepare("SELECT cursor FROM telegram_offsets WHERE bot=?").get(bot)?.cursor;
    const hasCallbacks = [...routes.values()].some((r) => !!r.acceptCallback);
    const data = await api("getUpdates", {
      offset: cursor ?? -1,
      allowed_updates: hasCallbacks ? ["message", "callback_query"] : ["message"],
    });
    if (data.ok !== true || !Array.isArray(data.result)) throw new Error("轮询失败");
    const acks: Array<{ id: string; text?: string }> = [];
    const reactions: Array<{ chat: string; messageId: number; emoji: string }> = [];
    const typingChats = new Set<string>();
    transaction(db, () => {
      // 首次只记录水位。空响应意味着旧消息均已确认，允许 Telegram 在长期闲置后换序号。
      let next = 0;
      for (const update of data.result) {
        if (!Number.isSafeInteger(update.update_id) || update.update_id < next)
          throw new Error("更新编号无效");
        next = update.update_id + 1;
        if (cursor !== undefined && update.update_id >= Number(cursor)) {
          if (update.message) receiveMessage(update.message, reactions, typingChats);
          else if (update.callback_query) receiveCallback(update.callback_query, acks, typingChats);
        }
      }
      db.prepare("INSERT OR REPLACE INTO telegram_offsets VALUES(?,?)").run(bot, next);
    });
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

  async function deliver() {
    transaction(db, queueResults);
    const pending = db
      .prepare(
        `SELECT event,app,chat,managed,job,kind,body,attempts FROM telegram_events
      WHERE bot=? AND state='pending' AND due<=? ORDER BY rowid`,
      )
      .all(bot, Date.now());
    let budget = 20;
    for (const row of pending) {
      if (signal.aborted || !budget) return;
      const receiver = routes.get(String(row.app));
      const chat = String(row.chat);
      if (!receiver || !authorized(chat, Boolean(row.managed))) continue;
      const message =
        row.kind === "mail"
          ? { text: String(row.body) }
          : receiver.message({
              kind: String(row.kind),
              job: row.job === null ? null : Number(row.job),
              body: String(row.body),
              manager: chat === manager,
              site: origin(receiver),
            });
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
      let result = await api("sendMessage", {
        ...message,
        chat_id: chat,
        link_preview_options: { is_disabled: true },
      });
      if (result.ok !== true && result.ok !== false) throw new Error("投递结果未知");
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
        if (result.ok !== true && result.ok !== false) throw new Error("投递结果未知");
      }
      const attempts = Number(row.attempts) + 1;
      const status = result.ok ? "sent" : attempts >= 3 ? "failed" : "pending";
      const delay = Math.max(15 * attempts, Number(result.parameters?.retry_after) || 0);
      db.prepare(
        "UPDATE telegram_events SET state=?,due=?,body=CASE WHEN ?='pending' THEN body ELSE '' END WHERE event=?",
      ).run(status, Date.now() + delay * 1000, status, row.event);
      if (result.error_code === 429) return;
    }
  }

  function poll() {
    if (work || signal.aborted) return;
    work = receive()
      .then(async () => {
        state = config.notify ? "收件与回执已开启" : "仅接收";
        if (config.notify && !signal.aborted) {
          if (options.syncMenu && !menuSynced && options.menuCommands?.length) {
            menuSynced = true;
            await api("setMyCommands", { commands: options.menuCommands }).catch(() => {});
          }
          for (const receiver of routes.values()) {
            if (signal.aborted) return;
            if (receiver.processAsync) await receiver.processAsync(signal, asyncSink);
          }
          if (!signal.aborted) await deliver();
        }
      })
      .catch(() => {
        state = "轮询或投递失败，请检查网络和机器人配置。";
      })
      .finally(() => {
        work = undefined;
      });
  }

  function status() {
    const failures = db.prepare(
      "SELECT app,count(*) n FROM telegram_events WHERE bot=? AND state IN ('sending','failed') GROUP BY app",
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

  return {
    poll,
    status,
    syncMenu,
    async idle() {
      await work;
    },
    async close() {
      controller.abort();
      await work;
    },
  };
}
