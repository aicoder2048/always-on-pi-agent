import { openDb } from "../runtime/db.ts";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import main from "../extensions/main.ts";

function workspace(t: TestContext) {
  const previous = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "session-entry-"));
  const choice = process.env.AOA_IDENTITY;
  process.env.AOA_IDENTITY = "create";
  t.after(() => {
    if (choice === undefined) delete process.env.AOA_IDENTITY;
    else process.env.AOA_IDENTITY = choice;
  });
  // Words 的启动前检查要读这些文件，缺了会停用它。
  for (const name of ["models", "prompts", "tools"])
    cpSync(join("apps/words", name), join(dir, "apps/words", name), { recursive: true });
  process.chdir(dir);
  mkdirSync("context/apps/words", { recursive: true });
  writeFileSync("context/apps/words/words.txt", "hello: 你好");
  t.after(() => {
    process.chdir(previous);
    rmSync(dir, { recursive: true, force: true });
  });
}

async function boot(t: TestContext) {
  const tools: string[] = [];
  const log: string[] = [];
  const handlers = new Map<string, (event: unknown, ctx?: unknown) => unknown>();
  const commands = new Map<string, { handler(args: string): Promise<void> }>();
  let editor = "";
  let stopped = false;
  const pi = {
    on(name: string, listener: (event: unknown) => unknown) {
      assert.equal(handlers.has(name), false, name);
      handlers.set(name, listener);
    },
    registerCommand(name: string, cmd: { handler(args: string): Promise<void> }) {
      commands.set(name, cmd);
    },
    registerTool(tool: { name: string }) {
      tools.push(tool.name);
    },
    registerEntryRenderer() {},
    registerMessageRenderer() {},
    appendEntry(_: string, value: unknown) {
      log.push(JSON.stringify(value));
    },
    getThinkingLevel: () => "off",
  };
  await main(pi as unknown as ExtensionAPI);
  const ctx = {
    mode: "print",
    model: { provider: "local", id: "test" },
    shutdown() {
      stopped = true;
    },
    ui: {
      setWidget() {},
      setEditorText(text: string) {
        editor = text;
      },
      notify(text: string) {
        log.push(text);
      },
    },
  };
  const close = async () => {
    await handlers.get("session_shutdown")!({ reason: "quit" });
  };
  t.after(close);
  await handlers.get("session_start")!({ reason: "startup" }, ctx);
  return {
    tools,
    log,
    commands,
    stopped,
    close,
    handlers,
    editor: () => editor,
    input: (text: string) => handlers.get("input")!({ text }),
    command: (name: string, args = "") => commands.get("aoa:" + name)!.handler(args),
  };
}

test("退出再启动只装配一个输入处理器，保留选中项和学习记录", async (t) => {
  workspace(t);
  const first = await boot(t);
  assert.deepEqual(first.tools, []);
  assert.equal(first.handlers.has("before_agent_start"), false);
  await first.command("bot", "thread new 昆虫");
  await first.command("agent", "main context");
  assert.match(first.log.at(-1)!, /1 · 昆虫.*local\/test:off/);
  for (const hook of ["session_before_switch", "session_before_fork", "session_before_tree"])
    assert.deepEqual(first.handlers.get(hook)!({}), { cancel: true });
  assert.deepEqual(first.input("/unknown"), { action: "handled" });
  await first.command("alwayson", "memory set words.likes 蜜蜂");
  await first.close();
  const next = await boot(t);
  assert.match(next.log.join(""), /1 · 昆虫/);
  const db = new DatabaseSync("context/memory.db");
  t.after(() => db.close());
  assert.equal(db.prepare("SELECT value FROM notes WHERE key='likes'").get()?.value, "蜜蜂");
  db.exec("CREATE TRIGGER fail BEFORE INSERT ON sm_events BEGIN SELECT RAISE(ABORT,'no room'); END");
  assert.deepEqual(next.input("保留草稿"), { action: "handled" });
  assert.equal(next.editor(), "保留草稿");
  assert.equal(db.prepare("SELECT count(*) n FROM sm_events").get()?.n, 0);
  await next.close();
});

test("多会话初始化失败时拦截输入，禁止宿主接手", async (t) => {
  workspace(t);
  const db = openDb();
  process.env.AOA_IDENTITY = "adopt";
  db.exec("CREATE TABLE sm_schema(version INTEGER); INSERT INTO sm_schema VALUES(999)");
  db.close();
  const instance = await boot(t);
  assert.equal(instance.stopped, true);
  assert.deepEqual(instance.input("不要泄露"), { action: "handled" });
  assert.match(instance.log.join(""), /版本/);
});

