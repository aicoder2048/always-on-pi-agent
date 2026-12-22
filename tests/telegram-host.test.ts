import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectTelegram, addonReceiver } from "../runtime/telegram.ts";
import { openDb } from "../runtime/db.ts";
import { openApp, type App } from "../runtime/capabilities.ts";
import type { Receiver } from "../channels/telegram/index.ts";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "tg-host-"));
  const db = openDb(":memory:");
  const old = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = "123:fake";
  t.after(() => {
    db.close();
    if (old === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = old;
    rmSync(dir, { recursive: true, force: true });
  });
  const config = JSON.stringify({
    telegram: {
      chatIds: ["10", "11"],
      interestChatId: "10",
      notify: true,
      tailscaleReports: "mac.example.ts.net",
    },
    other: {},
  });
  const path = join(dir, "old.json");
  writeFileSync(path, config);
  let counter = 0;
  let batch: unknown[] = [];
  const sent: { text: string; chat_id: string; reply_markup?: unknown }[] = [];
  const menus: { commands: { command: string; description: string }[] }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/getUpdates")) return Response.json({ ok: true, result: batch.splice(0) });
    if (url.endsWith("/setMyCommands")) {
      menus.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true, result: true });
    }
    if (url.endsWith("/answerCallbackQuery")) return Response.json({ ok: true, result: true });
    sent.push(JSON.parse(String(init.body)));
    return Response.json({ ok: true });
  });
  const sites: string[] = [];
  const warnings: string[] = [];
  function connect(
    receivers: Receiver[],
    env: NodeJS.ProcessEnv,
    remote?: Parameters<typeof connectTelegram>[1]["remote"],
  ) {
    return connectTelegram(
      db,
      {
        apps: receivers.map((r) => r.app),
        receivers,
        remote,
        warn: (text) => warnings.push(text),
        startSite: (domain) => sites.push(domain),
      },
      env,
    );
  }
  async function poll(bot: ReturnType<typeof connect>, ...texts: [number, string][]) {
    batch = texts.map(([id, text]) => ({
      update_id: ++counter,
      message: { message_id: counter, text, chat: { id, type: "private" }, from: { id, is_bot: false } },
    }));
    bot.poll();
    await bot.idle();
  }
  return { path, config, db, sites, warnings, sent, menus, connect, poll };
}

test("旧开关和原渠道路径仅启用 News，新开关优先，不改旧文件", async (t) => {
  const { path, config, sites, sent, poll, connect, warnings } = fixture(t);
  const news: Receiver = {
    app: "news",
    accept: ({ text }) =>
      text === "/status" ? { kind: "reply", managed: true, job: null, body: "News" } : undefined,
    finished: () => false,
    scheduled: () => [],
    message: ({ body }) => ({ text: body }),
  };
  const env = { AOA_NEWS_TELEGRAM: "on", AOA_NEWS_CHANNELS: path };
  const old = connect([news], env);
  await poll(old);
  await poll(old, [10, "/help"], [10, "/status"]);
  assert.deepEqual(
    sent.map((r) => r.text),
    ["News"],
  );
  assert.deepEqual(sites, ["mac.example.ts.net"]);
  await old.close();
  assert.match(connect([], env).status(), /已关闭/);
  assert.match(connect([news], { ...env, AOA_TELEGRAM: "off" }).status(), /已关闭/);
  const bot = connect([], { AOA_TELEGRAM: "on", AOA_CHANNELS: path, AOA_NEWS_CHANNELS: path + ".missing" });
  await poll(bot, [10, "/apps"]);
  assert.match(sent.at(-1)!.text, /暂无/);
  assert.equal(readFileSync(path, "utf8"), config);
  assert.equal(sites.length, 1);
  assert.deepEqual(warnings, []);
  await bot.close();
});

