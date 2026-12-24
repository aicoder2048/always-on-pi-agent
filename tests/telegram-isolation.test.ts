import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { parseTelegram } from "../channels/telegram/config.ts";
import { openTelegram, type Receiver } from "../channels/telegram/index.ts";
import { isTransientDbError, transaction } from "../runtime/db.ts";
import { decodeRichMessage, installTelegramActionTables } from "../runtime/telegram-actions.ts";
import { createTelegramNav } from "../runtime/telegram-nav.ts";
import type { RemoteChatBridge } from "../runtime/telegram-router.ts";

const SECRET = "secret-body";

type Api = (method: string, body: Record<string, any>) => object | undefined;

function fixture(t: TestContext, api: Api = () => undefined) {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE tasks(body TEXT)");
  const previous = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = "123:fake";
  t.after(() => {
    db.close();
    if (previous === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = previous;
  });
  let updates: { update_id: number }[] = [];
  const calls: [string, Record<string, any>][] = [];
  const warnings: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const method = url.split("/").pop()!;
    const body = JSON.parse(String(init.body));
    calls.push([method, body]);
    // Telegram 收到更大的编号后，不再返回之前的更新。
    if (method === "getUpdates") updates = updates.filter((u) => u.update_id >= body.offset);
    return Response.json(api(method, body) ?? { ok: true, result: method === "getUpdates" ? updates : true });
  });
  return {
    db,
    push: (...batch: { update_id: number }[]) => updates.push(...batch),
    calls,
    warnings,
    start: (receivers: Receiver[], notify = true) =>
      openTelegram(db, parseTelegram({ chatIds: ["11", "22"], interestChatId: "11", notify }), receivers, {
        warn: (text) => warnings.push(text),
      }),
    async poll(client: ReturnType<typeof openTelegram>, rounds = 1) {
      for (let i = 0; i < rounds; i++) {
        client.poll();
        await client.idle();
      }
    },
    sent: () => calls.filter(([m]) => m === "sendMessage").map(([, b]) => [b.chat_id, b.text]),
    cursor: () => Number(db.prepare("SELECT cursor FROM telegram_offsets").get()!.cursor),
    tasks: () => db.prepare("SELECT body FROM tasks ORDER BY rowid").all().map((r) => r.body),
  };
}

function text(update_id: number, body: string, chat = 11) {
  return {
    update_id,
    message: { message_id: update_id, text: body, chat: { id: chat, type: "private" }, from: { id: chat, is_bot: false } },
  };
}

function tap(update_id: number, data: string, chat = 11) {
  return {
    update_id,
    callback_query: {
      id: `cb-${update_id}`,
      data,
      from: { id: chat, is_bot: false },
      message: { message_id: 900, chat: { id: chat, type: "private" } },
    },
  };
}

function receiver(app: string, hooks: Partial<Receiver> = {}): Receiver {
  return {
    app,
    accept: (input) =>
      input.text.startsWith(`/${app}`) ? { managed: false, job: null, kind: "receipt", body: input.text } : undefined,
    finished: () => false,
    scheduled: () => [],
    message: ({ body }) => ({ text: body }),
    ...hooks,
  };
}

/** 每条消息先写库再决定是否抛错，用来检查回滚。 */
function writer(db: DatabaseSync, fail: (text: string) => void) {
  return receiver("app", {
    accept(input) {
      db.prepare("INSERT INTO tasks VALUES(?)").run(input.text);
      fail(input.text);
      return { managed: false, job: null, kind: "receipt", body: "ok " + input.text };
    },
  });
}

test("one failing message is rolled back and answered while its neighbours go through", async (t) => {
  const f = fixture(t);
  const client = f.start([
    writer(f.db, (body) => {
      if (body === "bad") throw new TypeError(SECRET);
    }),
  ]);
  await f.poll(client);
  f.push(text(1, "a"), text(2, "bad", 22), text(3, "c"));
  await f.poll(client, 2);
  assert.equal(f.cursor(), 4);
  await f.poll(client, 2);
  assert.deepEqual(f.tasks(), ["a", "c"]);
  assert.deepEqual(f.sent(), [
    ["11", "ok a"],
    ["22", "这条消息处理出错，没有执行。请重发，或在本机查看。"],
    ["11", "ok c"],
  ]);
  assert.equal(f.warnings.length, 1);
  assert.match(f.warnings[0], /2.*TypeError/);
  assert.doesNotMatch(f.warnings[0], new RegExp(SECRET));
  await client.close();
});

test("a message that fails once is processed on the next poll, not dropped", async (t) => {
  const f = fixture(t);
  let failures = 1;
  const client = f.start([
    writer(f.db, () => {
      if (failures-- > 0) throw new Error(SECRET);
    }),
  ]);
  await f.poll(client);
  f.push(text(1, "a"));
  await f.poll(client, 3);
  assert.deepEqual(f.tasks(), ["a"]);
  assert.deepEqual(f.sent(), [["11", "ok a"]]);
  assert.deepEqual(f.warnings, []);
  await client.close();
});

