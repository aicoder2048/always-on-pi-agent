import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { parseTelegram } from "../channels/telegram/config.ts";
import { openTelegram, type Receiver } from "../channels/telegram/index.ts";
import { start as startMeds, tasks as medsTasks } from "../apps/meds/index.ts";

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
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => r.name), ["telegram_events", "telegram_offsets", "telegram_resends"]);
  assert.equal(db.prepare("SELECT cursor FROM telegram_offsets WHERE bot='456'").get()!.cursor, 78);
  const migrated = db.prepare("SELECT app,state,attempts,due FROM telegram_events WHERE event='done:1'").get()!;
  assert.deepEqual({ ...migrated }, { app: "news", state: "sending", attempts: 2, due: 123 });
  assert.equal(db.prepare("SELECT state FROM telegram_events WHERE event='stale'").get()!.state, "silent");
  await poll(client);
  await poll(client, message(1, "/news"));
  assert.deepEqual(calls, []);
  assert.deepEqual(offsets, [40, 0]);
  assert.equal(sent.length, 0);
  assert.doesNotMatch(client.status(), /投递失败或结果未知/);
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
  assert.equal(db.prepare("SELECT max(attempts) n FROM telegram_events").get()!.n, 0);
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
  const route = receiver("app", {
    accept: (input) => (input.text === "/app" ? { managed: false, job: input.messageId ?? null, kind: "reply", body: "app" } : undefined),
    finished: () => false,
  });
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
  behavior.send = async () => Response.json({ ok: true });
  const next = start([route]);
  await poll(next);
  assert.equal(sent.filter((s) => s.text === "app").length, 2);
  assert.equal(sent.filter((s) => s.text === "有 1 条回复可能没送到。发 /bot resend 重看。").length, 1);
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

  // Subsequent poll must not replay unknown send; emits one recovery notice after Telegram recovers
  client.poll();
  await client.idle();
  assert.equal(sendCalls.length, 2);
  assert.equal(sendCalls[0].text, "hello");
  assert.equal(sendCalls[1].text, "有 1 条回复可能没送到。发 /bot resend 重看。");

  // Third poll does not emit duplicate notice
  client.poll();
  await client.idle();
  assert.equal(sendCalls.length, 2);

  await client.close();
});

test("S5: pre-connection errors auto-retry and deliver exactly once with no unknown notice", async (t) => {
  const { db, start, poll, sent, behavior } = fixture(t);
  const warnings: string[] = [];
  const route = receiver("app", {
    accept: (input) => (input.text === "/app" ? { managed: false, job: input.messageId ?? null, kind: "reply", body: "app" } : undefined),
    finished: () => false,
  });
  const client = openTelegram(db, parseTelegram(settings), [route], { warn: (m) => warnings.push(m) });
  await poll(client);

  const codes = [
    "ENOTFOUND",
    "EAI_AGAIN",
    "ECONNREFUSED",
    "ENETUNREACH",
    "EHOSTUNREACH",
    "UND_ERR_CONNECT_TIMEOUT",
  ];
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i];
    const useCause = i % 2 === 1;
    let failedOnce = false;
    behavior.send = async () => {
      if (!failedOnce) {
        failedOnce = true;
        const err = Object.assign(new Error(`connect failed https://api.telegram.org/bot123:fake/${code}`), useCause ? { cause: { code } } : { code });
        throw err;
      }
      return Response.json({ ok: true });
    };
    await poll(client, message(100 + i, "/app"));
    const row = db.prepare("SELECT state, error_kind, error_at FROM telegram_events ORDER BY rowid DESC LIMIT 1").get()!;
    assert.equal(row.state, "pending");
    assert.equal(row.error_kind, "connect");
    assert.equal(typeof row.error_at, "number");
    db.exec("UPDATE telegram_events SET due=0");
    await poll(client);
    const done = db.prepare("SELECT state FROM telegram_events ORDER BY rowid DESC LIMIT 1").get()!;
    assert.equal(done.state, "sent");
  }
  // Each of the 6 connect errors retried once (12 fetch attempts, 6 rows sent, 0 recovery notices)
  assert.equal(sent.length, codes.length * 2);
  assert.equal(db.prepare("SELECT count(*) n FROM telegram_events WHERE state='sent'").get()!.n, codes.length);
  assert.equal(db.prepare("SELECT count(*) n FROM telegram_events WHERE kind='notice'").get()!.n, 0);
  assert.ok(sent.every((s) => s.text === "app"));
  assert.equal(warnings.length, 0);
  await client.close();
});