test("管理者明确开启远程聊天，仅回复原会话，不把未知命令或本机审批命令交给模型", async (t) => {
  const { path, sent, menus, poll, connect } = fixture(t);
  const received: string[][] = [];
  const remote = {
    submit: (...args: string[]) => received.push(args),
    finished: () => true,
    result: (event: number) => "会话回复 " + event,
  };
  const bot = connect([], { AOA_TELEGRAM: "on", AOA_CHANNELS: path, AOA_TELEGRAM_CHAT: "on" }, remote);
  await poll(bot);
  await poll(bot, [11, "你好"], [11, "/inbox"], [10, "/unknowncmd"], [10, "/approve 1"], [10, "你好"]);
  await poll(bot);
  assert.deepEqual(received, [["telegram:123:10", "telegram:123:10:5", "你好"]]);
  assert.deepEqual(
    sent.map((r) => r.chat_id),
    ["10", "10", "10"],
  );
  assert.match(sent[0].text, /本机终端[\s\S]*\/aoa:approvals/);
  assert.equal(sent[1].text, "已收到，正在处理。");
  assert.equal(sent[2].text, "会话回复 1");
  assert.equal(menus.length, 1);
  assert.ok(menus[0].commands.some((c) => c.command === "status"));
  assert.equal(menus[0].commands.some((c) => c.command === "words" || c.command === "news"), false);
  assert.match(bot.status(), /管理私聊已开启/);
  await bot.close();
});

test("第三方应用只接收显式授权的专属命令，不获得私聊或其他应用消息", async (t) => {
  const { db, path, connect, poll, sent } = fixture(t);
  const app: App = {
    id: "hello",
    version: 1,
    channels: ["telegram"],
    capabilities: ["telegram", "storage"],
    commands: {},
    tasks: {},
    telegram: (args, api) => {
      api.put("last", args);
      if (args === "异常") throw new Error("private");
      return "收到 " + args;
    },
  };
  const { api } = openApp(db, app, new AbortController().signal);
  assert.equal(addonReceiver(db, { ...app, capabilities: [] }, api), undefined);
  assert.equal(addonReceiver(db, { ...app, channels: [] }, api), undefined);
  const bot = connect([addonReceiver(db, app, api)!], { AOA_TELEGRAM: "on", AOA_CHANNELS: path });
  await poll(bot);
  await poll(
    bot,
    [10, "/hello 早上好"],
    [11, "/hello 不能执行"],
    [10, "/hello2"],
    [10, "/news 主题"],
    [10, "私聊"],
  );
  assert.equal(api.get("last"), "早上好");
  assert.deepEqual(
    sent.map((r) => r.text),
    ["收到 早上好"],
  );
  await poll(bot, [10, "/hello 异常"], [10, "/apps"]);
  assert.equal(api.get("last"), "早上好");
  assert.match(sent[1].text, /执行失败/);
  assert.doesNotMatch(sent[1].text, /private/);
  assert.match(sent[2].text, /hello/);
  await bot.close();
});

test("应用已提交任务但回执被限流，重启只补回执，不重复提交", async (t) => {
  const { db, path, connect, poll, sent } = fixture(t);
  const app: App = {
    id: "hello",
    version: 1,
    channels: ["telegram"],
    capabilities: ["telegram", "jobs"],
    commands: {},
    tasks: { greet: () => "好" },
    telegram: (args, api) => "任务 #" + api.submit("greet", args),
  };
  const { api } = openApp(db, app, new AbortController().signal);
  const start = () => connect([addonReceiver(db, app, api)!], { AOA_TELEGRAM: "on", AOA_CHANNELS: path });
  const first = start();
  await poll(first);
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) =>
    url.endsWith("/sendMessage")
      ? Response.json({ ok: false, error_code: 429, parameters: { retry_after: 60 } })
      : fetch(url, init),
  );
  await poll(first, [10, "/hello 早"]);
  await first.close();
  assert.equal(db.prepare("SELECT state FROM telegram_events").get()?.state, "pending");
  globalThis.fetch = fetch;
  const second = start();
  await poll(second);
  assert.equal(sent.length, 0);
  db.exec("UPDATE telegram_events SET due=0");
  await poll(second);
  await poll(second);
  assert.deepEqual(
    sent.map((r) => r.text),
    ["任务 #1"],
  );
  assert.equal(db.prepare("SELECT count(*) n FROM inbox").get()?.n, 1);
  await second.close();
});