test("several failing messages in one batch are all skipped after a single retry", async (t) => {
  const f = fixture(t);
  const client = f.start([
    writer(f.db, (body) => {
      if (body.startsWith("bad")) throw new Error(SECRET);
    }),
  ]);
  await f.poll(client);
  f.push(text(1, "bad1"), text(2, "bad2"), text(3, "bad3"), text(4, "ok"));
  await f.poll(client, 2);
  assert.equal(f.cursor(), 5);
  assert.deepEqual(f.tasks(), ["ok"]);
  await client.close();
});

test("a failing button is answered once so it stops spinning", async (t) => {
  const f = fixture(t);
  const client = f.start([
    receiver("app", {
      acceptCallback() {
        throw new Error(SECRET);
      },
    }),
  ]);
  await f.poll(client);
  f.push(tap(1, "x"), text(2, "/app"));
  await f.poll(client, 4);
  const answers = f.calls.filter(([m]) => m === "answerCallbackQuery").map(([, b]) => b);
  assert.deepEqual(answers, [{ callback_query_id: "cb-1", text: "处理出错，没有执行。请重试，或在本机查看。" }]);
  assert.deepEqual(f.sent(), [["11", "/app"]]);
  await client.close();
});

test("strangers and receive-only bots get no error reply", async (t) => {
  const f = fixture(t);
  const boom = writer(f.db, () => {
    throw new Error(SECRET);
  });
  const client = f.start([boom], false);
  await f.poll(client);
  f.push(text(1, "a", 33), text(2, "b"));
  await f.poll(client, 3);
  await client.close();
  assert.equal(f.warnings.length, 1, "陌生人的消息没有交给应用");
  const notifying = f.start([boom]);
  await f.poll(notifying, 2);
  assert.deepEqual(f.sent(), [], "打开通知后也不补发旧说明");
  await notifying.close();
});

test("a busy database keeps the whole batch until it recovers", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "aoa-busy-"));
  const path = join(dir, "other.db");
  const holder = new DatabaseSync(path);
  const waiter = new DatabaseSync(path);
  t.after(() => {
    holder.close();
    waiter.close();
    rmSync(dir, { recursive: true });
  });
  holder.exec("CREATE TABLE x(v); BEGIN IMMEDIATE");
  waiter.exec("PRAGMA busy_timeout=0");
  assert.throws(() => waiter.exec("INSERT INTO x VALUES(1)"), isTransientDbError);
  assert.throws(
    () => waiter.exec("INSERT INTO missing VALUES(1)"),
    (error) => !isTransientDbError(error),
  );

  const f = fixture(t);
  const client = f.start([writer(f.db, (body) => body === "b" && waiter.exec("INSERT INTO x VALUES(1)"))]);
  await f.poll(client);
  f.push(text(1, "a"), text(2, "b"), text(3, "c"));
  await f.poll(client, 5);
  assert.equal(f.cursor(), 0);
  assert.deepEqual(f.tasks(), []);
  assert.deepEqual(f.warnings, []);
  holder.exec("ROLLBACK");
  await f.poll(client, 3);
  assert.deepEqual(f.tasks(), ["a", "b", "c"]);
  assert.deepEqual(f.sent().map(([, body]) => body), ["ok a", "ok b", "ok c"]);
  await client.close();
});

test("losing the surrounding transaction never advances the cursor", async (t) => {
  const f = fixture(t);
  let broken = true;
  const client = f.start([
    writer(f.db, () => {
      if (!broken) return;
      f.db.exec("ROLLBACK");
      throw new Error("disk full");
    }),
  ]);
  await f.poll(client);
  f.push(text(1, "a"));
  await f.poll(client, 4);
  assert.equal(f.cursor(), 0);
  assert.deepEqual(f.tasks(), []);
  broken = false;
  await f.poll(client, 2);
  assert.deepEqual(f.tasks(), ["a"]);
  await client.close();
});

test("transaction reports the original error when SQLite already rolled back", (t) => {
  const { db } = fixture(t);
  const lost = () => {
    db.exec("ROLLBACK");
    throw new Error("original");
  };
  assert.throws(() => transaction(db, lost), /original/);
  assert.throws(() => transaction(db, () => transaction(db, lost)), /original/);
});

test("a failing new-topic button explains itself and offers a way back", (t) => {
  const { db } = fixture(t);
  installTelegramActionTables(db);
  let error = new Error(SECRET);
  const nav = createTelegramNav({
    db,
    openTask: () => ({ managed: true, kind: "reply", job: null, body: "" }),
    chat: {
      newTopic() {
        throw error;
      },
    } as unknown as RemoteChatBridge,
  });
  const press = () =>
    nav.handleCallback({ callbackId: "1", chat: "11", binding: "telegram:123:11", key: "k", manager: true, data: "nav:new" });
  const reply = decodeRichMessage(press()!.body)!;
  assert.equal(reply.text, "无法创建新话题，请在本机检查远程私聊。");
  assert.equal(reply.reply_markup!.inline_keyboard[0][0].callback_data, "nav:c:bot:thread");
  error = Object.assign(new Error("busy"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
  assert.throws(press, /busy/, "数据库忙时交给收件循环重试");
});