test("S5: unknown errors (timeout, ECONNRESET, bad JSON, unclassified) never auto-retry, merge notice, and never notify on failed notice", async (t) => {
  const { db, start, poll, sent, behavior } = fixture(t);
  const warnings: string[] = [];
  const route = receiver("app", {
    accept: (input) =>
      input.text.startsWith("/app")
        ? { managed: false, job: input.messageId ?? null, kind: "reply", body: `secret-body-${input.messageId}` }
        : undefined,
    finished: () => false,
  });
  const client = openTelegram(db, parseTelegram(settings), [route], { warn: (m) => warnings.push(m) });
  await poll(client);

  let mode: "fail" | "unknown" | "ok" = "fail";
  let seq = 0;
  behavior.send = async () => {
    seq++;
    if (mode === "ok") return Response.json({ ok: true });
    if (seq <= 2) {
      const err = new Error("timed out calling https://api.telegram.org/bot123:fake/sendMessage");
      err.name = "TimeoutError";
      throw err;
    }
    if (seq === 3) {
      throw Object.assign(new Error("socket hang up"), { cause: { code: "ECONNRESET" } });
    }
    if (seq === 4) {
      return new Response("not-json-at-all", { status: 200, headers: { "Content-Type": "application/json" } });
    }
    throw new Error("mystery 123:fake secret-body-5");
  };

  await poll(
    client,
    message(1, "/app"),
    message(2, "/app"),
    message(3, "/app"),
    message(4, "/app"),
    message(5, "/app"),
  );
  const beforeRecover = db.prepare("SELECT event, state, error_kind, error_at FROM telegram_events WHERE kind='reply' ORDER BY rowid").all();
  assert.equal(beforeRecover.length, 5);
  assert.ok(beforeRecover.every((r) => r.state === "sending" && typeof r.error_at === "number"));
  // Privacy: error_kind must only be short category
  for (const r of beforeRecover) {
    assert.match(String(r.error_kind), /^(timeout|connect|bad_response|interrupted|unknown)$/);
  }
  assert.equal(beforeRecover[0].error_kind, "timeout");
  assert.equal(beforeRecover[1].error_kind, "timeout");
  assert.equal(beforeRecover[2].error_kind, "unknown");
  assert.equal(beforeRecover[3].error_kind, "bad_response");
  assert.equal(beforeRecover[4].error_kind, "unknown");

  // Now recover: notice should be merged for all 5 unknown rows (not 5 separate notices)
  mode = "ok";
  sent.length = 0;
  await poll(client);
  assert.deepEqual(sent.map((s) => s.text), ["有 5 条回复可能没送到。发 /bot resend 重看。"]);
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0], /123:fake|api\.telegram\.org|secret-body/);

  // Even if a notice itself times out, it MUST NOT trigger another notice about itself
  mode = "unknown";
  await poll(client, message(6, "/app"));
  // Next poll: notice for job 6 is created and fails with timeout
  sent.length = 0;
  await poll(client);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, "有 1 条回复可能没送到。发 /bot resend 重看。");
  // Recovery after failed notice: NO new notice generated!
  mode = "ok";
  sent.length = 0;
  await poll(client);
  assert.equal(sent.length, 0);
  await client.close();
});

test("S5: legacy pre-upgrade telegram_events rows never trigger notice or resend", async (t) => {
  const { db, poll, sent } = fixture(t);
  db.exec(`
    CREATE TABLE telegram_offsets(bot TEXT PRIMARY KEY, cursor INTEGER NOT NULL);
    INSERT INTO telegram_offsets VALUES('123', 10);
    CREATE TABLE telegram_events(
      event TEXT PRIMARY KEY, app TEXT NOT NULL, bot TEXT NOT NULL, chat TEXT NOT NULL, managed INTEGER NOT NULL,
      job INTEGER, kind TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO telegram_events VALUES('legacy:1','app','123','11',1,1,'reply','old secret','sending',1,0);
  `);
  const route = receiver("app", {
    accept: (input) => (input.text === "/app" ? { managed: false, job: input.messageId ?? null, kind: "reply", body: "app" } : undefined),
    finished: () => false,
  });
  const client = openTelegram(db, parseTelegram(settings), [route]);
  // Re-opening is idempotent
  await client.close();
  const second = openTelegram(db, parseTelegram(settings), [route]);
  await poll(second);
  assert.equal(sent.length, 0);
  const res = second.enqueueResends("11", 5, "resend-key-1");
  assert.equal(res.resent, 0);
  assert.equal(res.message, "没有需要重发的回复");
  await second.close();
});

test("S5: enqueueResends is oldest-first, max 5, chat-scoped, idempotent, shifts entities, and refreshes markup", async (t) => {
  const { db, poll, sent, behavior } = fixture(t);
  let handled = false;
  const route = receiver("app", {
    accept: (input) =>
      input.text.startsWith("/app")
        ? { managed: false, job: input.messageId ?? null, kind: "reply", body: `msg-${input.messageId}` }
        : undefined,
    finished: () => false,
    message: ({ body, resend }) => ({
      text: body,
      entities: [{ type: "bold", offset: 0, length: body.length }],
      ...(resend && handled ? {} : { reply_markup: { inline_keyboard: [[{ text: "处理", callback_data: "act" }]] } }),
    }),
  });
  const client = openTelegram(db, parseTelegram(settings), [route], {
    refreshMarkup: ({ payload }) =>
      handled ? { text: payload.text, entities: payload.entities } : payload,
  });
  await poll(client);

  // Create 6 unknown messages in chat 11 and 1 in chat 22
  behavior.send = async () => {
    const err = new Error("timeout");
    err.name = "TimeoutError";
    throw err;
  };
  await poll(
    client,
    message(1, "/app", 11),
    message(2, "/app", 11),
    message(3, "/app", 11),
    message(4, "/app", 11),
    message(5, "/app", 11),
    message(6, "/app", 11),
    message(7, "/app", 22),
  );

  // Other chat cannot see chat 11's messages
  behavior.send = async () => Response.json({ ok: true });
  handled = true;
  sent.length = 0;

  const first = client.enqueueResends("11", 5, "cmd-1");
  assert.equal(first.resent, 5);
  // Duplicate command key is idempotent
  const dup = client.enqueueResends("11", 5, "cmd-1");
  assert.equal(dup.resent, 0);

  await poll(client);
  const resentMsgs = sent.filter((s) => s.text.startsWith("重发\n"));
  assert.deepEqual(
    resentMsgs.map((s) => s.text),
    ["重发\nmsg-1", "重发\nmsg-2", "重发\nmsg-3", "重发\nmsg-4", "重发\nmsg-5"],
  );
  // Entities shifted by "重发\n".length === 3
  assert.deepEqual((resentMsgs[0] as unknown as { entities: unknown[] }).entities, [
    { type: "bold", offset: 3, length: "msg-1".length },
  ]);
  // Stale buttons dropped when handled=true
  assert.equal("reply_markup" in resentMsgs[0], false);

  // Second call gets the 6th message only (does not repeat 1-5)
  const second = client.enqueueResends("11", 5, "cmd-2");
  assert.equal(second.resent, 1);
  // Third call finds nothing left
  const third = client.enqueueResends("11", 5, "cmd-3");
  assert.equal(third.resent, 0);
  assert.equal(third.message, "没有需要重发的回复");
  await client.close();
});

