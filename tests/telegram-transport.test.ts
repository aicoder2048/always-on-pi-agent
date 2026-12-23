import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { parseTelegram } from "../channels/telegram/config.ts";
import { openTelegram, type Receiver } from "../channels/telegram/index.ts";

const settings = { chatIds: ["11", "22"], interestChatId: "11", notify: true };

function message(id: number, text: string, chat = 11) {
  return { message_id: id, text, chat: { id: chat, type: "private" }, from: { id: chat, is_bot: false } };
}

function fixture(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  const previous = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = "123:fake";
  t.after(() => {
    db.close();
    if (previous === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = previous;
  });
  let counter = 0;
  let updates: unknown[] = [];
  const offsets: number[] = [];
  const sent: { chat_id: string; text: string }[] = [];
  const behavior = { send: async (_signal: AbortSignal) => Response.json({ ok: true }) };
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(init.redirect, "error");
    const body = JSON.parse(String(init.body));
    if (url.endsWith("/getUpdates")) {
      offsets.push(body.offset);
      return Response.json({ ok: true, result: updates });
    }
    assert.ok(url.endsWith("/sendMessage"));
    sent.push(body);
    return behavior.send(init.signal!);
  });
  function start(receivers: Receiver[], config: unknown = settings) {
    return openTelegram(db, parseTelegram(config), receivers);
  }
  async function poll(client: ReturnType<typeof start>, ...batch: unknown[]) {
    updates = batch.map((message) => ({ update_id: ++counter, message }));
    client.poll();
    client.poll();
    await client.idle();
  }
  return { db, offsets, sent, behavior, start, poll };
}

function receiver(app: string, hooks: Partial<Receiver> = {}): Receiver {
  return {
    app,
    accept: (input) => input.text === `/${app}` ? { managed: false, job: 1, kind: "reply", body: app } : undefined,
    finished: () => true,
    scheduled: () => [],
    message: ({ kind, job, body }) => ({ text: kind === "done" ? `${app} done ${job}` : body }),
    ...hooks,
  };
}

test("one bot polls ordered receivers and scopes completions by app, bot and chat", async (t) => {
  const { db, offsets, sent, start, poll } = fixture(t);
  const attempts: string[] = [];
  const first = receiver("first", {
    accept(input) {
      attempts.push(`first:${input.text}`);
      if (input.text === "/shared" || input.text === "/first")
        return { managed: false, job: 1, kind: "reply", body: "first" };
    },
  });
  const second = receiver("second", {
    accept(input) {
      attempts.push(`second:${input.text}`);
      if (input.text === "/shared" || input.text === "/second")
        return { managed: false, job: 1, kind: "reply", body: "second" };
    },
  });
  const client = start([first, second]);
  await poll(client, message(1, "/first"));
  await poll(client, message(2, "/shared"), message(3, "/second"), message(4, "/first", 22), message(5, "/first", 33));
  await poll(client);
  assert.deepEqual(offsets, [-1, 2, 6]);
  assert.deepEqual(attempts, ["first:/shared", "first:/second", "second:/second", "first:/first"]);
  assert.deepEqual(sent.map(({ chat_id, text }) => [chat_id, text]), [
    ["11", "first"], ["11", "second"], ["22", "first"],
    ["11", "first done 1"], ["22", "first done 1"], ["11", "second done 1"],
  ]);
  await client.close();
  process.env.TELEGRAM_BOT_TOKEN = "456:fake";
  const other = start([first, second]);
  await poll(other);
  await poll(other, message(1, "/first"));
  await poll(other);
  assert.equal(db.prepare("SELECT count(*) n FROM telegram_events WHERE kind='done'").get()!.n, 4);
  assert.deepEqual(sent.slice(-2).map(({ text }) => text), ["first", "first done 1"]);
  await other.close();
});

test("duplicate receiver owners fail before channel data changes", (t) => {
  const { db, start } = fixture(t);
  assert.throws(() => start([receiver("same"), receiver("same")]), /接收器重复/);
  assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='table'").get()!.n, 0);
});

