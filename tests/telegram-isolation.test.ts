import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { parseTelegram } from "../channels/telegram/config.ts";
import { openTelegram, type OpenTelegramOptions, type Receiver } from "../channels/telegram/index.ts";
import { isTransientDbError, transaction } from "../runtime/db.ts";
import {
  consumeConfirmation,
  createConfirmation,
  createNavToken,
  decodeRichMessage,
  installTelegramActionTables,
  resolveNavToken,
} from "../runtime/telegram-actions.ts";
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
  const terminal = { warn: (text: string) => void warnings.push(text) };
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
    terminal,
    start: (receivers: Receiver[], notify = true, options: OpenTelegramOptions = {}) =>
      openTelegram(db, parseTelegram({ chatIds: ["11", "22"], interestChatId: "11", notify }), receivers, {
        warn: (text) => terminal.warn(text),
        ...options,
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
  assert.equal(f.warnings.length, 1);
  assert.match(f.warnings[0], /1.*Error/);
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

test("one app failing in any outbound hook leaves the other apps' messages flowing", async (t) => {
  for (const hook of ["finished", "scheduled", "processAsync", "message"] as const) {
    await t.test(hook, async (t) => {
      const f = fixture(t);
      const bad = receiver("bad", {
        accept: (input) => (input.text === "/bad" ? { managed: false, job: 1, kind: "reply", body: "bad" } : undefined),
        [hook]() {
          throw new Error(SECRET);
        },
      });
      const client = f.start([bad, receiver("ok")]);
      await f.poll(client);
      f.push(text(1, "/bad"), text(2, "/ok"));
      await f.poll(client, 5);
      assert.ok(f.sent().some(([, body]) => body === "/ok"));
      assert.equal(f.warnings.length, 1, f.warnings.join("\n"));
      assert.match(f.warnings[0], /bad/);
      assert.doesNotMatch(f.warnings[0], new RegExp(SECRET));
      await client.close();
    });
  }
});

test("an outbound failure warns again only after the app recovered", async (t) => {
  const f = fixture(t);
  let fail = true;
  const client = f.start([
    receiver("app", {
      scheduled() {
        f.db.exec("INSERT INTO tasks VALUES('half')");
        if (fail) throw new Error(SECRET);
        return [];
      },
    }),
  ]);
  await f.poll(client, 3);
  assert.equal(f.warnings.length, 1);
  assert.deepEqual(f.tasks(), [], "抛错前写入的数据要回滚");
  fail = false;
  await f.poll(client);
  fail = true;
  await f.poll(client, 3);
  assert.equal(f.warnings.length, 2);
  await client.close();
});

test("a message that cannot be rendered is tried three times and never advertised", async (t) => {
  const f = fixture(t);
  let renders = 0;
  let broken = true;
  const client = f.start([
    receiver("app", {
      message({ body, resend }) {
        if (!resend) renders++;
        if (!broken) return { text: body };
        throw new Error(SECRET);
      },
    }),
  ]);
  await f.poll(client);
  f.push(text(1, "/app"));
  await f.poll(client, 4);
  assert.equal(renders, 1, "没到重试时间不再生成");
  for (let i = 0; i < 4; i++) {
    f.db.exec("UPDATE telegram_events SET due=0");
    await f.poll(client);
  }
  assert.equal(renders, 3);
  assert.deepEqual({ ...f.db.prepare("SELECT state,attempts FROM telegram_events").get()! }, { state: "failed", attempts: 3 });
  await f.poll(client, 2);
  assert.deepEqual(f.sent(), []);
  assert.equal(f.warnings.length, 1);
  broken = false;
  assert.equal(client.enqueueResends("11").resent, 1);
  await f.poll(client);
  assert.deepEqual(f.sent(), [["11", "重发\n/app"]], "应用恢复后仍能取回原文");
  await client.close();
});

test("a busy database during sending consumes no attempt and sends once after it recovers", async (t) => {
  const f = fixture(t);
  let busy = true;
  const client = f.start([
    receiver("app", {
      message({ body }) {
        if (busy) throw Object.assign(new Error("busy"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
        return { text: body };
      },
    }),
  ]);
  await f.poll(client);
  f.push(text(1, "/app"));
  await f.poll(client, 5);
  assert.equal(f.db.prepare("SELECT attempts FROM telegram_events").get()!.attempts, 0);
  busy = false;
  await f.poll(client, 2);
  assert.deepEqual(f.sent(), [["11", "/app"]]);
  await client.close();
});

test("a terminal warning that throws does not stop polling", async (t) => {
  const f = fixture(t);
  const errors = t.mock.method(console, "error", () => {});
  f.terminal.warn = () => {
    throw new Error("界面已关闭");
  };
  const client = f.start([
    receiver("bad", {
      acceptCallback() {
        throw new Error(SECRET);
      },
      scheduled() {
        throw new Error(SECRET);
      },
    }),
    receiver("ok"),
  ]);
  await f.poll(client);
  f.push(tap(1, "x"));
  await f.poll(client, 3);
  f.push(text(2, "/ok"));
  await f.poll(client, 2);
  assert.equal(f.calls.filter(([m]) => m === "answerCallbackQuery").length, 1);
  assert.deepEqual(f.sent(), [["11", "/ok"]]);
  assert.equal(errors.mock.callCount(), 2);
  await client.close();
});

test("closing while an app is working is not reported as its fault", async (t) => {
  const f = fixture(t);
  let started!: () => void;
  const working = new Promise<void>((resolve) => (started = resolve));
  const client = f.start([
    receiver("app", {
      processAsync: (signal) =>
        new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          started();
        }),
    }),
  ]);
  client.poll();
  await working;
  await client.close();
  assert.deepEqual(f.warnings, []);
});

test("an over-long message is cut and drops entities that no longer fit", async (t) => {
  const f = fixture(t);
  const inside = { type: "bold", offset: 0, length: 5 };
  const client = f.start([
    receiver("app", {
      message: () => ({ text: "长".repeat(5000), entities: [inside, { type: "bold", offset: 3990, length: 100 }] }),
    }),
  ]);
  await f.poll(client);
  f.push(text(1, "/app"));
  await f.poll(client, 2);
  const [, body] = f.calls.find(([m]) => m === "sendMessage")!;
  assert.equal(body.text.length, 4000);
  assert.deepEqual(body.entities, [inside]);
  await client.close();
});

test("resend skips replies that cannot be rendered, however many are ahead", async (t) => {
  let online = false;
  const f = fixture(t, (method) => (method === "sendMessage" && !online ? { ok: false, error_code: 400 } : undefined));
  let broken = false;
  const client = f.start([
    receiver("app", {
      message({ body }) {
        if (broken && body !== "/app good") throw new Error(SECRET);
        return { text: body };
      },
    }),
  ]);
  await f.poll(client);
  for (let i = 1; i <= 5; i++) f.push(text(i, `/app bad${i}`));
  f.push(text(6, "/app good"));
  for (let i = 0; i < 5; i++) {
    await f.poll(client);
    f.db.exec("UPDATE telegram_events SET due=0");
  }
  broken = true;
  online = true;
  assert.equal(client.enqueueResends("11").resent, 1);
  await f.poll(client);
  assert.ok(f.sent().some(([, body]) => body === "重发\n/app good"));
  broken = false;
  assert.equal(client.enqueueResends("11").resent, 5, "应用恢复后仍能取回");
  await client.close();
});

test("a delivered message leaves no text behind, an undelivered one can still be resent", async (t) => {
  let answer: object | undefined;
  const f = fixture(t, (method) => (method === "sendMessage" ? answer : undefined));
  const client = f.start([receiver("app")]);
  const rows = () => f.db.prepare("SELECT state,body FROM telegram_events ORDER BY rowid").all().map((r) => [r.state, r.body]);
  await f.poll(client);
  f.push(text(1, "/app 已送达"));
  await f.poll(client);
  assert.deepEqual(rows(), [["sent", ""]]);
  answer = { ok: false, error_code: 400 };
  f.push(text(2, "/app 被拒绝"));
  await f.poll(client);
  assert.deepEqual(rows()[1], ["pending", "/app 被拒绝"]);
  for (let i = 0; i < 2; i++) {
    f.db.exec("UPDATE telegram_events SET due=0");
    await f.poll(client);
  }
  assert.deepEqual(rows()[1], ["failed", "/app 被拒绝"]);
  answer = undefined;
  client.enqueueResends("11");
  await f.poll(client);
  assert.ok(f.sent().some(([, body]) => body === "重发\n/app 被拒绝"));
  await client.close();
});

test("starting on an old database clears text that was already delivered and sends nothing", async (t) => {
  const f = fixture(t);
  await f.start([receiver("app")]).close();
  const add = f.db.prepare(
    "INSERT INTO telegram_events(event,app,bot,chat,managed,kind,body,state,track_unknown,unknown_notified) VALUES(?,'app','123','11',0,'receipt',?,?,1,1)",
  );
  for (const state of ["sent", "failed", "sending"]) add.run(state, "正文 " + state, state);
  for (let i = 0; i < 2; i++) {
    const client = f.start([receiver("app")]);
    await f.poll(client, 2);
    await client.close();
  }
  assert.deepEqual(
    f.db.prepare("SELECT state,body FROM telegram_events ORDER BY rowid").all().map((r) => [r.state, r.body]),
    [["sent", ""], ["failed", "正文 failed"], ["sending", "正文 sending"]],
  );
  assert.deepEqual(f.sent(), []);
});

test("expired button numbers are deleted when a new one is made, live ones stay", (t) => {
  const { db } = fixture(t);
  installTelegramActionTables(db);
  const base = { bot: "123", chat: "11" };
  const nav = (target: string, now: number) => createNavToken(db, { ...base, kind: "mem", target, ttlMs: 100, now });
  const ask = (label: string, now: number) =>
    createConfirmation(db, {
      ...base,
      chat: label,
      kind: "confirm",
      payload: { actionId: "a", args: "", canonicalSlash: "/a", label, source: "nl-rule" },
      ttlMs: 100,
      now,
    });
  nav("旧", 0);
  const live = nav("还有效", 50);
  nav("新", 100);
  assert.deepEqual(db.prepare("SELECT target FROM telegram_nav_tokens ORDER BY created").all().map((r) => r.target), ["还有效", "新"]);
  assert.equal(resolveNavToken(db, { ...base, token: live, now: 100 })?.target, "还有效");

  const old = ask("甲", 0);
  const good = ask("乙", 50);
  ask("丙", 100);
  assert.deepEqual(db.prepare("SELECT chat FROM telegram_confirmations ORDER BY created").all().map((r) => r.chat), ["乙", "丙"]);
  assert.equal(consumeConfirmation(db, { bot: "123", chat: "甲", token: old, now: 100 }), undefined);
  assert.equal(consumeConfirmation(db, { bot: "123", chat: "乙", token: good, now: 100 })?.token, good);
  assert.equal(consumeConfirmation(db, { bot: "123", chat: "乙", token: good, now: 100 }), undefined);
});

test("a failed menu sync is retried with growing pauses and stops once it worked", async (t) => {
  let answer: object = { ok: false, error_code: 429, parameters: { retry_after: 90 } };
  const f = fixture(t, (method) => (method === "setMyCommands" ? answer : undefined));
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const client = f.start([receiver("app")], true, { syncMenu: true, menuCommands: [{ command: "help", description: "h" }] });
  const syncs = () => f.calls.filter(([m]) => m === "setMyCommands").length;
  const after = async (seconds: number) => {
    t.mock.timers.setTime(Date.now() + seconds * 1000);
    await f.poll(client);
  };
  await f.poll(client, 3);
  assert.equal(syncs(), 1);
  await after(89);
  assert.equal(syncs(), 1, "Telegram 要求等 90 秒");
  answer = { ok: false };
  await after(1);
  assert.equal(syncs(), 2);
  await after(119);
  assert.equal(syncs(), 2);
  await after(1);
  assert.equal(syncs(), 3);
  for (let i = 0; i < 8; i++) await after(3600);
  assert.equal(syncs(), 11, "间隔最长一小时");
  answer = { ok: true };
  f.push(text(1, "/app"));
  await after(3600);
  assert.equal(syncs(), 12);
  assert.deepEqual(f.sent(), [["11", "/app"]]);
  await after(7200);
  assert.equal(syncs(), 12);
  await client.close();
});

test("messages still flow in the round where the menu sync breaks off, and the sync is tried again", async (t) => {
  let broken = true;
  const f = fixture(t, (method) => {
    if (method === "setMyCommands" && broken) throw new Error("socket hang up");
    return undefined;
  });
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const client = f.start([receiver("app")], true, { syncMenu: true, menuCommands: [{ command: "help", description: "h" }] });
  const syncs = () => f.calls.filter(([m]) => m === "setMyCommands").length;
  await f.poll(client);
  f.push(text(1, "/app 一"));
  t.mock.timers.setTime(Date.now() + 60_000);
  await f.poll(client);
  assert.equal(syncs(), 2);
  assert.deepEqual(f.sent(), [["11", "/app 一"]]);
  broken = false;
  t.mock.timers.setTime(Date.now() + 120_000);
  await f.poll(client);
  t.mock.timers.setTime(Date.now() + 7_200_000);
  await f.poll(client);
  assert.equal(syncs(), 3);
  await client.close();
});

test("the menu is left alone when syncing is off", async (t) => {
  const f = fixture(t);
  const client = f.start([receiver("app")], true, { syncMenu: false, menuCommands: [{ command: "help", description: "h" }] });
  await f.poll(client, 3);
  assert.ok(!f.calls.some(([m]) => m === "setMyCommands"));
  await client.close();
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