test("S5: resend timeout or 3 connect failures notifies once again and re-resend keeps single prefix, un-doubled entities, and refreshes markup", async (t) => {
  const { db, poll, sent, behavior } = fixture(t);
  let handled = false;
  const warnings: string[] = [];
  const route = receiver("app", {
    accept: (input) =>
      input.text.startsWith("/app")
        ? { managed: false, job: input.messageId ?? null, kind: "reply", body: `msg-${input.messageId}` }
        : undefined,
    finished: () => false,
    message: ({ body }) => ({
      text: body,
      entities: [{ type: "bold", offset: 0, length: body.length }],
      reply_markup: { inline_keyboard: [[{ text: "处理", callback_data: "act" }]] },
    }),
  });
  const client = openTelegram(db, parseTelegram(settings), [route], {
    warn: (m) => warnings.push(m),
    refreshMarkup: ({ payload }) =>
      handled ? { text: payload.text, entities: payload.entities } : payload,
  });
  await poll(client);

  // Confirm unused resendUnknown helper is removed
  assert.equal("resendUnknown" in client, false);

  // 1. Original send times out (unknown)
  behavior.send = async () => {
    const err = new Error("timeout");
    err.name = "TimeoutError";
    throw err;
  };
  await poll(client, message(1, "/app", 11));

  // Recover -> notice #1
  behavior.send = async () => Response.json({ ok: true });
  sent.length = 0;
  await poll(client);
  assert.deepEqual(sent.map((s) => s.text), ["有 1 条回复可能没送到。发 /bot resend 重看。"]);

  // 2. First resend times out (unknown)
  behavior.send = async () => {
    const err = new Error("timeout on resend");
    err.name = "TimeoutError";
    throw err;
  };
  assert.equal(client.enqueueResends("11", 5, "r-1").resent, 1);
  // Duplicate command key does not re-send
  assert.equal(client.enqueueResends("11", 5, "r-1").resent, 0);
  await poll(client);
  const resendRow = db.prepare("SELECT state, track_unknown, error_kind FROM telegram_events WHERE kind='resend'").get()!;
  assert.equal(resendRow.track_unknown, 1);
  assert.equal(resendRow.state, "sending");
  assert.equal(resendRow.error_kind, "timeout");

  // Recover -> notice #2 for the timed-out resend
  behavior.send = async () => Response.json({ ok: true });
  sent.length = 0;
  await poll(client);
  assert.deepEqual(sent.map((s) => s.text), ["有 1 条回复可能没送到。发 /bot resend 重看。"]);

  // 3. Second resend (new key) succeeds with single 重发\n, un-doubled entities, and markup refreshed
  handled = true;
  sent.length = 0;
  assert.equal(client.enqueueResends("11", 5, "r-2").resent, 1);
  await poll(client);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, "重发\nmsg-1");
  assert.deepEqual((sent[0] as unknown as { entities: unknown[] }).entities, [
    { type: "bold", offset: 3, length: "msg-1".length },
  ]);
  assert.equal("reply_markup" in sent[0], false);

  // 4. Resend that fails after 3 connect retries (state='failed') notifies and can be re-resent
  behavior.send = async () => {
    const err = new Error("timeout");
    err.name = "TimeoutError";
    throw err;
  };
  await poll(client, message(2, "/app", 11));
  behavior.send = async () => {
    throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
  };
  assert.equal(client.enqueueResends("11", 5, "r-3").resent, 1);
  for (let attempt = 0; attempt < 3; attempt++) {
    db.exec("UPDATE telegram_events SET due=0 WHERE kind='resend'");
    await poll(client);
  }
  const failedResend = db.prepare("SELECT state, body FROM telegram_events WHERE kind='resend' ORDER BY rowid DESC LIMIT 1").get()!;
  assert.equal(failedResend.state, "failed");
  assert.ok(String(failedResend.body).length > 0);

  // Recover -> notice for failed resend (and msg-2's own notice if not yet notified)
  behavior.send = async () => Response.json({ ok: true });
  sent.length = 0;
  await poll(client);
  assert.ok(sent.some((s) => /有 \d+ 条回复可能没送到。发 \/bot resend 重看。/.test(s.text)));

  // Re-resend succeeds with single prefix
  sent.length = 0;
  assert.equal(client.enqueueResends("11", 5, "r-4").resent, 1);
  await poll(client);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, "重发\nmsg-2");

  // 5. Notice failure still never spawns another notice
  behavior.send = async () => {
    const err = new Error("timeout");
    err.name = "TimeoutError";
    throw err;
  };
  await poll(client, message(3, "/app", 11));
  // Next poll sends notice for msg-3, which times out
  sent.length = 0;
  await poll(client);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, "有 1 条回复可能没送到。发 /bot resend 重看。");
  // Recover: NO new notice generated about the failed notice
  behavior.send = async () => Response.json({ ok: true });
  sent.length = 0;
  await poll(client);
  assert.equal(sent.length, 0);

  await client.close();
});

