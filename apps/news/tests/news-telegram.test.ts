import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { parseTelegram } from "../../../channels/telegram/config.ts";
import { openTelegram } from "../../../channels/telegram/index.ts";
import { telegramReceiver } from "../telegram.ts";

const site = "mac.private.ts.net";
const config = { chatIds: ["11", "22"], interestChatId: "11", notify: true, tailscaleReports: site };
function message(id: number, text: string, chat = 11) {
  return { message_id: id, text, chat: { id: chat, type: "private" }, from: { id: chat, is_bot: false } };
}

function fixture(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE news_runs(job_id INTEGER PRIMARY KEY,request_id TEXT UNIQUE,topic TEXT,outcome TEXT,question_id INTEGER,schedule_id INTEGER,interest INTEGER);
    CREATE TABLE news_interests(id INTEGER PRIMARY KEY,name TEXT,state TEXT);
    CREATE TABLE news_schedules(id INTEGER PRIMARY KEY,binding TEXT);
    CREATE TABLE news_questions(id INTEGER PRIMARY KEY,question TEXT);
    CREATE TABLE news_reports(id INTEGER PRIMARY KEY,job_id INTEGER,body TEXT);
    CREATE TABLE inbox(id INTEGER PRIMARY KEY,updated INTEGER,app TEXT DEFAULT 'news');
  `);
  process.env.TELEGRAM_BOT_TOKEN = "123:fake";
  t.after(() => {
    db.close();
    delete process.env.TELEGRAM_BOT_TOKEN;
  });
  const sent: { chat_id: string; text: string; reply_markup?: unknown }[] = [];
  const commands: string[][] = [];
  const offsets: number[] = [];
  let counter = 0;
  let updates: unknown[] = [];
  const settings = { origin: "https://" + site, pending: false, fail: "", rollback: false, allowed: true };
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(init.redirect, "error");
    const body = JSON.parse(String(init.body));
    if (url.endsWith("/getUpdates")) {
      offsets.push(body.offset);
      return Response.json({ ok: true, result: updates });
    }
    assert.ok(url.endsWith("/sendMessage"));
    assert.equal(body.link_preview_options.is_disabled, true);
    sent.push(body);
    if (settings.fail === "network") throw new Error(url);
    return Response.json({ ok: settings.fail !== "rejected" });
  });
  const start = (params: unknown = config) =>
    openTelegram(db, parseTelegram(params), [
      telegramReceiver(db, {
        command(name, args, key, binding) {
          commands.push([name, args, key, ...(binding ? [binding] : [])]);
          if (name === "news" && !args.startsWith("add ")) {
            const id = db
              .prepare("INSERT INTO news_runs(request_id,topic,interest) VALUES(?,?,?)")
              .run(key, args.replace(/^topic /, "") || "机器人", /^\d*$/.test(args) ? 1 : null).lastInsertRowid;
            db.prepare("INSERT INTO inbox(id,updated) VALUES(?,?)").run(id, Date.now());
            if (settings.rollback) throw new Error("模拟入队中断");
          }
          return `已受理 ${name} ${args}`;
        },
        canNotify: () => settings.allowed,
        origin: () => settings.origin,
        audioPending: () => settings.pending,
      }),
    ]);
  async function poll(client: ReturnType<typeof start>, ...batch: unknown[]) {
    updates = batch.map((message) => ({ update_id: ++counter, message }));
    client.poll();
    client.poll();
    await client.idle();
  }
  return { db, sent, commands, offsets, settings, start, poll };
}

test("配置拒绝未知键、无效私聊及域名，钥匙串失败不会退回环境变量", (t) => {
  for (const fields of [
    { token: "bad" },
    { chatIds: [] },
    { chatIds: ["11", "11"] },
    { chatIds: ["-2"] },
    { chatIds: [11] },
    { interestChatId: "3" },
    { tailscaleReports: "mac.private.ts.net/x" },
    { notify: "true" },
  ])
    assert.throws(() => parseTelegram({ ...config, ...fields }));
  const { start } = fixture(t);
  t.mock.method(childProcess, "execFileSync", () => {
    throw new Error("123:fake");
  });
  assert.throws(
    () => start({ ...config, keychainBotId: "123" }),
    /^Error: 无法从 macOS 钥匙串读取 Telegram Token。$/,
  );
});

test("首次丢弃积压，私聊按权限收件，重启去重，管理端只操作 News", async (t) => {
  const { start, poll, commands, sent, offsets } = fixture(t);
  let client = start();
  await poll(client, message(1, "/news backlog"));
  const direct = message(2, "/news robot", 22);
  await poll(
    client,
    direct,
    message(3, "/news 简报"),
    message(4, "/news add 机器人"),
    message(5, "/news timers G1 daily 08:00"),
    message(6, "/news status"),
    message(7, "/news latest"),
  );
  assert.deepEqual(offsets, [-1, 2]);
  assert.deepEqual(commands, [
    ["news", "topic robot", "telegram:123:22:2"],
    ["news", "", "telegram:123:11:3"],
    ["news", "add 机器人", "telegram:123:11:4"],
    ["timer", "G1 daily 08:00", "telegram:123:11:5", "telegram:123:11"],
    ["timer", "list", "telegram:123:11:6", "telegram:123:11"],
  ]);
  assert.equal(sent.length, 6);
  assert.match(sent[0].text, /调研请求.*#1/);
  assert.match(sent[1].text, /简报请求.*#2/);
  assert.match(sent[4].text, /待完成 2/);
  assert.ok(sent[5].text.includes("https://" + site + "/index.html"));
  await client.close();
  client = start();
  await poll(
    client,
    direct,
    message(4, "/news add 机器人"),
    message(8, "/news hello", 33),
    message(34, "/app open news", 22),
    message(35, "/app open words", 22),
    { ...direct, message_id: 9, from: { id: 22, is_bot: true } },
    { ...direct, message_id: 10, chat: { id: 22, type: "group" } },
    { ...direct, message_id: 11, from: { id: 11, is_bot: false } },
    { edited_message: direct },
    { ...direct, message_id: 31, via_bot: { id: 42 } },
    { ...direct, message_id: 32, edit_date: 1 },
    { ...direct, message_id: 33, forward_origin: { type: "user" } },
    ...["/news", "/news 1", "/news add 机器人", "/news open 1", "/news timers", "/news latest", "/news status", "/news interests"].map((m, i) =>
      message(i + 12, m, 22),
    ),
    ...[
      "/news grant G1 3 3 1",
      "/news revoke G1",
      "/news timers quiz 1",
      "/news stop 1",
      "/news@bot x",
      "/news x\n/grant",
      "/goals grant",
      "/news /status",
      "/news reports 1",
    ].map((m, i) => message(i + 40, m)),
  );
  assert.equal(offsets.at(-1), 8);
  assert.equal(commands.length, 5);
  // 应用只返回空，由路由器统一向管理者说明，见 tests/commands.test.ts。
  assert.equal(sent.length, 6);
  await client.close();
});

test("回执与任务同事务，断点重试不漏单，禁用通知时只接收主题", async (t) => {
  const { db, start, poll, commands, settings, sent, offsets } = fixture(t);
  const client = start({ chatIds: ["11"] });
  await poll(client);
  settings.rollback = true;
  await poll(client, message(1, "/news robot"));
  assert.equal(db.prepare("SELECT * FROM news_runs").get(), undefined);
  settings.rollback = false;
  await poll(client, message(1, "/news robot"), message(2, "/news interests"), message(3, "/news"));
  assert.deepEqual(offsets, [-1, 0, 0]);
  assert.equal(commands.length, 2);
  assert.equal(sent.length, 0);
  assert.match(client.status(), /仅接收/);
  await client.close();
  const next = start();
  await poll(next, message(1, "/news robot"));
  assert.equal(sent.length, 0);
  await next.close();
});

test("仅在匹配的私网链接可用时附按钮，等待音频有上限，不发送正文或普通账号的历史入口", async (t) => {
  const { db, start, poll, sent, settings } = fixture(t);
  const client = start();
  await poll(client);
  await poll(client, message(1, "/news 兴趣 1"), message(2, "/news robot", 22));
  db.exec(`UPDATE news_runs SET outcome='report';
    INSERT INTO news_reports VALUES(10,1,'秘密正文'),(11,2,'秘密正文');
    INSERT INTO news_questions VALUES(7,'机器人学会跑步了吗？');
    UPDATE news_runs SET question_id=7 WHERE job_id=1;
    UPDATE inbox SET updated=updated-301000 WHERE id=2`);
  settings.pending = true;
  await poll(client);
  assert.equal(sent.length, 3);
  assert.equal(sent[2].chat_id, "22");
  assert.ok(JSON.stringify(sent[2]).includes("https://" + site + "/11.html"));
  assert.doesNotMatch(JSON.stringify(sent[2]), /index.html/);
  settings.pending = false;
  await poll(client);
  assert.equal(sent.length, 4);
  assert.match(sent[3].text, /机器人学会跑步了吗/);
  assert.ok(JSON.stringify(sent[3]).includes("https://" + site + "/index.html"));
  assert.doesNotMatch(JSON.stringify(sent), /秘密正文/);
  settings.origin = "https://unexpected.invalid";
  await poll(client, message(3, "/news test"), message(4, "/news latest"));
  db.exec(
    "UPDATE news_runs SET outcome='report' WHERE job_id=3; INSERT INTO news_reports VALUES(12,3,'secret')",
  );
  await poll(client);
  assert.match(sent.at(-1)!.text, /全文在本机/);
  assert.doesNotMatch(JSON.stringify(sent.slice(4)), /https|secret/);
  await client.close();
});

test("按时推送只认原绑定管理者，没有新内容不打扰，失败仍通知，重启去重", async (t) => {
  const { db, start, poll, sent } = fixture(t);
  const client = start({ ...config, interestChatId: "22" });
  db.exec(`INSERT INTO news_schedules VALUES(1,'telegram:123:11'),(2,NULL),(3,'telegram:321:22');
    INSERT INTO news_runs(job_id,schedule_id,topic,outcome) VALUES
    (1,1,'机器人','quiet'),(2,1,'卫星','failed'),(3,2,'本地','quiet'),(4,3,'别的机器人','quiet');
    INSERT INTO inbox(id,updated) VALUES(1,0),(2,0),(3,0),(4,0)`);
  await poll(client);
  assert.equal(sent.length, 0);
  await client.close();
  const next = start();
  await poll(next);
  assert.deepEqual(
    sent.map((s) => s.chat_id),
    ["11"],
  );
  assert.match(sent[0].text, /调研失败[^]*卫星/);
  await next.close();
  const last = start();
  await poll(last);
  assert.equal(sent.length, 1);
  await last.close();
});

test("手动发起的调研没有新内容时照常回复", async (t) => {
  const { db, start, poll, sent } = fixture(t);
  const client = start();
  await poll(client);
  await poll(client, message(1, "/news robot"));
  db.exec("UPDATE news_runs SET outcome='quiet'");
  await poll(client);
  assert.match(sent.at(-1)!.text, /没有新内容/);
  await client.close();
});

test("明确拒绝时重试，发送中断后不自动重发，状态不含令牌", async (t) => {
  const { db, start, poll, sent, settings } = fixture(t);
  const client = start();
  await poll(client);
  settings.fail = "rejected";
  await poll(client, message(1, "/news test"));
  await poll(client);
  assert.equal(sent.length, 1);
  db.exec("UPDATE telegram_events SET due=0");
  settings.fail = "network";
  await poll(client);
  assert.doesNotMatch(client.status(), /123:fake/);
  await client.close();
  const next = start();
  await poll(next);
  assert.equal(sent.filter((s) => s.text !== "有 1 条回复可能没送到。发 /bot resend 重看。").length, 2);
  assert.equal(sent.filter((s) => s.text === "有 1 条回复可能没送到。发 /bot resend 重看。").length, 1);
  assert.doesNotMatch(next.status(), /123:fake/);
  assert.match(next.status(), /1 条投递失败或结果未知/);
  await next.close();
});

test("旧渠道游标原地迁移，授权撤回后不补发积压通知", async (t) => {
  const { db, start, poll, settings, sent, offsets } = fixture(t);
  db.exec(`
    CREATE TABLE news_telegram_offsets(bot TEXT PRIMARY KEY, cursor INTEGER NOT NULL);
    INSERT INTO news_telegram_offsets VALUES('123',40);
    CREATE TABLE news_telegram(
      event TEXT PRIMARY KEY, bot TEXT NOT NULL, chat TEXT NOT NULL, managed INTEGER NOT NULL,
      job INTEGER, kind TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO news_telegram(event,bot,chat,managed,job,kind,body) VALUES('stale','123','11',1,NULL,'reply','旧管理回执');
    INSERT INTO news_runs(job_id,topic,outcome) VALUES(1,'失效的委托','quiet');
    INSERT INTO inbox(id,updated) VALUES(1,0);
    INSERT INTO news_telegram(event,bot,chat,managed,job,kind) VALUES('done:1','123','11',1,1,'done');
  `);
  settings.allowed = false;
  const client = start();
  await poll(client);
  assert.equal(offsets[0], 40);
  assert.equal(db.prepare("SELECT state FROM telegram_events WHERE event='stale'").get()?.state, "silent");
  assert.equal(sent.length, 0);
  assert.equal(db.prepare("SELECT state FROM telegram_events WHERE event='done:1'").get()?.state, "silent");
  settings.allowed = true;
  await poll(client, message(2, "/news 新委托"));
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /新委托/);
  await client.close();
});

test("/news 按钮导航：最近简报、单期打开（保留阅读按钮）、兴趣清单、返回、64 字节上限与非管理员拒绝", async (t) => {
  const { db, start, commands, sent } = fixture(t);
  db.exec(`
    INSERT INTO news_interests(id,name,state) VALUES(1,'机器人','active'),(2,'卫星','paused');
    INSERT INTO news_runs(job_id,topic,outcome) VALUES(101,'人形机器人进展','report'),(102,'固态电池动态','report');
    INSERT INTO news_reports(id,job_id,body) VALUES(201,101,'主题 · 机器人\n\n秘密正文一'),(202,102,'主题 · 电池\n\n秘密正文二');
    INSERT INTO inbox(id,updated) VALUES(101,1000),(102,2000);
  `);

  const edits: Array<{ chat_id: string; message_id: number; text: string; reply_markup?: { inline_keyboard: Array<Array<{ text: string; callback_data?: string; url?: string }>> } }> = [];
  let counter = 0;
  let updates: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (url.endsWith("/getUpdates")) return Response.json({ ok: true, result: updates.splice(0) });
    if (url.endsWith("/answerCallbackQuery")) return Response.json({ ok: true, result: true });
    if (url.endsWith("/editMessageText")) {
      edits.push(body);
      return Response.json({ ok: true, result: true });
    }
    sent.push(body);
    return Response.json({ ok: true, result: { message_id: 99 } });
  });

  function checkButtons(kb: Array<Array<{ text: string; callback_data?: string; url?: string }>> | undefined) {
    assert.ok(kb && kb.length > 0);
    for (const row of kb) {
      for (const btn of row) {
        if (btn.callback_data !== undefined) {
          assert.ok(Buffer.byteLength(btn.callback_data, "utf8") <= 64, `callback_data too long: ${btn.callback_data}`);
        }
      }
    }
  }

  const client = start();
  async function sendMsg(...msgs: unknown[]) {
    updates = msgs.map((m) => ({ update_id: ++counter, message: m }));
    client.poll();
    await client.idle();
  }
  // Initial watermark poll
  await sendMsg();

  // 1. Bare /news returns nav buttons AND keeps web-reading buttons
  await sendMsg(message(1, "/news"));
  assert.equal(sent.length, 1);
  const homeKb = (sent[0].reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data?: string; url?: string }>> }).inline_keyboard;
  checkButtons(homeKb);
  const flatHome = homeKb.flat();
  assert.ok(flatHome.some((b) => b.callback_data === "nav:news:latest"));
  assert.ok(flatHome.some((b) => b.callback_data === "nav:news:interests"));
  assert.ok(flatHome.some((b) => b.url === `https://${site}/201.html`));
  assert.ok(flatHome.some((b) => b.url === `https://${site}/202.html`));
  assert.ok(flatHome.some((b) => b.url === `https://${site}/index.html`));

  async function click(id: string, data: string, chat = 11, messageId = 99) {
    updates = [
      {
        update_id: ++counter + 100,
        callback_query: {
          id,
          data,
          from: { id: chat, is_bot: false },
          message: { message_id: messageId, chat: { id: chat, type: "private" } },
        },
      },
    ];
    client.poll();
    await client.idle();
  }

  // 2. Non-manager callback is rejected with zero edits/sends/commands
  await click("cb-nonmgr", "nav:news:latest", 22, 99);
  assert.equal(edits.length, 0);
  assert.equal(sent.length, 1);
  assert.equal(commands.length, 0);

  // 3. Manager clicks 最近简报 -> edits in place, shows per-issue buttons + ← 返回
  await click("cb-latest", "nav:news:latest", 11, 99);
  assert.equal(edits.length, 1);
  assert.equal(edits[0].message_id, 99);
  checkButtons(edits[0].reply_markup?.inline_keyboard);
  const latestFlat = edits[0].reply_markup!.inline_keyboard.flat();
  assert.ok(latestFlat.some((b) => b.callback_data === "nav:news:open:102"));
  assert.ok(latestFlat.some((b) => b.callback_data === "nav:news:open:101"));
  assert.ok(latestFlat.some((b) => b.url === `https://${site}/index.html`));
  assert.ok(latestFlat.some((b) => b.callback_data === "nav:news:home"));
  assert.equal(commands.length, 0);

  // 4. Manager opens issue #102 -> keeps web-reading buttons + ← 返回, never leaks full body
  await click("cb-open", "nav:news:open:102", 11, 99);
  assert.equal(edits.length, 2);
  assert.match(edits[1].text, /固态电池动态/);
  assert.doesNotMatch(edits[1].text, /秘密正文二/);
  checkButtons(edits[1].reply_markup?.inline_keyboard);
  const openFlat = edits[1].reply_markup!.inline_keyboard.flat();
  assert.ok(openFlat.some((b) => b.url === `https://${site}/202.html`));
  assert.ok(openFlat.some((b) => b.url === `https://${site}/index.html`));
  assert.ok(openFlat.some((b) => b.callback_data === "nav:news:latest"));

  // 5. Manager clicks 兴趣清单 -> lists interests + ← 返回
  await click("cb-int", "nav:news:interests", 11, 99);
  assert.equal(edits.length, 3);
  assert.match(edits[2].text, /机器人/);
  assert.match(edits[2].text, /卫星（已暂停）/);
  checkButtons(edits[2].reply_markup?.inline_keyboard);
  assert.ok(edits[2].reply_markup!.inline_keyboard.flat().some((b) => b.callback_data === "nav:news:home"));
  assert.equal(commands.length, 0);

  // 6. Manager clicks ← 返回 -> returns to /news home overview
  await click("cb-home", "nav:news:home", 11, 99);
  assert.equal(edits.length, 4);
  assert.match(edits[3].text, /最近简报/);
  checkButtons(edits[3].reply_markup?.inline_keyboard);

  await client.close();
});