test("AOA_SESSIONS=off 启动时报错说明已退役，on 和空值照常", async (t) => {
  workspace(t);
  const flag = process.env.AOA_SESSIONS;
  t.after(() => {
    if (flag === undefined) delete process.env.AOA_SESSIONS;
    else process.env.AOA_SESSIONS = flag;
  });
  process.env.AOA_SESSIONS = "off";
  await assert.rejects(async () => main({} as ExtensionAPI), /单会话模式已退役.*AOA_SESSIONS=off/);
  assert.equal(existsSync("context/memory.db"), false);
  for (const value of ["on", ""]) {
    process.env.AOA_SESSIONS = value;
    const instance = await boot(t);
    assert.equal(instance.stopped, false);
    await instance.close();
  }
});

test("仅青鸟启动时没有词表、教练配置或权限文件，隐藏 Words 命令", async (t) => {
  workspace(t);
  rmSync("context/apps/words/words.txt");
  const news = process.env.AOA_NEWS;
  process.env.AOA_NEWS = "off";
  process.env.AOA_WORDS = "off";
  t.after(() => {
    if (news === undefined) delete process.env.AOA_NEWS;
    else process.env.AOA_NEWS = news;
    delete process.env.AOA_WORDS;
  });
  const alone = await boot(t);
  assert.equal(alone.stopped, false);
  for (const name of ["quiz", "add", "approve", "words", "progress", "done", "skip", "inbox", "goals"]) {
    assert.equal(alone.commands.has("aoa:" + name), false, name);
  }
  await alone.command("help");
  assert.doesNotMatch(alone.log.at(-1)!, /words/i);
  for (const name of ["heartbeat", "permission"]) {
    await alone.command("alwayson", name);
    assert.match(alone.log.at(-1)!, /已停用/);
  }
  await alone.command("alwayson", "memory set hobby 观察蜜蜂");
  await alone.command("alwayson", "memory");
  assert.match(alone.log.at(-1)!, /hobby.*观察蜜蜂/);
  for (const name of ["inbox", "timer", "outbox"]) {
    await alone.command("alwayson", name);
    assert.match(alone.log.at(-1)!, name === "timer" ? /每日检查.*已关闭/ : /暂无|没有启用/);
  }
  await alone.command("agent", "worker model");
  assert.match(alone.log.at(-1)!, /没有子智能体 worker.*已停用/);
  await alone.command("agent", "main tools");
  assert.doesNotMatch(alone.log.at(-1)!, /enqueue_task/);
  await alone.command("bot", "thread new 昆虫");
  assert.match(alone.log.at(-1)!, /昆虫/);
  await alone.close();
});

test("青鸟只注册 5 个主命令，每个应用一个入口，打开应用和读取统计不会新建任务", async (t) => {
  workspace(t);
  const previous = process.env.AOA_NEWS;
  process.env.AOA_NEWS = "on";
  t.after(() => {
    if (previous === undefined) delete process.env.AOA_NEWS;
    else process.env.AOA_NEWS = previous;
  });
  const ui = await boot(t);
  assert.deepEqual(
    [...ui.commands.keys()].sort(),
    ["agent", "alwayson", "bot", "help", "image", "news", "words"].map((name) => "aoa:" + name),
  );
  for (const name of ["words", "news", "help", "bot", "alwayson"]) await ui.command(name);
  await ui.command("alwayson", "inbox");
  assert.match(ui.log.at(-1)!, /暂无记录/);
  await ui.command("alwayson", "memory set likes 蜜蜂");
  await ui.command("alwayson", "memory");
  assert.match(ui.log.at(-1)!, /likes.*蜜蜂/);
  await ui.command("alwayson", "memory set words.likes 跑步");
  await ui.command("alwayson", "memory");
  assert.match(ui.log.at(-1)!, /words\.likes.*跑步/);
  assert.match(ui.log.at(-1)!, /蜜蜂/);
  await ui.command("alwayson", "timer");
  assert.match(ui.log.at(-1)!, /Words · 复习.*Words · 闲聊.*News · 调研/);
  await ui.command("alwayson", "timer pause");
  assert.match(ui.log.at(-1)!, /用法/);
  const db = new DatabaseSync("context/memory.db", { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT count(*) n FROM inbox").get()?.n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM timers WHERE paused=1").get()?.n, 0);
  } finally {
    db.close();
  }
  await ui.close();
});