function createMedsReceiver() {
  const records = new Map<string, string>();
  const host = {
    api: {
      get: (k: string) => records.get(k),
      put: (k: string, v: string) => {
        records.set(k, v);
      },
      submit(kind: string, text: string) {
        assert.equal(kind, "remind");
        medsTasks.remind(text);
        return 1;
      },
    },
  };
  const app = startMeds(host);
  const plan = { name: "DemoMed", dose: "1 unit", notes: "test", time: "08:00", start: "2026-03-07", every: 1 };
  app.web!.act({ action: "add", objectId: "new", args: plan, requestId: "r1" });
  const planId = (app.web!.snapshot() as { plans: { id: string }[] }).plans[0].id;
  return {
    receiver: app.telegram!,
    trigger: () => app.poll!(),
    markTaken: (job: number) => {
      const reply = app.telegram!.acceptCallback!({
        manager: true,
        data: `meds:${job}:taken`,
        callbackId: "cb-take",
        chat: "11",
        binding: "telegram:123:11",
        key: "cb-take-key",
      });
      assert.ok(reply);
    },
    planId,
  };
}

test("S5 round2 test 1: real meds reminder times out -> resend times out -> mark taken -> second resend does NOT send", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-03-07T07:55:00") });
  const { db, poll, sent, behavior } = fixture(t);
  const meds = createMedsReceiver();
  const client = openTelegram(db, parseTelegram(settings), [meds.receiver]);
  await poll(client);

  // Advance past 08:00 and trigger real meds reminder; send times out
  t.mock.timers.setTime(Date.parse("2026-03-07T08:05:00"));
  meds.trigger();
  behavior.send = async () => {
    const err = new Error("timeout");
    err.name = "TimeoutError";
    throw err;
  };
  await poll(client);
  assert.equal(sent.length, 1);

  // Recover -> notice #1
  behavior.send = async () => Response.json({ ok: true });
  sent.length = 0;
  await poll(client);
  assert.deepEqual(sent.map((s) => s.text), ["有 1 条回复可能没送到。发 /bot resend 重看。"]);

  // First resend times out
  behavior.send = async () => {
    const err = new Error("timeout on resend");
    err.name = "TimeoutError";
    throw err;
  };
  assert.equal(client.enqueueResends("11", 5, "m-1").resent, 1);
  await poll(client);

  // Mark dose taken in real meds BEFORE second resend
  meds.markTaken(1);

  // Recover -> notice (Wait: reminder is no longer retrievable, so second resend must NOT send it!)
  behavior.send = async () => Response.json({ ok: true });
  sent.length = 0;
  await poll(client);

  // Second resend must NOT send the taken meds reminder
  sent.length = 0;
  const second = client.enqueueResends("11", 5, "m-2");
  await poll(client);
  assert.equal(second.resent, 0);
  assert.equal(sent.length, 0);
  await client.close();
});

test("S5 round2 test 2: real meds reminder times out -> resend waiting for connect retry -> mark taken -> network recovers -> NOT sent", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-03-07T07:55:00") });
  const { db, poll, sent, behavior } = fixture(t);
  const meds = createMedsReceiver();
  const client = openTelegram(db, parseTelegram(settings), [meds.receiver]);
  await poll(client);

  // Advance past 08:00 and trigger original meds reminder; times out
  t.mock.timers.setTime(Date.parse("2026-03-07T08:05:00"));
  meds.trigger();
  behavior.send = async () => {
    const err = new Error("timeout");
    err.name = "TimeoutError";
    throw err;
  };
  await poll(client);

  // Queue resend while network has a pre-connect error (stays pending for auto-retry)
  behavior.send = async () => {
    throw Object.assign(new Error("connect refused"), { code: "ECONNREFUSED" });
  };
  assert.equal(client.enqueueResends("11", 5, "m-retry-1").resent, 1);
  await poll(client);
  const pendingResend = db.prepare("SELECT state FROM telegram_events WHERE kind='resend'").get()!;
  assert.equal(pendingResend.state, "pending");

  // Mark dose taken in real meds while resend is waiting to retry
  meds.markTaken(1);

  // Network recovers -> deliver() re-checks receiver.message(), sees false, does NOT send!
  behavior.send = async () => Response.json({ ok: true });
  db.exec("UPDATE telegram_events SET due=0 WHERE kind='resend'");
  sent.length = 0;
  await poll(client);
  assert.equal(sent.filter((s) => s.text.includes("DemoMed")).length, 0);
  assert.equal(db.prepare("SELECT state FROM telegram_events WHERE kind='resend'").get()!.state, "silent");
  await client.close();
});

