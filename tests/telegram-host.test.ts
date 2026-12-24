import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { test, type TestContext } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseTelegram } from "../channels/telegram/config.ts";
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
  const reactions: { chat_id: string; message_id: number; reaction: { type: string; emoji: string }[] }[] = [];
  const actions: { chat_id: string; action: string }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/getUpdates")) return Response.json({ ok: true, result: batch.splice(0) });
    if (url.endsWith("/setMyCommands")) {
      menus.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true, result: true });
    }
    if (url.endsWith("/answerCallbackQuery")) return Response.json({ ok: true, result: true });
    if (url.endsWith("/setMessageReaction")) {
      reactions.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true, result: true });
    }
    if (url.endsWith("/sendChatAction")) {
      actions.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true, result: true });
    }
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
        onReady: ({ tailscaleReports }) => tailscaleReports && sites.push(tailscaleReports),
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
  return { path, config, db, sites, warnings, sent, menus, reactions, actions, connect, poll };
}

test("已退役的 News 开关和渠道路径不连接任何机器人，提示改用新配置，新变量优先", async (t) => {
  const { path, config, sites, sent, poll, connect, warnings } = fixture(t);
  const cases: [NodeJS.ProcessEnv, string][] = [
    [{ AOA_NEWS_TELEGRAM: "on", AOA_CHANNELS: path }, "AOA_NEWS_TELEGRAM"],
    [{ AOA_NEWS_CHANNELS: path }, "AOA_NEWS_CHANNELS"],
    [{ AOA_TELEGRAM: "on", AOA_NEWS_CHANNELS: path }, "AOA_NEWS_CHANNELS"],
    [{ AOA_NEWS_TELEGRAM: "on", AOA_NEWS_CHANNELS: path }, "AOA_NEWS_TELEGRAM、AOA_NEWS_CHANNELS"],
  ];
  for (const [env, name] of cases) {
    const bot = connect([], env);
    assert.equal(bot.status(), `Telegram 未启动，${name} 已退役`);
    assert.match(warnings.at(-1)!, /已退役.*context\/channels\.json.*AOA_CHANNELS/);
    await poll(bot); // 首次轮询只跳过积压消息，第二次才会回复
    await poll(bot, [10, "/alwayson outbox"]);
    await bot.close();
  }
  assert.equal(warnings.length, cases.length);
  assert.equal(sent.length, 0);
  assert.deepEqual(sites, []);
  assert.match(connect([], { AOA_NEWS_TELEGRAM: "on", AOA_TELEGRAM: "off" }).status(), /已关闭/);
  const bot = connect([], { AOA_TELEGRAM: "on", AOA_CHANNELS: path, AOA_NEWS_CHANNELS: path + ".missing" });
  await poll(bot);
  await poll(bot, [10, "/alwayson outbox"]);
  assert.match(sent.at(-1)!.text, /暂无/);
  assert.equal(readFileSync(path, "utf8"), config);
  assert.equal(warnings.length, cases.length);
  await bot.close();
});

test("AOA_TELEGRAM_MENU=off 时一次也不同步命令菜单", async (t) => {
  const { path, menus, poll, connect } = fixture(t);
  for (const [menu, count] of [["off", 0], [undefined, 1]] as const) {
    const bot = connect([], { AOA_TELEGRAM: "on", AOA_CHANNELS: path, AOA_TELEGRAM_MENU: menu });
    await poll(bot);
    await poll(bot);
    await bot.close();
    assert.equal(menus.length, count);
  }
});