test("Telegram 由宿主轮询，两应用都停用仍可查状态，停用和坏配置不影响本地命令", async (t) => {
  workspace(t);
  const original = process.env;
  process.env = {
    ...original,
    AOA_TELEGRAM: "on",
    AOA_TELEGRAM_CHAT: "off",
    TELEGRAM_BOT_TOKEN: "123:stub",
    AOA_WORDS: "off",
    AOA_NEWS: "off",
    AOA_CHANNELS: "context/channels.json",
  };
  t.after(() => {
    process.env = original;
  });
  let polls = 0;
  const sent: string[] = [];
  const batch = ["/help", "/alwayson", "/alwayson inbox", "/news 机器人", "/words quiz", "/approvals", "你好"];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (
      url.endsWith("/setMyCommands") ||
      url.endsWith("/setMessageReaction") ||
      url.endsWith("/sendChatAction")
    )
      return Response.json({ ok: true, result: true });
    if (url.endsWith("/sendMessage")) {
      sent.push(JSON.parse(String(init.body)).text);
      return Response.json({ ok: true });
    }
    polls++;
    return Response.json({
      ok: true,
      result:
        polls === 2
          ? batch.map((text, i) => ({
              update_id: i + 1,
              message: {
                message_id: i + 1,
                text,
                chat: { id: 7, type: "private" },
                from: { id: 7, is_bot: false },
              },
            }))
          : [],
    });
  });
  const invalid = await boot(t);
  await invalid.command("alwayson");
  assert.match(invalid.log.at(-1)!, /Telegram 未启动/);
  assert.equal(invalid.stopped, false);
  await invalid.close();
  const file = JSON.stringify({ telegram: { chatIds: ["7"], notify: true } });
  writeFileSync("context/channels.json", file);
  process.env.AOA_TELEGRAM = "off";
  process.env.AOA_NEWS_TELEGRAM = "on";
  const off = await boot(t);
  await off.command("alwayson");
  assert.match(off.log.at(-1)!, /Telegram 已关闭/);
  assert.equal(polls, 0);
  await off.close();
  process.env.AOA_TELEGRAM = "on";
  const on = await boot(t);
  await t.waitFor(() => assert.equal(sent.length, 6), { timeout: 4000 });
  await on.command("alwayson");
  assert.match(on.log.at(-1)!, /Telegram 收件与回执已开启/);
  assert.match(sent[0], /\/alwayson/);
  assert.doesNotMatch(sent[0], /\/news|\/words/);
  assert.match(sent[1], /心跳/);
  assert.match(sent[2], /Inbox/);
  assert.match(sent[3], /不认识.*\/news/);
  assert.match(sent[4], /不认识.*\/words quiz/);
  assert.match(sent[5], /不认识/);
  assert.equal(polls, 2);
  await on.close();
  const db = new DatabaseSync("context/memory.db", { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT count(*) n FROM sm_events").get()?.n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM inbox").get()?.n, 0);
    assert.equal(db.prepare("SELECT cursor FROM telegram_offsets").get()?.cursor, 8);
  } finally {
    db.close();
  }
});

test("未设 Telegram 环境变量时，无配置静默未配置，放好 context/channels.json 自动开启宿主与远程私聊", async (t) => {
  workspace(t);
  const original = process.env;
  process.env = {
    ...original,
    TELEGRAM_BOT_TOKEN: "123:stub",
    AOA_WORDS: "off",
    AOA_NEWS: "off",
  };
  delete process.env.AOA_TELEGRAM;
  delete process.env.AOA_TELEGRAM_CHAT;
  delete process.env.AOA_NEWS_TELEGRAM;
  delete process.env.AOA_CHANNELS;
  delete process.env.AOA_NEWS_CHANNELS;
  t.after(() => {
    process.env = original;
  });
  let polls = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (
      url.endsWith("/setMyCommands") ||
      url.endsWith("/setMessageReaction") ||
      url.endsWith("/sendChatAction")
    )
      return Response.json({ ok: true, result: true });
    polls++;
    return Response.json({ ok: true, result: [] });
  });
  const unconfigured = await boot(t);
  assert.doesNotMatch(unconfigured.log.join("\n"), /Telegram/);
  await unconfigured.command("alwayson");
  assert.match(unconfigured.log.at(-1)!, /Telegram 未配置/);
  assert.equal(polls, 0);
  await unconfigured.close();

  writeFileSync("context/channels.json", JSON.stringify({ telegram: { chatIds: ["7"], notify: true } }));
  const auto = await boot(t);
  await t.waitFor(
    async () => {
      await auto.command("alwayson");
      assert.match(auto.log.at(-1)!, /Telegram 收件与回执已开启 · 管理私聊已开启/);
    },
    { timeout: 4000 },
  );
  assert.ok(polls >= 1);
  await auto.close();
});
