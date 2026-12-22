import type { DatabaseSync as DB } from "node:sqlite";
import { transaction } from "../../runtime/db.ts";
import { authenticate, credential, type Incoming, type TelegramConfig } from "./config.ts";

type Receiver = {
  app: string;
  origin(): string | undefined;
  accept(input: Incoming): { managed: boolean; job: number | null; kind: string; body: string } | undefined;
  finished(job: number): boolean;
  scheduled(binding: string): number[];
  message(input: {
    job: number | null;
    kind: string;
    body: string;
    manager: boolean;
    site?: string;
  }): { text: string } | false | undefined;
};

function install(db: DB) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS news_telegram_offsets(bot TEXT PRIMARY KEY, cursor INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS news_telegram(
      event TEXT PRIMARY KEY, bot TEXT NOT NULL, chat TEXT NOT NULL, managed INTEGER NOT NULL,
      job INTEGER, kind TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS telegram_pending ON news_telegram(bot,state,due);
    CREATE UNIQUE INDEX IF NOT EXISTS telegram_notice ON news_telegram(job,kind) WHERE job IS NOT NULL;
  `);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('news_telegram') WHERE name='app'").get())
    db.exec("ALTER TABLE news_telegram ADD COLUMN app TEXT NOT NULL DEFAULT 'news'");
}

export function openTelegram(db: DB, config: TelegramConfig, hooks: Receiver) {
  const { bot, token } = credential(config.keychainBotId);
  const owner = config.interestChatId ?? (config.chatIds.length === 1 ? config.chatIds[0] : undefined);
  const manager = config.notify ? owner : undefined;
  const site = config.tailscaleReports && "https://" + config.tailscaleReports;
  const origin = () => (site && site === hooks.origin() ? site : undefined);
  const controller = new AbortController();
  const { signal } = controller;
  let work: Promise<void> | undefined;
  let state = "等待首次轮询";
  transaction(db, () => {
    install(db);
    db.prepare(
      `UPDATE news_telegram SET state='silent', body=''
      WHERE app=? AND bot=? AND job IS NULL AND state='pending'`,
    ).run(hooks.app, bot);
  });

  function receiveMessage(message: unknown) {
    const input = authenticate(config, bot, manager, message);
    if (!input || db.prepare("SELECT 1 FROM news_telegram WHERE event=?").get(input.key)) return;
    const reply = hooks.accept(input);
    if (!reply) return;
    if (reply.managed && !input.manager) throw new Error("私聊无管理权限。");
    db.prepare(
      "INSERT INTO news_telegram(event,app,bot,chat,managed,job,kind,body,state) VALUES (?,?,?,?,?,?,?,?,?)",
    ).run(
      input.key,
      hooks.app,
      bot,
      input.chat,
      Number(reply.managed),
      reply.job,
      reply.kind,
      config.notify ? reply.body.slice(0, 4000) : "",
      config.notify ? "pending" : "silent",
    );
  }

  function queueResults() {
    const insert = db.prepare(
      "INSERT OR IGNORE INTO news_telegram(event,app,bot,chat,managed,job,kind) VALUES (?,?,?,?,?,?,'done')",
    );
    const replies = db
      .prepare(
        `
      SELECT job, chat, managed FROM news_telegram t WHERE app=? AND bot=? AND kind='reply'
        AND job IS NOT NULL AND state IN ('sent','failed','sending')
        AND NOT EXISTS(SELECT 1 FROM news_telegram d WHERE d.job=t.job AND d.kind='done')
    `,
      )
      .all(hooks.app, bot);
    for (const row of replies)
      if (hooks.finished(Number(row.job)))
        insert.run("done:" + row.job, hooks.app, bot, row.chat, row.managed, row.job);
    if (manager)
      for (const job of hooks.scheduled(`telegram:${bot}:${manager}`))
        insert.run("done:" + job, hooks.app, bot, manager, 1, job);
  }

  async function api(method: "getUpdates" | "sendMessage", body: object) {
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

  async function receive() {
    const cursor = db.prepare("SELECT cursor FROM news_telegram_offsets WHERE bot=?").get(bot)?.cursor;
    const data = await api("getUpdates", { offset: cursor ?? -1, allowed_updates: ["message"] });
    if (data.ok !== true || !Array.isArray(data.result)) throw new Error("轮询失败");
    transaction(db, () => {
      // 首次只记录水位。空响应意味着旧消息均已确认，允许 Telegram 在长期闲置后换序号。
      let next = 0;
      for (const update of data.result) {
        if (!Number.isSafeInteger(update.update_id) || update.update_id < next)
          throw new Error("更新编号无效");
        next = update.update_id + 1;
        if (cursor !== undefined && update.update_id >= Number(cursor)) receiveMessage(update.message);
      }
      db.prepare("INSERT OR REPLACE INTO news_telegram_offsets VALUES(?,?)").run(bot, next);
    });
  }

  async function deliver() {
    queueResults();
    const pending = db
      .prepare(
        `SELECT event,chat,managed,job,kind,body,attempts FROM news_telegram
      WHERE app=? AND bot=? AND state='pending' AND due<=? ORDER BY rowid`,
      )
      .all(hooks.app, bot, Date.now());
    let budget = 20;
    for (const row of pending) {
      if (signal.aborted || !budget) return;
      const chat = String(row.chat);
      if (!config.chatIds.includes(chat) || (row.managed && chat !== manager)) continue;
      const message = hooks.message({
        kind: String(row.kind),
        job: row.job === null ? null : Number(row.job),
        body: String(row.body),
        manager: chat === manager,
        site: origin(),
      });
      if (message === false) {
        db.prepare("UPDATE news_telegram SET state='silent',body='' WHERE event=? AND state='pending'").run(
          row.event,
        );
        continue;
      }
      if (!message) continue;
      // Bot API 没有幂等发送键。先落盘，网络中断或崩溃时保留未知状态，避免重发。
      const claimed = db
        .prepare(
          "UPDATE news_telegram SET state='sending',attempts=attempts+1 WHERE event=? AND state='pending'",
        )
        .run(row.event);
      if (!claimed.changes) continue;
      budget--;
      const result = await api("sendMessage", {
        ...message,
        chat_id: chat,
        link_preview_options: { is_disabled: true },
      });
      if (result.ok !== true && result.ok !== false) throw new Error("投递结果未知");
      const attempts = Number(row.attempts) + 1;
      const status = result.ok ? "sent" : attempts >= 3 ? "failed" : "pending";
      const delay = Math.max(15 * attempts, Number(result.parameters?.retry_after) || 0);
      db.prepare(
        "UPDATE news_telegram SET state=?,due=?,body=CASE WHEN ?='pending' THEN body ELSE '' END WHERE event=?",
      ).run(status, Date.now() + delay * 1000, status, row.event);
      if (result.error_code === 429) return;
    }
  }

  function poll() {
    if (work || signal.aborted) return;
    work = receive()
      .then(async () => {
        state = config.notify ? "收件与回执已开启" : "仅接收";
        if (config.notify && !signal.aborted) await deliver();
      })
      .catch(() => {
        state = "轮询或投递失败，请检查网络和机器人配置。";
      })
      .finally(() => {
        work = undefined;
      });
  }

  function status() {
    const count = db
      .prepare("SELECT count(*) n FROM news_telegram WHERE app=? AND bot=? AND state IN ('sending','failed')")
      .get(hooks.app, bot)!.n;
    return [`Telegram ${state}`, origin() && "私有网页已连接", count && `${count} 条投递失败或结果未知`]
      .filter(Boolean)
      .join(" · ");
  }

  return {
    poll,
    status,
    async idle() {
      await work;
    },
    async close() {
      controller.abort();
      await work;
    },
  };
}