test("S5 round2 test 3: resend rejected with ok:false 3 times -> recovers -> notifies once -> /bot resend retrieves original text", async (t) => {
  const { db, poll, sent, behavior } = fixture(t);
  const route = receiver("app", {
    accept: (input) =>
      input.text === "/app" ? { managed: false, job: input.messageId ?? null, kind: "reply", body: "original-reply" } : undefined,
    finished: () => false,
  });
  const client = openTelegram(db, parseTelegram(settings), [route]);
  await poll(client);

  // Original send times out
  behavior.send = async () => {
    const err = new Error("timeout");
    err.name = "TimeoutError";
    throw err;
  };
  await poll(client, message(1, "/app", 11));

  // Recover -> notice #1
  behavior.send = async () => Response.json({ ok: true });
  sent.length = 0;
  await poll(client);
  assert.deepEqual(sent.map((s) => s.text), ["有 1 条回复可能没送到。发 /bot resend 重看。"]);

  // Resend is rejected with ok:false 3 times -> state='failed'
  behavior.send = async () => Response.json({ ok: false, error_code: 500, description: "Internal error" });
  assert.equal(client.enqueueResends("11", 5, "rej-1").resent, 1);
  for (let i = 0; i < 3; i++) {
    db.exec("UPDATE telegram_events SET due=0 WHERE kind='resend'");
    await poll(client);
  }
  const failedRow = db.prepare("SELECT state, body FROM telegram_events WHERE kind='resend'").get()!;
  assert.equal(failedRow.state, "failed");
  assert.ok(String(failedRow.body).length > 0);

  // Recover -> notice once
  behavior.send = async () => Response.json({ ok: true });
  sent.length = 0;
  await poll(client);
  assert.deepEqual(sent.map((s) => s.text), ["有 1 条回复可能没送到。发 /bot resend 重看。"]);

  // /bot resend retrieves original text with single 重发\n prefix
  sent.length = 0;
  assert.equal(client.enqueueResends("11", 5, "rej-2").resent, 1);
  await poll(client);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, "重发\noriginal-reply");
  await client.close();
});

test("Batch B part 1: normal message failing 3 connect errors keeps body, notifies once, resends, and clears status() count", async (t) => {
  const { db, poll, sent, behavior } = fixture(t);
  const route = receiver("app", {
    accept: (input) =>
      input.text === "/app" ? { managed: false, job: input.messageId ?? null, kind: "reply", body: "connect-3x" } : undefined,
    finished: () => false,
  });
  const client = openTelegram(db, parseTelegram(settings), [route]);
  await poll(client);

  // 3 connect errors -> state='failed', body retained
  behavior.send = async () => {
    throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
  };
  await poll(client, message(1, "/app", 11));
  db.exec("UPDATE telegram_events SET due=0");
  await poll(client);
  db.exec("UPDATE telegram_events SET due=0");
  await poll(client);
  const failed = db.prepare("SELECT state, body FROM telegram_events WHERE kind='reply'").get()!;
  assert.equal(failed.state, "failed");
  assert.equal(failed.body, "connect-3x");
  assert.match(client.status(), /1 条投递失败或结果未知/);

  // Recover -> exactly 1 merged notice
  behavior.send = async () => Response.json({ ok: true });
  sent.length = 0;
  await poll(client);
  assert.deepEqual(sent.map((s) => s.text), ["有 1 条回复可能没送到。发 /bot resend 重看。"]);

  // /bot resend retrieves original text -> status() drops to 0
  sent.length = 0;
  assert.equal(client.enqueueResends("11", 5, "b-conn-1").resent, 1);
  await poll(client);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, "重发\nconnect-3x");
  assert.doesNotMatch(client.status(), /投递失败或结果未知/);
  await client.close();
});

test("Batch B part 1: normal message rejected ok:false 3 times keeps body, notifies once, resends, and clears status() count", async (t) => {
  const { db, poll, sent, behavior } = fixture(t);
  const route = receiver("app", {
    accept: (input) =>
      input.text === "/app" ? { managed: false, job: input.messageId ?? null, kind: "reply", body: "rejected-3x" } : undefined,
    finished: () => false,
  });
  const client = openTelegram(db, parseTelegram(settings), [route]);
  await poll(client);

  behavior.send = async () => Response.json({ ok: false, error_code: 500, description: "Internal error" });
  await poll(client, message(1, "/app", 11));
  db.exec("UPDATE telegram_events SET due=0");
  await poll(client);
  db.exec("UPDATE telegram_events SET due=0");
  await poll(client);
  const failed = db.prepare("SELECT state, body FROM telegram_events WHERE kind='reply'").get()!;
  assert.equal(failed.state, "failed");
  assert.equal(failed.body, "rejected-3x");
  assert.match(client.status(), /1 条投递失败或结果未知/);

  behavior.send = async () => Response.json({ ok: true });
  sent.length = 0;
  await poll(client);
  assert.deepEqual(sent.map((s) => s.text), ["有 1 条回复可能没送到。发 /bot resend 重看。"]);

  sent.length = 0;
  assert.equal(client.enqueueResends("11", 5, "b-rej-1").resent, 1);
  await poll(client);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, "重发\nrejected-3x");
  assert.doesNotMatch(client.status(), /投递失败或结果未知/);
  await client.close();
});