test("migration preserves legacy cursor, event identity, unknown sends and retry state without replay", async (t) => {
  const { db, start, poll, offsets, sent } = fixture(t);
  db.exec(`
    CREATE TABLE news_telegram_offsets(bot TEXT PRIMARY KEY, cursor INTEGER NOT NULL);
    INSERT INTO news_telegram_offsets VALUES('123',40),('456',78);
    CREATE TABLE news_telegram(
      event TEXT PRIMARY KEY, bot TEXT NOT NULL, chat TEXT NOT NULL, managed INTEGER NOT NULL,
      job INTEGER, kind TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX telegram_pending ON news_telegram(bot,state,due);
    CREATE UNIQUE INDEX telegram_notice ON news_telegram(job,kind) WHERE job IS NOT NULL;
    INSERT INTO news_telegram VALUES('telegram:123:11:1','123','11',0,1,'reply','', 'sent',1,0);
    INSERT INTO news_telegram VALUES('done:1','123','11',0,1,'done','', 'sending',2,123);
    INSERT INTO news_telegram VALUES('stale','123','11',1,NULL,'reply','old', 'pending',0,0);
    INSERT INTO news_telegram VALUES('later','123','11',0,2,'reply','later', 'pending',2,9007199254740991);
  `);
  const calls: string[] = [];
  const news = receiver("news", { accept(input) { calls.push(input.text); return undefined; } });
  const client = start([news]);
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => r.name), ["telegram_events", "telegram_offsets"]);
  assert.equal(db.prepare("SELECT cursor FROM telegram_offsets WHERE bot='456'").get()!.cursor, 78);
  const migrated = db.prepare("SELECT app,state,attempts,due FROM telegram_events WHERE event='done:1'").get()!;
  assert.deepEqual({ ...migrated }, { app: "news", state: "sending", attempts: 2, due: 123 });
  assert.equal(db.prepare("SELECT state FROM telegram_events WHERE event='stale'").get()!.state, "silent");
  await poll(client);
  await poll(client, message(1, "/news"));
  assert.deepEqual(calls, []);
  assert.deepEqual(offsets, [40, 0]);
  assert.equal(sent.length, 0);
  assert.match(client.status(), /1 条投递失败或结果未知/);
  await client.close();
  const next = start([news]);
  await poll(next);
  assert.equal(sent.length, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM telegram_events").get()!.n, 4);
  await next.close();
});

test("migration preserves explicit legacy ownership and omitted routes keep their pending events", async (t) => {
  const { db, start, poll, sent } = fixture(t);
  db.exec(`
    CREATE TABLE news_telegram(
      event TEXT PRIMARY KEY, app TEXT NOT NULL DEFAULT 'news', bot TEXT NOT NULL, chat TEXT NOT NULL, managed INTEGER NOT NULL,
      job INTEGER, kind TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO news_telegram(event,app,bot,chat,managed,kind,body) VALUES('disabled-stale','disabled','123','11',1,'reply','old');
    INSERT INTO news_telegram(event,app,bot,chat,managed,job,kind,body) VALUES
      ('disabled-job','disabled','123','11',1,1,'reply','disabled'),
      ('wrong-bot','active','456','11',0,1,'reply','bot'),
      ('wrong-chat','active','123','33',0,2,'reply','chat'),
      ('wrong-manager','active','123','22',1,3,'reply','manager');
  `);
  const active = receiver("active", { message() { throw new Error("unexpected delivery"); } });
  const client = start([active]);
  await poll(client);
  assert.equal(db.prepare("SELECT count(*) n FROM telegram_events WHERE state='pending'").get()!.n, 5);
  assert.equal(sent.length, 0);
  assert.match(client.status(), /收件与回执已开启/);
  assert.equal(db.prepare("SELECT app FROM telegram_events WHERE event='disabled-stale'").get()!.app, "disabled");
  await client.close();
  const next = start([receiver("disabled")]);
  await poll(next);
  assert.equal(db.prepare("SELECT state FROM telegram_events WHERE event='disabled-stale'").get()!.state, "silent");
  assert.deepEqual(sent.map(({ text }) => text), ["disabled"]);
  await next.close();
});

test("a cursor migration failure rolls back the legacy event migration", (t) => {
  const { db, start } = fixture(t);
  db.exec(`
    CREATE TABLE telegram_offsets(bot TEXT PRIMARY KEY,cursor INTEGER NOT NULL);
    INSERT INTO telegram_offsets VALUES('123',90);
    CREATE TABLE news_telegram_offsets(bot TEXT PRIMARY KEY,cursor INTEGER NOT NULL);
    INSERT INTO news_telegram_offsets VALUES('123',40);
    CREATE TABLE news_telegram(
      event TEXT PRIMARY KEY, bot TEXT NOT NULL, chat TEXT NOT NULL, managed INTEGER NOT NULL,
      job INTEGER, kind TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO news_telegram(event,bot,chat,managed,kind,body) VALUES('old','123','11',0,'reply','keep');
  `);
  assert.throws(() => start([receiver("news")]));
  assert.equal(db.prepare("SELECT cursor FROM telegram_offsets").get()!.cursor, 90);
  assert.equal(db.prepare("SELECT cursor FROM news_telegram_offsets").get()!.cursor, 40);
  assert.equal(db.prepare("SELECT body FROM news_telegram").get()!.body, "keep");
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='telegram_events'").get(), undefined);
});