test("管理者明确开启远程聊天，仅回复原会话，不把未知命令或本机审批命令交给模型", async (t) => {
  const { path, sent, menus, reactions, actions, poll, connect } = fixture(t);
  const received: string[][] = [];
  const remote = {
    submit: (...args: string[]) => received.push(args),
    finished: () => true,
    result: (event: number) => "会话回复 " + event,
  };
  const bot = connect([], { AOA_TELEGRAM: "on", AOA_CHANNELS: path, AOA_TELEGRAM_CHAT: "on" }, remote);
  await poll(bot);
  await poll(bot, [11, "你好"], [11, "/alwayson inbox"], [10, "/unknowncmd"], [10, "/approve 1"], [10, "你好"]);
  await poll(bot);
  assert.deepEqual(received, [["telegram:123:10", "telegram:123:10:5", "你好"]]);
  assert.deepEqual(
    sent.map((r) => r.chat_id),
    ["10", "10", "10"],
  );
  assert.match(sent[0].text, /不认识.*unknowncmd/);
  assert.match(sent[1].text, /本机终端[\s\S]*\/aoa:alwayson inbox/);
  assert.equal(sent[2].text, "会话回复 1");
  assert.equal(sent.some((r) => /已收到|正在处理/.test(r.text)), false);
  assert.deepEqual(reactions, [
    { chat_id: "10", message_id: 5, reaction: [{ type: "emoji", emoji: "👀" }] },
  ]);
  assert.deepEqual(actions, [{ chat_id: "10", action: "typing" }]);
  assert.equal(menus.length, 1);
  assert.ok(menus[0].commands.some((c) => c.command === "alwayson"));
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
  const other = { app: "tea", actions: [{ slash: "/tea brew", aliases: ["/hello"] }] } as unknown as Receiver;
  assert.equal(addonReceiver(db, app, api, [other]), undefined);
  assert.equal(addonReceiver(db, { ...app, id: "tea" }, api, [other]), undefined);
  assert.equal(addonReceiver(db, { ...app, id: "bot" }, api), undefined);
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
    ["收到 早上好", "不认识「/hello2」。发 /help 查看命令。", "不认识「/news 主题」。发 /help 查看命令。"],
  );
  sent.splice(1);
  await poll(bot, [10, "/hello 异常"], [10, "/help"]);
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

test("配置解析支持 enabled/chat 默认值、校验样例并拒绝非法布尔字段", () => {
  const example = JSON.parse(readFileSync("channels/telegram/channels.example.json", "utf8"));
  assert.deepEqual(parseTelegram(example.telegram), {
    enabled: true,
    chat: true,
    chatIds: ["123456789"],
    interestChatId: "123456789",
    keychainBotId: "987654321",
    notify: true,
  });
  const minimal = parseTelegram({ chatIds: ["10"] });
  assert.equal(minimal.enabled, true);
  assert.equal(minimal.chat, true);
  assert.equal(minimal.notify, false);
  for (const invalid of [{ enabled: "true" }, { chat: 1 }]) {
    assert.throws(() => parseTelegram({ chatIds: ["10"], ...invalid }));
  }
});

test("按配置自动启用 Telegram 与管理私聊，并遵守文件字段与环境变量覆盖", async (t) => {
  const { path, db, warnings, sent, connect, poll } = fixture(t);
  const received: string[][] = [];
  const remote = {
    submit: (...args: string[]) => received.push(args),
    finished: () => true,
    result: (event: number) => "回复 " + event,
  };
  let keychainCalls = 0;
  t.mock.method(childProcess, "execFileSync", () => {
    keychainCalls++;
    throw new Error("should not call keychain");
  });

  // 1. 缺失配置文件且未设环境变量 → 静默未配置，无告警、不读钥匙串
  const missing = connect([], { AOA_CHANNELS: path + ".missing" }, remote);
  assert.equal(missing.status(), "Telegram 未配置");
  assert.deepEqual(warnings, []);
  assert.equal(keychainCalls, 0);
  await missing.close();

  // 2. 存在配置文件且未设 AOA_TELEGRAM / AOA_TELEGRAM_CHAT → 自动连接宿主并开启远程私聊
  const auto = connect([], { AOA_CHANNELS: path }, remote);
  assert.match(auto.status(), /管理私聊已开启/);
  await poll(auto);
  await poll(auto, [10, "早上好"]);
  await poll(auto);
  assert.deepEqual(received, [["telegram:123:10", "telegram:123:10:1", "早上好"]]);
  assert.equal(sent.at(-1)!.text, "回复 1");
  await auto.close();

  // 3. AOA_TELEGRAM_CHAT=off 关闭自由对话，仅保留宿主命令
  const chatOff = connect([], { AOA_CHANNELS: path, AOA_TELEGRAM_CHAT: "off" }, remote);
  assert.match(chatOff.status(), /宿主命令/);
  await poll(chatOff, [10, "不应进聊天"], [10, "/alwayson outbox"]);
  assert.equal(received.length, 1);
  assert.match(sent.at(-1)!.text, /暂无/);
  await chatOff.close();

  // 4. 配置 enabled: false → 静默关闭且不触发钥匙串；AOA_TELEGRAM=on 可覆盖
  const disabledPath = path + ".disabled.json";
  writeFileSync(
    disabledPath,
    JSON.stringify({
      telegram: { enabled: false, chatIds: ["10"], keychainBotId: "123", notify: true },
    }),
  );
  const configDisabled = connect([], { AOA_CHANNELS: disabledPath }, remote);
  assert.equal(configDisabled.status(), "Telegram 已关闭");
  assert.deepEqual(warnings, []);
  assert.equal(keychainCalls, 0);
  await configDisabled.close();

  const overridePath = path + ".override.json";
  writeFileSync(
    overridePath,
    JSON.stringify({
      telegram: { enabled: false, chatIds: ["10"], notify: true },
    }),
  );
  const envOverrideOn = connect([], { AOA_TELEGRAM: "on", AOA_CHANNELS: overridePath }, remote);
  assert.match(envOverrideOn.status(), /管理私聊已开启/);
  await envOverrideOn.close();

  // 5. 配置 chat: false → 仅宿主命令；AOA_TELEGRAM_CHAT=on 可覆盖
  const noChatPath = path + ".nochat.json";
  writeFileSync(
    noChatPath,
    JSON.stringify({
      telegram: { chat: false, chatIds: ["10"], notify: true },
    }),
  );
  const noChat = connect([], { AOA_CHANNELS: noChatPath }, remote);
  assert.match(noChat.status(), /宿主命令/);
  await poll(noChat, [10, "还是不进聊天"]);
  assert.equal(received.length, 1);
  await noChat.close();

  const forceChat = connect([], { AOA_CHANNELS: noChatPath, AOA_TELEGRAM_CHAT: "on" }, remote);
  assert.match(forceChat.status(), /管理私聊已开启/);
  await poll(forceChat, [10, "强制聊天"]);
  await poll(forceChat);
  assert.equal(received.length, 2);
  assert.equal(received[1][2], "强制聊天");
  await forceChat.close();

  // 6. AOA_TELEGRAM=off 覆盖配置文件及 AOA_NEWS_TELEGRAM=on
  const news: Receiver = {
    app: "news",
    accept: () => undefined,
    finished: () => false,
    scheduled: () => [],
    message: () => false,
  };
  assert.equal(
    connect([news], { AOA_TELEGRAM: "off", AOA_CHANNELS: path }, remote).status(),
    "Telegram 已关闭",
  );
  assert.equal(
    connect(
      [news],
      { AOA_TELEGRAM: "off", AOA_NEWS_TELEGRAM: "on", AOA_NEWS_CHANNELS: path },
      remote,
    ).status(),
    "Telegram 已关闭",
  );
  assert.deepEqual(warnings, []);
  assert.equal(db.prepare("SELECT count(*) n FROM inbox").get()?.n, 0);
});

test("S5: 宿主超时后只提示一次，管理员 /bot resend 取回原文且不增加模型调用，普通账号无权执行", async (t) => {
  const { path, db, warnings, sent, connect, poll } = fixture(t);
  let submitCalls = 0;
  const remote = {
    submit: () => {
      submitCalls++;
      return 1;
    },
    finished: () => true,
    result: () => "**重要**回复内容",
  };
  const baseFetch = globalThis.fetch;
  let timeoutNext = false;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (timeoutNext && url.endsWith("/sendMessage")) {
      const err = new Error("timeout https://api.telegram.org/bot123:fake/sendMessage **重要**回复内容");
      err.name = "TimeoutError";
      throw err;
    }
    return baseFetch(url, init);
  });

  const bot = connect([], { AOA_CHANNELS: path }, remote);
  await poll(bot);

  // Trigger timeout on reply delivery
  timeoutNext = true;
  await poll(bot, [10, "你好"]);
  assert.equal(submitCalls, 1);
  assert.equal(db.prepare("SELECT error_kind FROM telegram_events WHERE kind='done'").get()?.error_kind, "timeout");

  // Recover: exactly one merged notice, warning has no token/URL/body
  timeoutNext = false;
  sent.length = 0;
  await poll(bot);
  assert.deepEqual(sent.map((s) => s.text), ["有 1 条回复可能没送到。发 /bot resend 重看。"]);
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0], /123:fake|api\.telegram\.org|重要/);

  // Non-manager cannot call /bot resend
  sent.length = 0;
  await poll(bot, [11, "/bot resend"]);
  assert.equal(sent.length, 0);

  // Manager /bot resend retrieves original formatted message prefixed with 重发\n and 0 extra model calls
  await poll(bot, [10, "/bot resend"]);
  assert.equal(submitCalls, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, "重发\n重要回复内容");
  assert.deepEqual((sent[0] as unknown as { entities?: unknown[] }).entities, [
    { type: "bold", offset: 3, length: 2 },
  ]);

  // Duplicate /bot resend returns empty message
  sent.length = 0;
  await poll(bot, [10, "/bot resend"]);
  assert.deepEqual(sent.map((s) => s.text), ["没有需要重发的回复"]);
  await bot.close();
});