test("Batch B part 1: resend resolving to silent (app says no longer needed) clears status() count to 0", async (t) => {
  const { db, poll, sent, behavior } = fixture(t);
  let needed = true;
  const route = receiver("app", {
    accept: (input) =>
      input.text === "/app" ? { managed: false, job: input.messageId ?? null, kind: "reply", body: "temp-reminder" } : undefined,
    finished: () => false,
    message: ({ body }) => (needed ? { text: body } : false),
  });
  const client = openTelegram(db, parseTelegram(settings), [route]);
  await poll(client);

  // Original fails with timeout
  behavior.send = async () => {
    const err = new Error("timeout");
    err.name = "TimeoutError";
    throw err;
  };
  await poll(client, message(1, "/app", 11));
  assert.match(client.status(), /1 条投递失败或结果未知/);

  // Queue resend while still needed, hit connect error so resend stays pending
  behavior.send = async () => {
    throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
  };
  assert.equal(client.enqueueResends("11", 5, "b-sil-1").resent, 1);
  await poll(client);

  // App says no longer needed before retry; deliver() marks resend silent -> status() drops to 0
  needed = false;
  behavior.send = async () => Response.json({ ok: true });
  db.exec("UPDATE telegram_events SET due=0 WHERE kind='resend'");
  sent.length = 0;
  await poll(client);
  assert.equal(db.prepare("SELECT state FROM telegram_events WHERE kind='resend'").get()!.state, "silent");
  assert.doesNotMatch(client.status(), /投递失败或结果未知/);
  await client.close();
});

test("Batch B part 1: legacy track_unknown=0 failed row still does NOT notify or resend", async (t) => {
  const { db, poll, sent } = fixture(t);
  db.exec(`
    CREATE TABLE telegram_offsets(bot TEXT PRIMARY KEY, cursor INTEGER NOT NULL);
    INSERT INTO telegram_offsets VALUES('123', 10);
    CREATE TABLE telegram_events(
      event TEXT PRIMARY KEY, app TEXT NOT NULL, bot TEXT NOT NULL, chat TEXT NOT NULL, managed INTEGER NOT NULL,
      job INTEGER, kind TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO telegram_events VALUES('legacy:failed','app','123','11',1,1,'reply','old failed','failed',3,0);
    INSERT INTO telegram_events VALUES('legacy:sending','app','123','11',1,2,'reply','old sending','sending',1,0);
  `);
  const route = receiver("app", { finished: () => false });
  const client = openTelegram(db, parseTelegram(settings), [route]);
  await poll(client);
  assert.equal(sent.length, 0);
  assert.equal(client.enqueueResends("11", 5, "legacy-fail-key").resent, 0);
  // Legacy rows are preserved in SQLite but excluded from status() count
  assert.equal(db.prepare("SELECT count(*) n FROM telegram_events WHERE track_unknown=0").get()!.n, 2);
  assert.doesNotMatch(client.status(), /投递失败或结果未知/);
  await client.close();
});

test("Batch D round 2 #1: queuePushes(connecting=true) catches up core/morning status='read' within 1 day, skips >1 day and other apps' read rows", async (t) => {
  const { db, poll, sent } = fixture(t);
  db.exec(`
    CREATE TABLE outbox(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      app TEXT NOT NULL,
      kind TEXT NOT NULL,
      body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'unread',
      created INTEGER NOT NULL
    );
    CREATE TABLE telegram_pushes(
      bot TEXT NOT NULL,
      app TEXT NOT NULL,
      cursor INTEGER NOT NULL,
      PRIMARY KEY(bot, app)
    );
    INSERT INTO telegram_pushes VALUES('123','core',0),('123','other',0);
  `);
  const now = Date.now();
  const insert = db.prepare("INSERT INTO outbox(app,kind,body,status,created) VALUES(?,?,?,?,?)");
  insert.run("core", "morning", "今天早上没看成，请在本机查看", "read", now - 60_000);
  insert.run("core", "morning", "昨天的过期晨检", "read", now - 86_400_000 - 60_000);
  insert.run("other", "notice", "已读的其他应用", "read", now - 60_000);
  insert.run("other", "notice", "未读的其他应用", "unread", now - 60_000);

  const core = receiver("core", { finished: () => false });
  const other = receiver("other", { finished: () => false });
  const client = openTelegram(db, parseTelegram(settings), [core, other], {
    pushes: [
      { app: "core", title: "青鸟" },
      { app: "other", title: "Other" },
    ],
  });
  await poll(client);
  assert.deepEqual(
    sent.map((s) => s.text),
    ["青鸟\n今天早上没看成，请在本机查看", "Other\n未读的其他应用"],
  );
  await client.close();
});