test("receive and cursor changes roll back together when a receiver fails", async (t) => {
  const { db, start, poll, offsets, sent } = fixture(t);
  db.exec("CREATE TABLE tasks(app TEXT, body TEXT)");
  let fail = true;
  const first = receiver("first", {
    accept(input) {
      if (input.text !== "/first") return;
      db.prepare("INSERT INTO tasks VALUES('first',?)").run(input.text);
      return { managed: false, job: 1, kind: "reply", body: "first" };
    },
  });
  const second = receiver("second", {
    accept() {
      if (fail) throw new Error("receiver failed");
      return undefined;
    },
  });
  const client = start([first, second]);
  await poll(client);
  await poll(client, message(1, "/first"), message(2, "/second"));
  assert.equal(db.prepare("SELECT count(*) n FROM tasks").get()!.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM telegram_events").get()!.n, 0);
  fail = false;
  await poll(client, message(1, "/first"), message(2, "/second"));
  assert.equal(db.prepare("SELECT count(*) n FROM tasks").get()!.n, 1);
  assert.deepEqual(offsets, [-1, 0, 0]);
  assert.equal(sent.length, 1);
  await client.close();
});

test("scheduled results and private site access are scoped to receiver and authorized manager", async (t) => {
  const { db, start, poll, sent } = fixture(t);
  const site = "mac.private.ts.net";
  const bindings: string[] = [];
  const scheduled = (binding: string) => {
    bindings.push(binding);
    return [1];
  };
  const first = receiver("first", {
    origin: () => "https://" + site,
    scheduled,
    message({ kind, manager, site }) {
      assert.equal(kind, "done");
      assert.equal(manager, true);
      return { text: site ?? "missing site" };
    },
  });
  const second = receiver("second", {
    scheduled,
    message({ manager, site }) {
      assert.equal(manager, true);
      assert.equal(site, undefined);
      return { text: "second done" };
    },
  });
  const client = start([first, second], { ...settings, tailscaleReports: site });
  await poll(client);
  assert.deepEqual(bindings, ["telegram:123:11", "telegram:123:11"]);
  assert.deepEqual(sent.map(({ chat_id, text }) => [chat_id, text]), [
    ["11", "https://" + site], ["11", "second done"],
  ]);
  assert.match(client.status(), /私有网页已连接/);
  await poll(client);
  assert.equal(sent.length, 2);
  await client.close();
  const noNotify = start([first, second], { ...settings, notify: false });
  const calls = bindings.length;
  await poll(noNotify);
  assert.equal(bindings.length, calls);
  assert.equal(db.prepare("SELECT count(*) n FROM telegram_events").get()!.n, 2);
  await noNotify.close();
});

test("a receiver cannot create a managed reply for an ordinary chat", async (t) => {
  const { db, start, poll, sent, offsets } = fixture(t);
  db.exec("CREATE TABLE tasks(id INTEGER PRIMARY KEY)");
  const route = receiver("app", {
    accept() {
      db.exec("INSERT INTO tasks DEFAULT VALUES");
      return { managed: true, job: 1, kind: "reply", body: "secret" };
    },
  });
  const client = start([route]);
  await poll(client);
  await poll(client, message(1, "/app", 22));
  assert.equal(db.prepare("SELECT count(*) n FROM tasks").get()!.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM telegram_events").get()!.n, 0);
  assert.equal(sent.length, 0);
  await poll(client, message(2, "/app"));
  assert.deepEqual(offsets, [-1, 0, 0]);
  assert.deepEqual(sent.map(({ text }) => text), ["secret"]);
  await client.close();
});

test("rejected sends retry, closing during a send leaves its result unknown and prevents replay", async (t) => {
  const { db, start, poll, sent, behavior } = fixture(t);
  const route = receiver("app", { finished: () => false });
  const client = start([route]);
  await poll(client);
  behavior.send = async () => Response.json({ ok: false, error_code: 429, parameters: { retry_after: 60 } });
  await poll(client, message(1, "/app"));
  await poll(client);
  assert.equal(sent.length, 1);
  db.exec("UPDATE telegram_events SET due=0");
  let begin!: () => void;
  const started = new Promise<void>((resolve) => { begin = resolve; });
  behavior.send = (signal) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(new Error("123:fake")), { once: true });
    begin();
  });
  client.poll();
  await started;
  await client.close();
  assert.equal(db.prepare("SELECT state FROM telegram_events").get()!.state, "sending");
  client.poll();
  await client.idle();
  assert.doesNotMatch(client.status(), /123:fake/);
  const next = start([route]);
  await poll(next);
  assert.equal(sent.length, 2);
  assert.match(next.status(), /1 条投递失败或结果未知/);
  await next.close();
});