test("T2: 非当前会话的聊天回复注明来源、切换回来不加、重发时重发在第一行来源在第二行、entities 后移且不越界、应用推送不加", async (t) => {
  const { path, db, sent, connect, poll } = fixture(t);
  let activeSession = 17;
  let replyText = "**粗体** 和 `代码`";
  const eventSession = new Map<number, number>();
  let nextEvent = 0;

  const remote = {
    submit: () => {
      const id = ++nextEvent;
      eventSession.set(id, activeSession);
      return id;
    },
    finished: () => true,
    result: () => replyText,
    sourceLabel: (_binding: string, eventId: number) => {
      const sid = eventSession.get(eventId);
      if (!sid || sid === activeSession) return undefined;
      return `〔来自 #${sid} 远程私聊〕`;
    },
  };

  const baseFetch = globalThis.fetch;
  let timeoutNext = false;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (timeoutNext && url.endsWith("/sendMessage")) {
      const err = new Error("timeout");
      err.name = "TimeoutError";
      throw err;
    }
    return baseFetch(url, init);
  });

  const bot = connect([], { AOA_CHANNELS: path }, remote);
  await poll(bot);

  // 1. Same session -> no source prefix
  await poll(bot, [10, "问题一"]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, "粗体 和 代码");
  assert.deepEqual((sent[0] as unknown as { entities?: unknown[] }).entities, [
    { type: "bold", offset: 0, length: 2 },
    { type: "code", offset: 5, length: 2 },
  ]);

  // 2. Ask in #17, switch to #19 before send -> prefixed with source line and entities shifted
  sent.length = 0;
  timeoutNext = true;
  await poll(bot, [10, "问题二"]);
  activeSession = 19;
  timeoutNext = false;
  // Recover -> notice
  await poll(bot);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, "有 1 条回复可能没送到。发 /bot resend 重看。");

  // Resend while activeSession=19 -> line 1 重发, line 2 〔来自 #17 远程私聊〕, entities shifted accurately
  sent.length = 0;
  await poll(bot, [10, "/bot resend"]);
  assert.equal(sent.length, 1);
  const expectedSource = "〔来自 #17 远程私聊〕\n";
  const expectedResend = "重发\n";
  assert.equal(sent[0].text, `${expectedResend}${expectedSource}粗体 和 代码`);
  const totalShift = expectedResend.length + expectedSource.length;
  assert.deepEqual((sent[0] as unknown as { entities?: unknown[] }).entities, [
    { type: "bold", offset: totalShift, length: 2 },
    { type: "code", offset: totalShift + 5, length: 2 },
  ]);

  // 3. Fallback reply ("本次对话未完成") from non-current session -> also prefixed
  replyText = "本次对话未完成，请在本机检查会话 #17。";
  sent.length = 0;
  activeSession = 17;
  timeoutNext = true;
  await poll(bot, [10, "问题三"]);
  activeSession = 19;
  timeoutNext = false;
  await poll(bot); // notice
  sent.length = 0;
  await poll(bot, [10, "/bot resend"]);
  assert.equal(sent[0].text, `重发\n〔来自 #17 远程私聊〕\n本次对话未完成，请在本机检查会话 #17。`);

  // 4. Switch away then switch back before send -> NO prefix
  replyText = "切回后的回复";
  sent.length = 0;
  activeSession = 17;
  timeoutNext = true;
  await poll(bot, [10, "问题四"]);
  activeSession = 19;
  activeSession = 17;
  timeoutNext = false;
  await poll(bot); // notice
  sent.length = 0;
  await poll(bot, [10, "/bot resend"]);
  assert.equal(sent[0].text, "重发\n切回后的回复");

  // 5. Command reply (/alwayson outbox) -> NEVER prefixed
  sent.length = 0;
  activeSession = 19;
  await poll(bot, [10, "/alwayson outbox"]);
  assert.doesNotMatch(sent[0].text, /〔来自 #/);

  // 6. Overlong formatted reply with source prefix stays <= 4000 and no entity exceeds text length
  const chunk = "**粗体** 正常内容 ";
  replyText = chunk.repeat(450);
  sent.length = 0;
  activeSession = 17;
  timeoutNext = true;
  await poll(bot, [10, "超长问题"]);
  activeSession = 19;
  timeoutNext = false;
  await poll(bot); // notice
  sent.length = 0;
  await poll(bot, [10, "/bot resend"]);
  assert.equal(sent.length, 1);
  const longMsg = sent[0] as unknown as { text: string; entities?: Array<{ offset: number; length: number }> };
  assert.ok(longMsg.text.startsWith("重发\n〔来自 #17 远程私聊〕\n"));
  assert.ok(longMsg.text.length <= 4000, `length=${longMsg.text.length}`);
  const entities = longMsg.entities ?? [];
  for (const e of entities) {
    assert.ok(e.offset >= 0 && e.length > 0 && e.offset + e.length <= longMsg.text.length);
  }

  // Ensure DB untouched (no session JSONL written by source line)
  assert.equal(db.prepare("SELECT count(*) n FROM telegram_events WHERE kind='mail'").get()?.n, 0);
  await bot.close();
});