test("Batch E slice 2: editMessageText edits nav replies in place, treats not-modified as success, falls back once on reject, deduplicates callbacks across reopen", async (t) => {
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
  let editBehavior: "ok" | "not_modified" | "reject" = "ok";
  let acceptCalls = 0;
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const method = url.split("/").pop()!;
    const body = JSON.parse(String(init.body));
    calls.push({ method, body });
    if (method === "getUpdates") return Response.json({ ok: true, result: updates.splice(0) });
    if (method === "editMessageText") {
      if (editBehavior === "not_modified") {
        return Response.json({
          ok: false,
          error_code: 400,
          description: "Bad Request: message is not modified",
        });
      }
      if (editBehavior === "reject") {
        return Response.json({
          ok: false,
          error_code: 400,
          description: "Bad Request: message to edit not found",
        });
      }
      return Response.json({ ok: true, result: true });
    }
    return Response.json({ ok: true, result: true });
  });

  const nav: Receiver = {
    app: "core",
    accept: (input) =>
      input.text === "/plain" ? { managed: true, kind: "reply", job: null, body: "plain send" } : undefined,
    acceptCallback(cb) {
      acceptCalls++;
      return {
        managed: true,
        kind: "reply",
        job: null,
        body: `nav:${cb.data}`,
        editMessageId: cb.messageId,
        toast: "ok",
      };
    },
    finished: () => false,
    scheduled: () => [],
    message: ({ body }) => ({
      text: body,
      reply_markup: { inline_keyboard: [[{ text: "← 返回", callback_data: "nav:back" }]] },
    }),
  };

  const client = openTelegram(db, parseTelegram(settings), [nav]);
  await client.idle();
  client.poll();
  await client.idle();

  // 1. Normal editMessageText succeeds (no sendMessage)
  updates = [
    {
      update_id: ++counter,
      callback_query: {
        id: "cb-edit-1",
        from: { id: 11, is_bot: false },
        message: { message_id: 42, chat: { id: 11, type: "private" } },
        data: "menu:1",
      },
    },
  ];
  client.poll();
  await client.idle();
  assert.equal(calls.filter((c) => c.method === "editMessageText").length, 1);
  assert.equal(calls.filter((c) => c.method === "editMessageText")[0].body.message_id, 42);
  assert.equal(calls.filter((c) => c.method === "sendMessage").length, 0);
  assert.equal(calls.filter((c) => c.method === "answerCallbackQuery").length, 1);

  // 2. Duplicate callback_query id (even after reopen) executes only once
  await client.close();
  const reopened = openTelegram(db, parseTelegram(settings), [nav]);
  calls.length = 0;
  updates = [
    {
      update_id: ++counter,
      callback_query: {
        id: "cb-edit-1",
        from: { id: 11, is_bot: false },
        message: { message_id: 42, chat: { id: 11, type: "private" } },
        data: "menu:1",
      },
    },
  ];
  reopened.poll();
  await reopened.idle();
  assert.equal(acceptCalls, 1);
  assert.equal(calls.filter((c) => c.method === "editMessageText").length, 0);
  assert.equal(calls.filter((c) => c.method === "sendMessage").length, 0);

  // 3. "message is not modified" treated as success (no fallback sendMessage)
  calls.length = 0;
  editBehavior = "not_modified";
  updates = [
    {
      update_id: ++counter,
      callback_query: {
        id: "cb-edit-2",
        from: { id: 11, is_bot: false },
        message: { message_id: 42, chat: { id: 11, type: "private" } },
        data: "menu:2",
      },
    },
  ];
  reopened.poll();
  await reopened.idle();
  assert.equal(calls.filter((c) => c.method === "editMessageText").length, 1);
  assert.equal(calls.filter((c) => c.method === "sendMessage").length, 0);
  assert.equal(
    db.prepare("SELECT state FROM telegram_events WHERE event LIKE '%:cb:cb-edit-2'").get()!.state,
    "sent",
  );

  // 4. Edit failure falls back to EXACTLY ONE sendMessage
  calls.length = 0;
  editBehavior = "reject";
  updates = [
    {
      update_id: ++counter,
      callback_query: {
        id: "cb-edit-3",
        from: { id: 11, is_bot: false },
        message: { message_id: 42, chat: { id: 11, type: "private" } },
        data: "menu:3",
      },
    },
  ];
  reopened.poll();
  await reopened.idle();
  assert.equal(calls.filter((c) => c.method === "editMessageText").length, 1);
  assert.equal(calls.filter((c) => c.method === "sendMessage").length, 1);
  assert.equal(calls.filter((c) => c.method === "sendMessage")[0].body.text, "nav:menu:3");
  assert.equal(
    db.prepare("SELECT state FROM telegram_events WHERE event LIKE '%:cb:cb-edit-3'").get()!.state,
    "sent",
  );

  // 5. Regular message without editMessageId still calls sendMessage
  calls.length = 0;
  updates = [{ update_id: ++counter, message: message(99, "/plain") }];
  reopened.poll();
  await reopened.idle();
  assert.equal(calls.filter((c) => c.method === "editMessageText").length, 0);
  assert.equal(calls.filter((c) => c.method === "sendMessage").length, 1);
  assert.equal(calls.filter((c) => c.method === "sendMessage")[0].body.text, "plain send");

  await reopened.close();
});