test("callback_query auth, answerCallbackQuery, cross-app reply routing and opt-in setMyCommands", async (t) => {
  const db = new DatabaseSync(":memory:");
  const previous = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = "123:fake";
  t.after(() => {
    db.close();
    if (previous === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = previous;
  });
  let counter = 0;
  let updates: unknown[] = [];
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const method = url.split("/").pop()!;
    const body = JSON.parse(String(init.body));
    calls.push({ method, body });
    if (method === "getUpdates") return Response.json({ ok: true, result: updates.splice(0) });
    return Response.json({ ok: true, result: true });
  });

  const target = receiver("target", {
    accept: () => undefined,
    finished: (job) => job === 7,
    message: ({ kind, job, body }) => ({ text: kind === "done" ? `target done ${job}` : body }),
  });
  const router = receiver("router", {
    accept: () => undefined,
    acceptCallback(cb) {
      if (cb.data === "go")
        return { app: "target", managed: true, job: 7, kind: "reply", body: "routed", toast: "ok" };
    },
    finished: () => false,
  });

  const client = openTelegram(db, parseTelegram(settings), [router, target], {
    syncMenu: true,
    menuCommands: [{ command: "help", description: "帮助" }],
  });

  // Initial watermark poll triggers one-time setMyCommands
  client.poll();
  await client.idle();
  assert.equal(calls.filter((c) => c.method === "setMyCommands").length, 1);

  // Deliver callback_query -> routes job #7 under app='target', acks callback, then queues target completion
  updates = [
    {
      update_id: ++counter,
      callback_query: {
        id: "cb-1",
        from: { id: 11, is_bot: false },
        message: { message_id: 1, chat: { id: 11, type: "private" } },
        data: "go",
      },
    },
  ];
  client.poll();
  await client.idle();
  client.poll();
  await client.idle();

  assert.equal(calls.filter((c) => c.method === "setMyCommands").length, 1);
  assert.deepEqual(
    calls.filter((c) => c.method === "answerCallbackQuery").map((c) => c.body),
    [{ callback_query_id: "cb-1", text: "ok" }],
  );
  assert.deepEqual(
    calls.filter((c) => c.method === "sendMessage").map((c) => c.body.text),
    ["routed", "target done 7"],
  );
  await client.close();
});

