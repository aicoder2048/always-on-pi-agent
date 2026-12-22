import { openDb } from "../runtime/db.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import main from "../extensions/main.ts";

function workspace(t: TestContext) {
  const previous = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "session-entry-"));
  const flag = process.env.AOA_SESSIONS;
  const choice = process.env.AOA_IDENTITY;
  process.env.AOA_IDENTITY = "create";
  t.after(() => {
    if (choice === undefined) delete process.env.AOA_IDENTITY;
    else process.env.AOA_IDENTITY = choice;
  });
  process.chdir(dir);
  mkdirSync("context/apps/words", { recursive: true });
  writeFileSync("context/apps/words/words.txt", "hello: 你好");
  t.after(() => {
    if (flag === undefined) delete process.env.AOA_SESSIONS;
    else process.env.AOA_SESSIONS = flag;
    process.chdir(previous);
    rmSync(dir, { recursive: true, force: true });
  });
}

async function boot(t: TestContext, enabled: boolean) {
  process.env.AOA_SESSIONS = enabled ? "on" : "";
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
  main(pi as unknown as ExtensionAPI);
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

test("启用、停用、再启用只装配一个输入处理器，旧模式保留选中项和学习记录", async (t) => {
  workspace(t);
  const first = await boot(t, true);
  assert.deepEqual(first.tools, []);
  assert.equal(first.handlers.has("before_agent_start"), false);
  await first.command("thread", "new 昆虫");
  await first.command("agent", "main context");
  assert.match(first.log.at(-1)!, /1 · 昆虫.*local\/test:off/);
  for (const hook of ["session_before_switch", "session_before_fork", "session_before_tree"])
    assert.deepEqual(first.handlers.get(hook)!({}), { cancel: true });
  assert.deepEqual(first.input("/unknown"), { action: "handled" });
  await first.close();
  const old = await boot(t, false);
  assert.deepEqual(old.tools, ["enqueue_task"]);
  assert.equal(old.commands.has("aoa:thread"), false);
  assert.deepEqual(old.input("legacy"), { action: "continue" });
  await old.command("memory", "set words.likes 蜜蜂");
  await old.close();
  const next = await boot(t, true);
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
  const instance = await boot(t, true);
  assert.equal(instance.stopped, true);
  assert.deepEqual(instance.input("不要泄露"), { action: "handled" });
  assert.match(instance.log.join(""), /版本/);
});

test("停用检查按会话和任务号提示，旧模式不会领取多会话的待办", async (t) => {
  const guard = join(process.cwd(), "runtime/session-host.ts");
  workspace(t);
  const instance = await boot(t, true);
  await instance.command("thread", "new 话题");
  const db = new DatabaseSync("context/memory.db");
  t.after(() => db.close());
  db.exec(
    `INSERT INTO inbox(app,kind,payload,status,created,updated) VALUES ('words','chat_task','{}','waiting',1,1)`,
  );
  await instance.close();
  const run = () => spawnSync(process.execPath, [guard], { encoding: "utf8" });
  const blocked = run();
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /AOA_SESSIONS=on.*\n任务 #1/);
  assert.equal((await boot(t, false)).stopped, true);
  assert.equal(db.prepare("SELECT status FROM inbox").get()?.status, "waiting");
  db.exec("UPDATE inbox SET status='denied'");
  const clean = run();
  assert.equal(clean.status, 0, clean.stderr);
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
  const alone = await boot(t, true);
  assert.equal(alone.stopped, false);
  for (const name of ["quiz", "add", "approve", "words", "progress", "done", "skip"]) {
    assert.equal(alone.commands.has("aoa:" + name), false, name);
  }
  for (const name of ["app", "heartbeat", "permissions"]) {
    await alone.command(name);
    assert.match(alone.log.at(-1)!, /Words 已停用|随 Words 停用|已停用/);
  }
  await alone.command("memory", "set hobby 观察蜜蜂");
  await alone.command("memory");
  assert.match(alone.log.at(-1)!, /hobby.*观察蜜蜂/);
  for (const name of ["approvals", "timer", "outbox"]) {
    await alone.command(name);
    assert.match(alone.log.at(-1)!, /暂无|没有启用/);
  }
  await alone.command("agent", "worker model");
  assert.match(alone.log.at(-1)!, /Words 已停用/);
  await alone.command("agent", "main tools");
  assert.doesNotMatch(alone.log.at(-1)!, /enqueue_task/);
  await alone.command("thread", "new 昆虫");
  assert.match(alone.log.at(-1)!, /昆虫/);
  await alone.close();
});

test("青鸟注册 14 个带前缀的主命令，打开应用和读取统计不会新建任务", async (t) => {
  workspace(t);
  const previous = process.env.AOA_NEWS;
  process.env.AOA_NEWS = "on";
  t.after(() => {
    if (previous === undefined) delete process.env.AOA_NEWS;
    else process.env.AOA_NEWS = previous;
  });
  const ui = await boot(t, true);
  const names =
    "identity agent heartbeat thread inbox outbox timer memory goals permissions approvals app words news";
  assert.deepEqual(
    [...ui.commands.keys()].sort(),
    names
      .split(" ")
      .map((name) => "aoa:" + name)
      .sort(),
  );
  for (const name of ["words", "news", "timer", "app", "inbox", "approvals"]) await ui.command(name);
  assert.match(ui.log.at(-1)!, /没有待批准/);
  await ui.command("memory", "set likes 蜜蜂");
  await ui.command("memory");
  assert.match(ui.log.at(-1)!, /likes.*蜜蜂/);
  await ui.command("memory", "set words.likes 跑步");
  await ui.command("memory");
  assert.match(ui.log.at(-1)!, /words\.likes.*跑步/);
  assert.match(ui.log.at(-1)!, /蜜蜂/);
  await ui.command("timer");
  assert.match(ui.log.at(-1)!, /Words · 复习.*Words · 闲聊.*News · 调研/);
  await ui.command("timer", "pause");
  assert.match(ui.log.at(-1)!, /网页/);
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
  const batch = ["/help", "/apps", "/inbox", "/news 机器人", "/quiz", "/approvals", "你好"];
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
  const invalid = await boot(t, true);
  await invalid.command("app");
  assert.match(invalid.log.at(-1)!, /Telegram 未启动/);
  assert.equal(invalid.stopped, false);
  await invalid.close();
  const file = JSON.stringify({ telegram: { chatIds: ["7"], notify: true } });
  writeFileSync("context/channels.json", file);
  process.env.AOA_TELEGRAM = "off";
  process.env.AOA_NEWS_TELEGRAM = "on";
  const off = await boot(t, true);
  await off.command("app");
  assert.match(off.log.at(-1)!, /Telegram 已关闭/);
  assert.equal(polls, 0);
  await off.close();
  process.env.AOA_TELEGRAM = "on";
  const on = await boot(t, true);
  await t.waitFor(() => assert.equal(sent.length, 4), { timeout: 4000 });
  await on.command("app");
  assert.match(on.log.at(-1)!, /Telegram 收件与回执已开启/);
  assert.match(sent[0], /\/apps/);
  assert.doesNotMatch(sent[0], /\/news|\/quiz/);
  assert.match(sent[1], /暂无/);
  assert.match(sent[2], /Inbox/);
  assert.match(sent[3], /审批/);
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
  const unconfigured = await boot(t, true);
  assert.doesNotMatch(unconfigured.log.join("\n"), /Telegram/);
  await unconfigured.command("app");
  assert.match(unconfigured.log.at(-1)!, /Telegram 未配置/);
  assert.equal(polls, 0);
  await unconfigured.close();

  writeFileSync("context/channels.json", JSON.stringify({ telegram: { chatIds: ["7"], notify: true } }));
  const auto = await boot(t, true);
  await t.waitFor(
    async () => {
      await auto.command("app");
      assert.match(auto.log.at(-1)!, /Telegram 收件与回执已开启 · 管理私聊已开启/);
    },
    { timeout: 4000 },
  );
  assert.ok(polls >= 1);
  await auto.close();
});