test("Batch E fix #5: editMessageText 429 retries editMessageText without sendMessage; timeout adds no notice/status/resend", async (t) => {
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
  let mode: "429" | "ok" | "timeout" = "429";
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const method = url.split("/").pop()!;
    const body = JSON.parse(String(init.body));
    calls.push({ method, body });
    if (method === "getUpdates") return Response.json({ ok: true, result: updates.splice(0) });
    if (method === "editMessageText") {
      if (mode === "429") {
        return Response.json({ ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 5 } });
      }
      if (mode === "timeout") {
        const err = new Error("timeout");
        err.name = "TimeoutError";
        throw err;
      }
      return Response.json({ ok: true, result: true });
    }
    return Response.json({ ok: true, result: true });
  });

  const nav: Receiver = {
    app: "core",
    accept: () => undefined,
    acceptCallback: (cb) => ({
      managed: true,
      kind: "reply",
      job: null,
      body: `nav:${cb.data}`,
      editMessageId: cb.messageId,
    }),
    finished: () => false,
    scheduled: () => [],
    message: ({ body }) => ({ text: body }),
  };

  const client = openTelegram(db, parseTelegram(settings), [nav]);
  client.poll();
  await client.idle();

  // 1. HTTP 429 retries editMessageText and never calls sendMessage
  updates = [
    {
      update_id: ++counter,
      callback_query: {
        id: "cb-429",
        from: { id: 11, is_bot: false },
        message: { message_id: 50, chat: { id: 11, type: "private" } },
        data: "m:429",
      },
    },
  ];
  client.poll();
  await client.idle();
  assert.equal(calls.filter((c) => c.method === "editMessageText").length, 1);
  assert.equal(calls.filter((c) => c.method === "sendMessage").length, 0);
  assert.equal(
    db.prepare("SELECT state FROM telegram_events WHERE event LIKE '%:cb:cb-429'").get()!.state,
    "pending",
  );

  // Retry succeeds via editMessageText
  mode = "ok";
  db.exec("UPDATE telegram_events SET due=0");
  client.poll();
  await client.idle();
  assert.equal(calls.filter((c) => c.method === "editMessageText").length, 2);
  assert.equal(calls.filter((c) => c.method === "sendMessage").length, 0);
  assert.equal(
    db.prepare("SELECT state FROM telegram_events WHERE event LIKE '%:cb:cb-429'").get()!.state,
    "sent",
  );

  // 2. Timeout on editMessageText -> NO recovery notice, 0 in status(), empty /bot resend
  calls.length = 0;
  mode = "timeout";
  updates = [
    {
      update_id: ++counter,
      callback_query: {
        id: "cb-to",
        from: { id: 11, is_bot: false },
        message: { message_id: 50, chat: { id: 11, type: "private" } },
        data: "m:to",
      },
    },
  ];
  client.poll();
  await client.idle();
  mode = "ok";
  client.poll();
  await client.idle();
  assert.equal(calls.filter((c) => c.method === "sendMessage").length, 0);
  assert.doesNotMatch(client.status(), /投递失败或结果未知/);
  assert.deepEqual(client.enqueueResends("11", 5, "edit-to-resend"), {
    resent: 0,
    message: "没有需要重发的回复",
  });

  await client.close();
});

test("Batch E round 2 #1: rich JSON bodies with 1100 lines, quotes, and emoji are never sliced raw and keep reply_markup intact on send and resend", async (t) => {
  const { db, poll, sent, behavior } = fixture(t);
  const cases = [
    { name: "lines", text: Array.from({ length: 1100 }, (_, i) => `L${i}`).join("\n") },
    { name: "quotes", text: `"quoted" `.repeat(600) },
    { name: "emoji", text: "😀🚀🎉".repeat(900) },
  ];
  const buttons = { inline_keyboard: [[{ text: "← 返回", callback_data: "nav:back" }]] };
  const route = receiver("app", {
    accept: (input) => {
      const found = cases.find((c) => input.text === `/${c.name}`);
      if (!found) return undefined;
      return {
        managed: false,
        job: cases.indexOf(found) + 1,
        kind: "rich",
        body: JSON.stringify({ text: found.text, reply_markup: buttons }),
      };
    },
    finished: () => false,
    message: ({ body }) => JSON.parse(body),
  });
  const client = openTelegram(db, parseTelegram(settings), [route]);
  await poll(client);

  // 1. Normal send: all 3 cases arrive as plain truncated text (NOT raw JSON) with buttons intact
  for (const c of cases) {
    sent.length = 0;
    await poll(client, message(10 + cases.indexOf(c), `/${c.name}`, 11));
    assert.equal(sent.length, 1, c.name);
    const out = sent[0] as unknown as { text: string; reply_markup?: unknown };
    assert.ok(!out.text.trimStart().startsWith('{"text":'), `${c.name} leaked raw JSON`);
    assert.ok(out.text.endsWith("…完整内容请到本机查看。"), `${c.name} missing truncation suffix`);
    assert.ok(out.text.length <= 4000, `${c.name} length=${out.text.length}`);
    assert.deepEqual(out.reply_markup, buttons, `${c.name} lost reply_markup`);
  }

  // 2. Resend after timeout: still valid text + buttons intact
  const quoteCase = cases[1];
  const route2 = receiver("app2", {
    accept: (input) =>
      input.text === "/resendrich"
        ? {
            managed: false,
            job: 99,
            kind: "rich",
            body: JSON.stringify({ text: quoteCase.text, reply_markup: buttons }),
          }
        : undefined,
    finished: () => false,
    message: ({ body }) => JSON.parse(body),
  });
  await client.close();
  const client2 = openTelegram(db, parseTelegram(settings), [route2]);
  behavior.send = async () => {
    const err = new Error("timeout");
    err.name = "TimeoutError";
    throw err;
  };
  await poll(client2, message(50, "/resendrich", 11));
  behavior.send = async () => Response.json({ ok: true });
  sent.length = 0;
  assert.equal(client2.enqueueResends("11", 5, "rich-resend-1").resent, 1);
  await poll(client2);
  const resentOut = sent[0] as unknown as { text: string; reply_markup?: unknown };
  assert.ok(resentOut.text.startsWith("重发\n"));
  assert.ok(!resentOut.text.includes('{"text":'));
  assert.ok(resentOut.text.endsWith("…完整内容请到本机查看。"));
  assert.ok(resentOut.text.length <= 4000);
  assert.deepEqual(resentOut.reply_markup, buttons);
  await client2.close();
});