test("ack reply uses best-effort reaction + typing without noisy text bubble, still delivers done, and respects notify=false", async (t) => {
  const db = new DatabaseSync(":memory:");
  const previous = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = "123:fake";
  t.after(() => {
    db.close();
    if (previous === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = previous;
  });
  let counter = 0;
  let updates: unknown[] = [];
  let reactionShouldFail = false;
  let ready = false;
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const method = url.split("/").pop()!;
    const body = JSON.parse(String(init.body));
    calls.push({ method, body });
    if (method === "getUpdates") return Response.json({ ok: true, result: updates.splice(0) });
    if ((method === "setMessageReaction" || method === "sendChatAction") && reactionShouldFail) {
      throw new Error("telegram rejected reaction");
    }
    return Response.json({ ok: true, result: true });
  });

  const chatReceiver: Receiver = {
    app: "core",
    accept(input) {
      return { managed: true, job: input.messageId ?? 1, kind: "ack", body: "", react: "👀", typing: true };
    },
    finished: () => ready,
    scheduled: () => [],
    message: ({ kind, job }) => (kind === "done" ? { text: `final reply #${job}` } : false),
  };

  // 1. Normal notify=true flow: reaction + typing, zero sendMessage while in-flight, real reply once done
  const client = openTelegram(db, parseTelegram(settings), [chatReceiver]);
  client.poll();
  await client.idle();

  updates = [{ update_id: ++counter, message: message(10, "hi") }];
  client.poll();
  await client.idle();

  assert.deepEqual(
    calls.filter((c) => c.method === "setMessageReaction").map((c) => c.body),
    [{ chat_id: "11", message_id: 10, reaction: [{ type: "emoji", emoji: "👀" }] }],
  );
  assert.deepEqual(
    calls.filter((c) => c.method === "sendChatAction").map((c) => c.body),
    [{ chat_id: "11", action: "typing" }],
  );
  assert.equal(calls.filter((c) => c.method === "sendMessage").length, 0);

  // Even if reaction/typing fails on another message, delivery stays completely healthy
  reactionShouldFail = true;
  updates = [{ update_id: ++counter, message: message(11, "second") }];
  client.poll();
  await client.idle();
  assert.equal(calls.filter((c) => c.method === "sendMessage").length, 0);

  ready = true;
  client.poll();
  await client.idle();
  assert.deepEqual(
    calls.filter((c) => c.method === "sendMessage").map((c) => c.body.text),
    ["final reply #10", "final reply #11"],
  );
  await client.close();

  // 2. notify=false: ack is stored silent, no reaction/typing sent, and enabling notify later won't replay done
  reactionShouldFail = false;
  calls.length = 0;
  const silentClient = openTelegram(db, parseTelegram({ chatIds: ["11"], notify: false }), [chatReceiver]);
  updates = [{ update_id: ++counter, message: message(12, "quiet") }];
  silentClient.poll();
  await silentClient.idle();
  assert.equal(calls.filter((c) => c.method === "setMessageReaction").length, 0);
  assert.equal(calls.filter((c) => c.method === "sendChatAction").length, 0);
  assert.equal(calls.filter((c) => c.method === "sendMessage").length, 0);
  await silentClient.close();

  const resumed = openTelegram(db, parseTelegram(settings), [chatReceiver]);
  resumed.poll();
  await resumed.idle();
  assert.equal(calls.filter((c) => c.method === "sendMessage").length, 0);
  await resumed.close();
});

test("entities 被 Telegram 400 明确拒绝时去掉 entities 重试一次；超时或未知结果不重试", async (t) => {
  const db = new DatabaseSync(":memory:");
  const previous = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = "123:fake";
  t.after(() => {
    db.close();
    if (previous === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = previous;
  });

  let counter = 0;
  let updates: unknown[] = [];
  let mode: "reject400" | "timeout" = "reject400";
  const sendCalls: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const method = url.split("/").pop()!;
    const body = JSON.parse(String(init.body));
    if (method === "getUpdates") return Response.json({ ok: true, result: updates.splice(0) });
    if (method === "sendMessage") {
      sendCalls.push(body);
      if (mode === "reject400" && body.entities) {
        return Response.json({ ok: false, error_code: 400, description: "Bad Request: can't parse entities" });
      }
      if (mode === "timeout") {
        throw new Error("request timeout");
      }
      return Response.json({ ok: true, result: true });
    }
    return Response.json({ ok: true, result: true });
  });

  const receiver: Receiver = {
    app: "core",
    accept: (input) => ({ managed: true, job: input.messageId ?? 1, kind: "reply", body: "hello" }),
    finished: () => false,
    scheduled: () => [],
    message: ({ kind, body }) =>
      kind === "reply" ? { text: body, entities: [{ type: "bold", offset: 0, length: body.length }] } : false,
  };

  const client = openTelegram(db, parseTelegram(settings), [receiver]);
  client.poll();
  await client.idle();

  // Case 1: HTTP 400 with entities -> retries once without entities and succeeds
  updates = [{ update_id: ++counter, message: message(20, "first") }];
  client.poll();
  await client.idle();
  assert.equal(sendCalls.length, 2);
  assert.ok(Array.isArray(sendCalls[0].entities));
  assert.equal("entities" in sendCalls[1], false);
  assert.equal(sendCalls[1].text, "hello");
  assert.equal(
    db.prepare("SELECT state FROM telegram_events WHERE job=20 AND kind='reply'").get()?.state,
    "sent",
  );

  // Case 2: Timeout/network error with entities -> does NOT retry, stays unknown ('sending')
  sendCalls.length = 0;
  mode = "timeout";
  updates = [{ update_id: ++counter, message: message(21, "second") }];
  client.poll();
  await client.idle();
  assert.equal(sendCalls.length, 1);
  assert.equal(
    db.prepare("SELECT state FROM telegram_events WHERE job=21 AND kind='reply'").get()?.state,
    "sending",
  );

  // Subsequent poll must not replay unknown send
  client.poll();
  await client.idle();
  assert.equal(sendCalls.length, 1);

  await client.close();
});
