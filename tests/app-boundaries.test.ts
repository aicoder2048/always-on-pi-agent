import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { openDb, enqueue, mail, updateJob } from "../runtime/db.ts";
import { migrateFiles } from "../runtime/migrate.ts";
import { visibleWidth } from "@earendil-works/pi-tui";
import { openApp, type App } from "../runtime/capabilities.ts";
import { installApp, isPiNotice } from "./host-fixture.ts";

function copyWorkspace(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "aoa-v212-"));
  const cwd = process.cwd();
  const env = process.env;
  t.after(() => {
    process.env = env;
    process.chdir(cwd);
    rmSync(root, { recursive: true, force: true });
  });
  for (const part of [
    "runtime",
    "extensions",
    "apps",
    "core",
    "services",
    "channels",
    "just",
    "justfile",
    "package.json",
    "context/identity.example.md",
  ])
    cpSync(part, join(root, part), { recursive: true });
  // 随仓库的扩展工具清单另有测试，这里只看应用的工具。
  rmSync(join(root, "core/tools"), { recursive: true });
  symlinkSync(resolve("node_modules"), join(root, "node_modules"));
  process.chdir(root);
  process.env = {
    ...env,
    AOA_WEB: "on",
    AOA_IDENTITY: "create",
    AOA_UNIT: "day",
    AOA_NEWS_TTS: "off",
  };
  writeFileSync("context/words.txt", "apple: 苹果\nwalk: 走\n");
  return root;
}

async function boot(t: TestContext, mode = "print", broken = false) {
  const { mountHost } = await import(pathToFileURL(resolve("extensions/main.ts")).href);
  const commands = new Map<string, { handler(args: string): Promise<void> }>();
  const events = new Map<string, (event: unknown, ctx?: unknown) => Promise<void>>();
  const log: string[] = [];
  const unexpected = () => {
    throw new Error("不应发起外部调用");
  };
  const pi = {
    registerCommand(name: string, spec: { handler(args: string): Promise<void> }) {
      assert.ok(!commands.has(name), name);
      commands.set(name, spec);
    },
    on(name: string, callback: (event: unknown) => Promise<void>) {
      events.set(name, callback);
    },
    getThinkingLevel: () => "off",
    getSessionName: () => "test",
    registerEntryRenderer() {},
    registerMessageRenderer() {},
    appendEntry(_: string, content: unknown) {
      log.push(JSON.stringify(content));
    },
  };
  let url: URL;
  await mountHost(
    pi,
    {
      telegram: false,
      doubles: {
        news: {
          name: "example.org",
          model: "offline",
          search: unexpected,
          pick: unexpected,
          write: unexpected,
        },
      },
      async launch(path: string) {
        url = new URL(path);
      },
    },
  );
  const errors: string[] = [];
  type Factory = (tui: unknown, theme: unknown) => { render(width: number): string[] };
  let header: Factory;
  let footer: Factory;
  let dashboard: Factory;
  await events.get("session_start")!(
    {},
    {
      mode,
      isIdle: () => true,
      model: { provider: "local", id: "test" },
      ui: {
        setWidget(name: string, view: Factory) {
          if (name === "console") dashboard = view;
        },
        setHeader(view: Factory) {
          header = view;
        },
        setFooter(view: Factory) {
          footer = view;
        },
        setEditorComponent() {},
        onTerminalInput() {},
        getEditorText: () => "",
        notify(text: string) {
          if (isPiNotice(text)) return;
          errors.push(text);
        },
      },
      shutdown() {
        assert.fail(errors.join("\n"));
      },
    },
  );
  const close = async () => {
    await events.get("session_shutdown")!({});
  };
  t.after(close);
  // 预期有应用没启动成功时，只此一条提示。
  if (broken) assert.match(errors.splice(0).join("\n"), /^[^\n]*启动失败[^\n]*$/);
  assert.deepEqual(errors, []);
  return {
    close,
    commands,
    async answer(text: string) {
      await commands.get("aoa:words")!.handler("open");
      const headers = { origin: url.origin, "content-type": "application/json", cookie: "" };
      const post = (target: string, body: object) =>
        fetch(new URL(target, url), { method: "POST", headers, body: JSON.stringify(body) });
      const session = await post("session", { ticket: url.hash.slice(1) });
      headers.cookie = session.headers.get("set-cookie")!.split(";")[0];
      const {
        state: { quiz },
      } = await (await fetch(new URL("state", url), { headers })).json();
      const response = await post("action", {
        app: "words",
        action: "answer",
        objectId: String(quiz.id),
        requestId: "answer",
        args: { revision: quiz.revision, answer: text },
      });
      assert.equal(response.status, 200);
    },
    render(width: number, rows = 36) {
      const tui = { terminal: { rows }, requestRender() {} };
      const theme = { appearance: "dark", style: (text: string) => text, bold: (text: string) => text };
      const render = (factory: Factory) => factory(tui, theme).render(width);
      return { header: render(header), dashboard: render(dashboard), footer: render(footer) };
    },
    input: (text: string) => events.get("input")!({ text }),
    async run(name: string, args = "") {
      assert.ok(commands.has("aoa:" + name), name);
      const before = log.length;
      await commands.get("aoa:" + name)!.handler(args);
      assert.deepEqual(errors, []);
      return log.slice(before).join("\n");
    },
  };
}

for (const words of [false, true])
  for (const news of [false, true]) {
    test(`独立启动 Words=${words} News=${news}，移除未用的整个目录`, async (t) => {
      copyWorkspace(t);
      for (const [id, on] of [
        ["words", words],
        ["news", news],
      ] as const) {
        if (!on) renameSync("apps/" + id, id + ".absent");
      }
      if (!words) rmSync("context/words.txt");
      process.env.AOA_WORDS = "on";
      process.env.AOA_NEWS = "on";
      const check = spawnSync("node", ["just/preflight.ts"], { encoding: "utf8" });
      assert.equal(check.status, 0, check.stderr);
      const h = await boot(t);
      const apps = await h.run("help");
      assert.equal(apps.includes("/aoa:words"), words);
      assert.equal(apps.includes("/aoa:news"), news);
      assert.equal(h.commands.has("aoa:words"), words);
      assert.equal(h.commands.has("aoa:quiz"), false);
      assert.equal(h.commands.has("aoa:news"), news);
      assert.equal(h.commands.has("interest"), false);
      assert.equal(h.commands.has("aoa:bot"), true);
      assert.equal(h.commands.has("aoa:alwayson"), true);
      if (news) assert.match(await h.run("news"), /0 项调研中/);
      if (words) assert.match(await h.run("words"), /学习概览/);
      const identity = await h.run("bot", "identity");
      await h.run("bot", "goal new 观察候鸟");
      await h.run("bot", "thread new 昨天的聊天");
      await h.close();
      const again = await boot(t);
      assert.match(await again.run("bot", "thread"), /昨天的聊天/);
      assert.match(await again.run("bot", "goal"), /观察候鸟/);
      assert.ok((await again.run("bot", "identity")).includes(identity.match(/[a-f0-9-]{36}/)![0]));
      const db = new DatabaseSync("context/memory.db", { readOnly: true });
      try {
        assert.equal(db.prepare("SELECT count(*) n FROM model_calls").get()?.n, 0);
        for (const [table, active] of [
          ["progress", words],
          ["news_runs", news],
        ])
          assert.equal(!!db.prepare("SELECT 1 FROM sqlite_schema WHERE name=?").get(String(table)), active);
        assert.equal(db.prepare("SELECT pid FROM heartbeat").get()?.pid, process.pid);
      } finally {
        db.close();
      }
    });
  }

function addApp(command = "hello", allow = ["jobs", "mail"], id = "hello") {
  installApp(".", id, {
    allow,
    manifest: { capabilities: ["jobs", "mail"] },
    source: `
    export const commands={${command}:(_,api)=>"任务 #"+api.submit("greet","")};
    export const tasks={greet:()=>"固定回执"};
    export const summary=()=>"问候服务准备就绪";
  `,
  });
}

test("只加目录与登记，第三个应用通过宿主命令、任务和 Outbox 返回文本", async (t) => {
  copyWorkspace(t);
  process.env.AOA_WORDS = process.env.AOA_NEWS = "off";
  addApp();
  const h = await boot(t, "tui");
  assert.match(h.render(80).dashboard.join("\n"), /hello.*问候服务准备就绪/);
  const bento = h.render(140, 36).dashboard;
  assert.equal(bento.length, 15);
  assert.match(bento[11], /● hello.*◆ 渠道 · Telegram/);
  assert.match(bento[12], /问候服务准备就绪/);
  assert.match(bento[13], /\/aoa:hello/);
  const listing = await h.run("help");
  assert.match(listing, /\/aoa:hello.*应用 · Hello/);
  assert.match(await h.run("hello"), /任务 #1/);
  const db = new DatabaseSync("context/memory.db", { readOnly: true });
  t.after(() => db.close());
  await t.waitFor(
    () => assert.equal(db.prepare("SELECT status FROM inbox WHERE app='hello'").get()?.status, "done"),
    { timeout: 5000 },
  );
  assert.match(await h.run("alwayson", "inbox 1"), /固定回执/);
  assert.equal(db.prepare("SELECT status FROM outbox").get()?.status, "read");
});

for (const duplicate of [true, false])
  test(duplicate ? "拒绝覆盖已有命令，只停用这个应用" : "安装登记未准许的能力不可用，只停用这个应用", async (t) => {
    copyWorkspace(t);
    process.env.AOA_WORDS = process.env.AOA_NEWS = "off";
    if (duplicate) addApp("bot", undefined, "bot");
    else addApp("hello", ["mail"]);
    const h = await boot(t, "tui", true);
    assert.match(await h.run("help"), duplicate ? /启动失败.*重复.*bot/ : /启动失败.*未获准.*jobs/);
    if (!duplicate) assert.match(await h.run("hello"), /Hello 启动失败/);
    assert.match(await h.run("bot", "identity"), /使命/);
  });

test("同名任务、表、文件、未读和未声明能力互相隔离", async (t) => {
  copyWorkspace(t);
  const db = openDb(":memory:");
  t.after(() => db.close());
  const abort = new AbortController();
  const app: App = {
    id: "hello",
    version: 1,
    channels: ["tui"],
    capabilities: ["jobs", "mail", "storage", "files"],
    commands: {},
    tasks: { news: () => "hello" },
  };
  const runner = openApp(db, app, abort.signal);
  const other = openApp(db, { ...app, id: "other", capabilities: ["storage"] }, abort.signal);
  const job = enqueue(db, "news", { kind: "news" }, 1);
  mail(db, job, "news", "未读", "news");
  assert.throws(() => updateJob(db, "hello", job, "done", null, 1));
  assert.throws(() => runner.api.take(1));
  assert.throws(() => runner.api.submit("grade", ""));
  assert.throws(() => other.api.submit("news", ""));
  assert.equal("prepare" in runner.api, false);
  assert.equal("exec" in runner.api, false);
  other.api.put("secret", "other");
  assert.equal(runner.api.get("secret"), undefined);
  mkdirSync("context/apps/hello", { recursive: true });
  symlinkSync(resolve("context"), "context/apps/hello/link");
  for (const path of ["../news/file", "../../memory.db", "link/words.txt", "/etc/hosts"])
    assert.throws(() => runner.api.read(path), /非法|符号链接/);
  runner.api.submit("news", "test");
  await runner.poll();
  assert.equal(db.prepare("SELECT attempts FROM inbox WHERE app='news'").get()?.attempts, 0);
  assert.equal(db.prepare("SELECT status FROM outbox WHERE app='news'").get()?.status, "unread");
  assert.equal(runner.api.take(2), "hello");
  abort.abort();
  assert.throws(() => runner.api.submit("news", ""));
});

test("冲突保留两份文件，修复后迁移一次，后续修改不被旧文件覆盖", (t) => {
  copyWorkspace(t);
  const db = openDb(":memory:");
  t.after(() => db.close());
  const file = "context/apps/words/words.txt";
  mkdirSync("context/apps/words", { recursive: true });
  writeFileSync(file, "冲突");
  const migrate = () => migrateFiles(db, "words", { "context/words.txt": "words.txt" });
  assert.throws(migrate, /冲突/);
  assert.equal(readFileSync(file, "utf8"), "冲突");
  assert.match(readFileSync("context/words.txt", "utf8"), /apple/);
  rmSync(file);
  migrate();
  assert.match(readFileSync(file, "utf8"), /apple/);
  writeFileSync(file, "新词表");
  migrate();
  assert.equal(readFileSync(file, "utf8"), "新词表");
});

test("V2.1.1 旧库停用撤权、恢复第二题、交卷一次、重复迁移和整套回退", async (t) => {
  const sql = readFileSync("tests/fixtures/v211.sql", "utf8");
  const root = copyWorkspace(t);
  cpSync("context/identity.example.md", "context/identity.md");
  mkdirSync("context/reports/audio", { recursive: true });
  writeFileSync("context/reports/audio/1.mp3", "sample mp3");
  mkdirSync("context/.audio");
  writeFileSync("context/.audio/apple.mp3", "apple audio");
  writeFileSync("context/last-prompt.md", "旧提示");
  const old = new DatabaseSync("context/memory.db");
  old.exec(sql);
  const identity = String(old.prepare("SELECT agent_id FROM agent_identity").get()?.agent_id);
  old.close();
  cpSync("context", "before", { recursive: true });
  process.env.AOA_NEWS = process.env.AOA_WORDS = "off";
  const alone = await boot(t);
  assert.match(await alone.run("bot", "thread"), /Words 已停用 · 只读/);
  assert.match(await alone.run("bot", "goal G1"), /已暂停/);
  await alone.run("bot", "goal revoke G1 news");
  await alone.run("bot", "goal resume G1");
  assert.match(await alone.run("bot", "goal history"), /撤回 news/);
  assert.ok((await alone.run("bot", "identity")).includes(identity));
  await alone.close();
  assert.equal(existsSync("context/apps"), false);
  process.env.AOA_NEWS = "on";
  const news = await boot(t);
  assert.match(await news.run("bot", "goal G1"), /已撤回/);
  assert.match(await news.run("alwayson", "inbox"), /未读/);
  assert.ok(existsSync("context/apps/news/reports/1.html"));
  assert.equal(readFileSync("context/apps/news/reports/audio/1.mp3", "utf8"), "sample mp3");
  await news.close();
  process.env.AOA_NEWS = "off";
  process.env.AOA_WORDS = "on";
  const coach = await boot(t, "tui");
  assert.match(await coach.run("bot", "thread"), /第 2\/2 题/);
  assert.equal(readFileSync("context/apps/words/audio/apple.mp3", "utf8"), "apple audio");
  assert.equal(readFileSync("context/apps/words/last-prompt.md", "utf8"), "旧提示");
  assert.match(await coach.run("bot", "goal G1"), /规划剩余 2\/2/);
  const script = resolve("apps/words/tests/fixtures/pi.mjs");
  writeFileSync("pi", `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o700 });
  process.env.STUB_PI = "grade";
  process.env.PATH = root;
  await coach.answer("walk");
  const db = new DatabaseSync("context/memory.db", { readOnly: true });
  t.after(() => {
    if (db.isOpen) db.close();
  });
  await t.waitFor(
    () => assert.equal(db.prepare("SELECT status FROM inbox WHERE id=4").get()?.status, "done"),
    { timeout: 8000 },
  );
  assert.equal(
    JSON.parse(String(db.prepare("SELECT payload FROM inbox WHERE id=4").get()!.payload)).answer,
    "1. apple\n2. walk",
  );
  await coach.close();
  process.env.AOA_NEWS = "on";
  for (let i = 0; i < 2; i++) {
    const both = await boot(t);
    assert.ok((await both.run("bot", "identity")).includes(identity));
    await both.close();
    assert.equal(db.prepare("SELECT count(*) n FROM marks").get()?.n, 3);
    assert.equal(db.prepare("SELECT stage FROM progress WHERE word='apple'").get()?.stage, 2);
    assert.equal(db.prepare("SELECT count(*) n FROM inbox").get()?.n, 4);
    assert.equal(
      db.prepare("SELECT count(*) n FROM outbox WHERE app='news' AND status='unread'").get()?.n,
      1,
    );
    assert.equal(db.prepare("SELECT used FROM news_grants WHERE revoked IS NOT NULL").get()?.used, 1);
    assert.equal(db.prepare("SELECT cursor FROM news_telegram_offsets").get()?.cursor, 123);
  }
  db.close();
  renameSync("context", "upgraded");
  renameSync("before", "context");
  const restored = new DatabaseSync("context/memory.db", { readOnly: true });
  try {
    assert.equal(restored.prepare("SELECT agent_id FROM agent_identity").get()?.agent_id, identity);
    assert.equal(restored.prepare("SELECT count(*) n FROM marks").get()?.n, 1);
    assert.equal(restored.prepare("SELECT count(*) n FROM outbox WHERE status='unread'").get()?.n, 1);
    assert.equal(
      restored.prepare("SELECT count(*) n FROM pragma_table_info('inbox') WHERE name='app'").get()?.n,
      0,
    );
    assert.equal(readFileSync("context/.audio/apple.mp3", "utf8"), "apple audio");
  } finally {
    restored.close();
  }
});

test("目标命令按已启用的应用补全，Words 试验已冻结，旧授权与反馈仍可查可撤", async (t) => {
  copyWorkspace(t);
  mkdirSync("context/apps/words", { recursive: true });
  renameSync("context/words.txt", "context/apps/words/words.txt");
  const complete = (host: Awaited<ReturnType<typeof boot>>, prefix: string) => {
    const spec = host.commands.get("aoa:bot") as unknown as {
      getArgumentCompletions(prefix: string): { value: string }[] | null;
    };
    return spec.getArgumentCompletions("goal " + prefix)?.map((item) => item.value.replace(/^goal /, "")) ?? null;
  };
  process.env.AOA_WORDS = process.env.AOA_NEWS = "on";
  const both = await boot(t);
  await both.run("bot", "goal new 记住单词");
  assert.deepEqual(complete(both, "grant G1"), ["grant G1 news"]);
  assert.deepEqual(complete(both, "grant G1 n"), ["grant G1 news"]);
  assert.equal(complete(both, "grant G1 news 7"), null);
  assert.equal(complete(both, "revoke G1"), null);
  for (const prefix of ["fe", "plan", "retract"]) assert.equal(complete(both, prefix), null);
  const db = new DatabaseSync("context/memory.db");
  db.exec(`
    INSERT INTO inbox(id,app,kind,payload,status,created,updated) VALUES(50,'words','grade',
      '{"words":[{"word":"apple","meanings":["苹果"]}],"quiz":"1 | 中译英 | 苹果 | 水果","answer":"1. apple"}','done',1,1);
    INSERT INTO marks VALUES(50,'apple',1);
    INSERT INTO goal_grants(goal,app,action,scope,expires,calls)
      VALUES(1,'words','reduceHint','due-review',9999999999999,1);
    INSERT INTO goal_evidence(id,app,goal,body,created) VALUES(1,'words',1,'看到水果就猜到了',1);
    INSERT INTO goal_feedback(id,goal,grade,word,fingerprint,created,phase)
      VALUES(1,1,50,'apple','f',1,'saved');
  `);
  db.close();
  assert.match(await both.run("bot", "goal history E1"), /看到水果就猜到了/);
  assert.deepEqual(complete(both, "ret"), ["retract "]);
  assert.equal(complete(both, "plan"), null);
  assert.deepEqual(complete(both, "revoke G1"), ["revoke G1 words"]);
  await both.close();
  process.env.AOA_WORDS = process.env.AOA_NEWS = "off";
  const alone = await boot(t);
  assert.equal(complete(alone, "grant G1"), null);
  assert.deepEqual(complete(alone, "revoke G1"), ["revoke G1 words"]);
  assert.equal(complete(alone, "fe"), null);
  assert.match(await alone.run("bot", "goal history E1"), /看到水果就猜到了.*启用 words/s);
  assert.match(await alone.run("bot", "goal revoke G1 words"), /已撤回/);
});

test("Pi 扩展加载器与两个应用共享同一份宿主数据库句柄", async (t) => {
  const root = copyWorkspace(t);
  process.env.AOA_WORDS = process.env.AOA_NEWS = "on";
  process.env.AOA_NEWS_SOURCE = "hn";
  const { discoverAndLoadExtensions } = await import("@earendil-works/pi-coding-agent");
  const { extensions, errors, runtime } = await discoverAndLoadExtensions(
    [join(root, "extensions/main.ts")],
    root,
    join(root, "empty-agent"),
  );
  assert.deepEqual(errors, []);
  assert.equal(extensions.length, 1);
  const { handlers, commands } = extensions[0];
  runtime.getThinkingLevel = () => "off";
  runtime.appendEntry = () => {};
  const notices: string[] = [];
  const ctx = {
    mode: "print",
    ui: {
      setWidget() {},
      notify(message: string) {
        if (isPiNotice(message)) return;
        notices.push(message);
      },
    },
    shutdown() {
      assert.fail(notices.join("\n"));
    },
  };
  t.after(async () => {
    for (const close of handlers.get("session_shutdown") ?? []) await close({}, ctx);
  });
  for (const start of handlers.get("session_start")!) await start({}, ctx);
  assert.deepEqual(notices, []);
  for (const name of ["bot", "alwayson", "agent", "help", "news", "words"])
    assert.ok(commands.has("aoa:" + name), name);
  const db = new DatabaseSync("context/memory.db", { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT pid FROM heartbeat").get()?.pid, process.pid);
    assert.equal(db.prepare("SELECT count(*) n FROM model_calls").get()?.n, 0);
  } finally {
    db.close();
  }
});

test("Pi 扩展加载器里更换应用，读到新代码，仍共用同一份宿主", async (t) => {
  const root = copyWorkspace(t);
  installApp(root, "tea", { allow: [], source: `import { openDb } from "../../runtime/db.ts"; import { leaf } from "./leaf.ts";
    export { leaf, openDb }; export const late = async () => (await import("./late.ts")).late; export const start = () => ({});` });
  const write = (leaf: string) => {
    writeFileSync("apps/tea/leaf.ts", `export const leaf = "${leaf}";`);
    writeFileSync("apps/tea/late.ts", `export const late = "${leaf}";`);
  };
  write("甲");
  writeFileSync("extensions/swap.ts", `import { openDb } from "../runtime/db.ts"; import { loadApp, reloadApp } from "../runtime/registry.ts";
    export default () => { globalThis.swap = { openDb, loadApp, reloadApp }; };`);
  const { discoverAndLoadExtensions } = await import("@earendil-works/pi-coding-agent");
  const { errors } = await discoverAndLoadExtensions([join(root, "extensions/swap.ts")], root, join(root, "empty-agent"));
  assert.deepEqual(errors, []);
  type Tea = { leaf: string; openDb: unknown; late(): Promise<string> };
  const swap = (globalThis as unknown as { swap: { openDb: unknown; loadApp(id: string): Promise<Tea>; reloadApp(id: string): Promise<Tea> } }).swap;
  const first = await swap.loadApp("tea");
  write("乙");
  const second = await swap.reloadApp("tea");
  assert.deepEqual([first.leaf, second.leaf, await second.late()], ["甲", "乙", "乙"]);
  assert.ok(first.openDb === swap.openDb && second.openDb === swap.openDb);
  writeFileSync("apps/tea/leaf.ts", "写坏了(");
  await assert.rejects(swap.reloadApp("tea"));
  write("丙");
  assert.equal((await swap.reloadApp("tea")).leaf, "丙");
});

for (const words of [false, true])
  for (const news of [false, true]) {
    test(`控制台宽窄屏与应用独立 · Words=${words} News=${news}`, async (t) => {
      copyWorkspace(t);
      process.env.AOA_WORDS = words ? "on" : "off";
      process.env.AOA_NEWS = news ? "on" : "off";
      const h = await boot(t, "tui");
      for (const width of [36, 64, 110, 180]) {
        const { header, dashboard, footer } = h.render(width);
        assert.ok([...header, ...dashboard, ...footer].every((line) => visibleWidth(line) <= width));
        assert.match(header.join(""), /青鸟.*心跳.*运行.*长期目标/);
        for (const label of ["Permissions", "待审批", "Outbox", "未读", "Inbox", "Timer", "Memory"])
          assert.ok(dashboard.join("").includes(label));
        assert.match(footer.join(""), /输入 → 聊天.*会话/);
        if (width >= 64) assert.match(dashboard.join(""), /test:off/);
        assert.equal(dashboard.join("").includes("words"), words);
        assert.equal(dashboard.join("").includes("news"), news);
        if (!words)
          assert.doesNotMatch([...header, ...dashboard, ...footer].join(""), /Words|单词|教练|复习|\/quiz/);
      }
      const apps = await h.run("help");
      assert.doesNotMatch(apps, /\/quiz|\/aoa:quiz/);
      assert.doesNotMatch(apps, /\/interest|\/reports|\/app open news/);
      assert.equal(/aoa:words[^}]*open/.test(apps), words);
      assert.equal(/aoa:news[^}]*open/.test(apps), news);
      process.env.AOA_WEB = "off";
      assert.doesNotMatch(await h.run("help"), /· open/);
      if (news) assert.match(await h.run("news", "open"), /已关闭/);
      if (words) assert.match(await h.run("words", "open"), /已关闭/);
      await h.run("bot", "thread new 聊天主题");
      assert.match(h.render(36, 18).footer.join(""), /输入 → 聊天.*聊天主题/);
    });
  }

test("答题时到达简报，控制台输入去向不变，回查任务不消费未读", async (t) => {
  copyWorkspace(t);
  process.env.AOA_WORDS = process.env.AOA_NEWS = "on";
  const h = await boot(t, "tui");
  const db = new DatabaseSync("context/memory.db");
  t.after(() => db.close());
  const { reviews } = await import(pathToFileURL(resolve("apps/words/database/memory.ts")).href);
  const quiz = enqueue(db, "words", { kind: "quiz", words: reviews(db), source: "command" });
  db.prepare("UPDATE inbox SET status='done' WHERE id=?").run(quiz);
  mail(db, quiz, "quiz", "1 | 中译英 | 苹果 | 水果\n2 | 中译英 | 走 | 动词", "words");
  await h.run("alwayson", "inbox " + String(quiz));
  const before = h.render(80).footer;
  assert.match(h.render(80).dashboard.join(""), new RegExp(`#${quiz}.*已完成`));
  assert.match(before.join(""), /输入 → 聊天/);
  const job = enqueue(db, "news", { kind: "news" });
  db.prepare("UPDATE inbox SET status='done' WHERE id=?").run(job);
  mail(db, job, "news", "简报", "news");
  await h.run("agent", `log ${job}`);
  assert.deepEqual(h.render(80).footer, before);
  assert.match(h.render(36, 18).dashboard.join(""), /Outbox 1 项未读/);
  for (const [width, height] of [
    [36, 18],
    [64, 24],
    [80, 24],
    [110, 32],
    [160, 48],
  ]) {
    const { dashboard, footer } = h.render(width, height);
    const panel = dashboard.join("\n");
    assert.match(panel, new RegExp(`#${job}.*已完成`), panel);
    assert.match(panel, /已完成/);
    assert.match(panel, /\/aoa:words open/);
    assert.match(panel, /\/aoa:news/);
    assert.match(panel, /alwayson inbox/);
    assert.ok(dashboard.length <= (height < 24 ? 7 : width >= 116 && height >= 30 ? 15 : 10), panel);
    assert.ok(
      [...dashboard, ...footer].every((line) => visibleWidth(line) <= width),
      panel,
    );
    if (width >= 116 && height >= 30) {
      assert.equal(dashboard.length, 15, panel);
      assert.match(panel, /青鸟 · 本体/);
      assert.match(panel, /主 Agent · 四大基石/);
      assert.match(panel, /子 Agents · 角色/);
      for (const title of ["Timer · 唤醒", "Inbox · 队列", "Outbox · 送达", "Memory · 记忆", "Permissions"]) {
        assert.ok(panel.includes(title), `missing ${title}`);
      }
      assert.match(panel, new RegExp(`words .*#${quiz} .*已完成`));
      assert.match(panel, new RegExp(`news .*#${job} .*已完成`));
      assert.match(panel, /渠道 · Telegram/);
      assert.match(panel, /\/aoa:news open/);
      assert.doesNotMatch(panel, /\/reports|\/interest|\/app open news/);
    } else if (width >= 100 && height >= 24) {
      assert.equal(dashboard.length, 10, panel);
      assert.match(panel, /青鸟 · 本体/);
      assert.match(panel, /智能体 · 四大基石/);
      assert.match(panel, /Always-On · 五大机制/);
      assert.match(panel, /启动应用 · 渠道/);
      assert.match(panel, new RegExp(`words .*#${quiz} .*已完成`));
      assert.match(panel, new RegExp(`news .*#${job} .*已完成`));
      assert.match(panel, /\/aoa:news open/);
      assert.doesNotMatch(panel, /\/reports|\/interest|\/app open news/);
    }
  }
  assert.equal(db.prepare("SELECT count(*) AS n FROM model_calls").get()?.n, 0);
  assert.equal(db.prepare("SELECT status FROM outbox WHERE app='news'").get()?.status, "unread");
  await h.answer("apple");
  assert.match(h.render(80).footer.join(""), /输入 → 聊天/);
  assert.equal(db.prepare("SELECT status FROM outbox WHERE app='news'").get()?.status, "unread");
});

test("控制台只显示已启用应用的任务，窄屏优先显示审批操作", async (t) => {
  copyWorkspace(t);
  process.env.AOA_WORDS = "on";
  process.env.AOA_NEWS = process.env.AOA_WEB = "off";
  const h = await boot(t, "tui");
  const db = new DatabaseSync("context/memory.db");
  t.after(() => db.close());
  const visible = enqueue(db, "words", { kind: "quiz" });
  updateJob(db, "words", visible, "waiting", null, Date.now());
  const hidden = enqueue(db, "news", { kind: "news" });
  updateJob(db, "news", hidden, "done", null, Date.now());
  await h.run("alwayson", "heartbeat");
  for (const width of [36, 64, 80, 110, 160]) {
    const { dashboard, footer } = h.render(width, 18);
    const text = dashboard.join("\n");
    assert.match(text, /1 项待审批.*alwayson inbox/);
    assert.ok(text.includes(`inbox ${visible}`), text);
    assert.doesNotMatch(text, /news|\/app open/);
    assert.ok([...dashboard, ...footer].every((line) => visibleWidth(line) <= width));
  }
});

type Card = { title: string; badge?: string; hint?: string; rows: { label?: string; text: string }[] };
/** 去掉时刻，留下可比较的行。 */
const lines = (output: string) =>
  (JSON.parse(output) as Card).rows
    .filter((row) => row.text)
    .map(({ label, text }) => [label, text.replace(/ · 下次.*/, "")].filter(Boolean).join("："));

for (const words of [false, true])
  for (const news of [false, true])
    test(`智能体、定时、权限和记忆只列已启用的应用 · Words=${words} News=${news}`, async (t) => {
      copyWorkspace(t);
      process.env.AOA_WORDS = words ? "on" : "off";
      process.env.AOA_NEWS = news ? "on" : "off";
      const h = await boot(t, "tui");
      const agents = await h.run("agent");
      assert.equal(JSON.parse(agents).badge, `1 主 + ${Number(words) + Number(news)} 子`);
      assert.equal(/worker：单词教练 · 豆芽/.test(lines(agents).join("\n")), words);
      assert.equal(/researcher：调研与撰写助手/.test(lines(agents).join("\n")), news);
      assert.deepEqual(lines(await h.run("agent", "main tools")), words
        ? ["放行 allow：enqueue_task", "用途：把请求交给 Inbox，等待子 Agent 执行。"]
        : ["无 · 当前无启用的主工具"]);

      const prompt = lines(await h.run("agent", "main prompt")).join("\n");
      assert.doesNotMatch(prompt, /<!--/);
      assert.equal(/搭档是单词教练豆芽.*enqueue_task/s.test(prompt), words);
      assert.equal(/没有可调用的工具/.test(prompt), false);
      if (!words) assert.doesNotMatch(prompt, /words|news|单词|豆芽|简报/i);

      const timers = [
        ...(words ? ["Words · 复习：每天 19:00", "Words · 闲聊：每 2 小时"] : []),
        ...(news ? ["News · 调研：运行 0 · 暂停 0"] : []),
      ];
      const timer = await h.run("alwayson", "timer");
      assert.deepEqual(lines(timer), ["宿主 · 每日检查：每天 08:00（已关闭）", ...timers]);
      assert.equal(
        JSON.parse(timer).hint,
        [words && "/aoa:words open → 设置", news && "/aoa:news open → 定时计划"].filter(Boolean).join("    "),
      );
      const pulse = lines(await h.run("alwayson", "heartbeat"));
      for (const row of timers) assert.ok(pulse.includes("应用定时：" + row.replace("：", " · ")), row);
      assert.equal(pulse.some((row) => /应用定时.*已停用/.test(row)), !timers.length);

      const permissions = JSON.parse(await h.run("alwayson", "permission")) as Card;
      const labels = permissions.rows.filter((row) => !row.text).map((row) => row.label);
      assert.deepEqual(labels, [
        "本体权限边界",
        ...(words ? ["应用权限 · Words"] : []),
        ...(news ? ["应用权限 · News"] : []),
      ]);
      assert.equal(permissions.rows.some((row) => row.text === "delete_word"), words);

      const saved = await h.run("alwayson", "memory set words.likes 大象");
      assert.match(saved, words ? /已记住 words\.likes/ : /请先启用 words/);
      assert.match(await h.run("alwayson", "memory set news.topic 蜜蜂"), news ? /没有可设置的偏好/ : /请先启用 news/);
      await h.run("alwayson", "memory set hobby 观察蜜蜂");
      assert.deepEqual(lines(await h.run("alwayson", "memory")), ["hobby：观察蜜蜂", ...(words ? ["words.likes：大象"] : [])]);
    });

test("第三方应用按契约提供提示词、子智能体、定时、权限、记忆、任务文案和启动检查，不改宿主", async (t) => {
  copyWorkspace(t);
  process.env.AOA_WORDS = process.env.AOA_NEWS = "off";
  installApp(".", "garden", {
    allow: ["jobs", "storage"],
    source: `
    import { existsSync } from "node:fs";
    import type { AppHost, AppRuntime } from "../../runtime/app-api.ts";
    const id="garden";
    export const commands={ water: { description: "给花浇水" } };
    export const tasks={ water: () => "浇好了" };
    export const jobLabels={ water: "花园 → 浇水" };
    export function preflight() { if (!existsSync("context/seeds.txt")) throw new Error("缺少种子"); }
    export function start({ api }: AppHost): AppRuntime {
      const row = { id: "gardener", app: id, role: "Gardener", title: "园丁", summary: "照看花草" };
      return {
        summary: () => "三盆花",
        run: (command, args) => command + " #" + api.submit("water", args),
        prompt: () => "你也照看花园。{植物名字}",
        timers: () => [{ label: "花园 · 浇水", text: "每天 08:00" }],
        permissions: () => [{ label: "水壶", text: "只浇水" }],
        agents: () => [{ ...row, model: "local/rose:off", modelHint: "", promptPath: "", promptParagraphs: ["照看"],
          contextSummary: "花", contextRows: [], contextHint: "", toolsSummary: "无", toolsRows: [], toolsHint: "" }],
        notes: { list: () => ({ soil: api.get("soil") ?? "未测" }), set: (key, value) => api.put(key, value) },
      };
    }
  `,
  });
  const preflight = () => spawnSync("node", ["just/preflight.ts"], { encoding: "utf8" });
  const unready = preflight();
  assert.deepEqual([unready.status, unready.stderr], [0, ""]);
  writeFileSync("context/seeds.txt", "玫瑰");
  const passed = preflight();
  assert.deepEqual([passed.status, passed.stderr], [0, ""]);
  assert.equal(unready.stdout, passed.stdout);
  const code = readFileSync("apps/garden/index.ts", "utf8");
  writeFileSync("apps/garden/index.ts", "写坏了(");
  const unreadable = preflight();
  assert.deepEqual([unreadable.status, unreadable.stderr], [0, ""]);
  assert.equal(unreadable.stdout, passed.stdout);
  writeFileSync("apps/garden/index.ts", code);
  const h = await boot(t, "tui");
  assert.match(await h.run("help"), /garden.*water/);
  assert.match(await h.run("garden"), /三盆花/);
  assert.match(await h.run("agent"), /gardener.*园丁/);
  assert.match(await h.run("agent", "gardener model"), /rose/);
  assert.match(await h.run("agent", "main prompt"), /你也照看花园。\{植物名字\}/);
  assert.deepEqual(lines(await h.run("alwayson", "timer")), ["宿主 · 每日检查：每天 08:00（已关闭）", "花园 · 浇水：每天 08:00"]);
  assert.match(await h.run("alwayson", "permission"), /应用权限 · Garden.*只浇水/);
  assert.match(await h.run("alwayson", "memory set garden.soil 偏酸"), /已记住/);
  assert.match(await h.run("alwayson", "memory"), /garden\.soil.*偏酸/);
  assert.match(await h.run("garden", "water 月季"), /water #1/);
  assert.match(await h.run("alwayson", "inbox"), /花园 → 浇水/);
});

test("应用关闭时直接抛错也以 Promise 返回，不打断其他应用收尾", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const app: App = {
    id: "garden",
    version: 1,
    capabilities: [],
    channels: [],
    start: () => ({
      close() {
        throw new Error("水管漏水");
      },
    }),
  };
  const runner = openApp(db, app, t.signal);
  const closing = runner.close();
  await assert.rejects(closing, /水管漏水/);
});

for (const words of ["on", "off"])
  test(`宿主实际发给主模型的系统提示词与 /aoa:agent 一致 · Words=${words}`, async (t) => {
    const root = copyWorkspace(t);
    process.env.PI_CODING_AGENT_DIR = join(root, "empty-agent"); // 没有账号，请求在联网前失败
    process.env.AOA_WORDS = words;
    process.env.AOA_NEWS = "off";
    const h = await boot(t, "tui");
    await h.input("你好");
    const db = new DatabaseSync("context/memory.db", { readOnly: true });
    t.after(() => db.close());
    let sent = "";
    await t.waitFor(() => {
      sent = String(db.prepare("SELECT system_prompt p FROM last_prompts WHERE agent_key='main'").get()?.p ?? "");
      assert.ok(sent);
    });
    assert.equal(sent.includes("enqueue_task"), words === "on");
    assert.equal(sent.includes("没有可调用的工具"), false);
    const card: Card = JSON.parse(await h.run("agent", "main prompt"));
    const shown = card.rows.map((row) => row.text).join("\n");
    for (const line of sent.split("\n").filter(Boolean)) assert.ok(shown.includes(line), line);
  });

test("应用轮询时异步抛错只提示，任务照常执行", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const app: App = {
    id: "garden",
    version: 1,
    capabilities: ["jobs", "mail"],
    channels: [],
    tasks: { water: () => "浇好了" },
    start: () => ({
      async poll() {
        throw new Error("水压不足");
      },
    }),
  };
  const runner = openApp(db, app, t.signal);
  runner.api.submit("water", "");
  await assert.rejects(Promise.resolve(runner.poll()), /水压不足/);
  await t.waitFor(() => assert.equal(db.prepare("SELECT body FROM outbox").get()?.body, "浇好了"));
});

test("任务函数迟来的抛错只影响它自己那一次", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const fails: ((error: Error) => void)[] = [];
  const app: App = {
    id: "garden",
    version: 1,
    capabilities: ["jobs"],
    channels: [],
    tasks: { water: () => new Promise<string>((_, reject) => fails.push(reject)) },
  };
  const runner = openApp(db, app, t.signal);
  const outcome = async (sql: string) => {
    const id = runner.api.submit("water", "");
    const done = runner.poll();
    db.prepare(sql).run(id);
    fails.at(-1)!(new Error("水管漏水"));
    await done;
    return { ...db.prepare("SELECT status,error FROM inbox WHERE id=?").get(id)! };
  };
  assert.deepEqual(await outcome("UPDATE inbox SET status='cancelled' WHERE id=?"), { status: "cancelled", error: null });
  assert.deepEqual(await outcome("UPDATE inbox SET attempts=attempts+1 WHERE id=?"), { status: "running", error: null });
  assert.deepEqual(await outcome("UPDATE inbox SET updated=updated WHERE id=?"), {
    status: "failed",
    error: "Error: 水管漏水",
  });
});

test("启动返回类实例时报错，不会悄悄丢掉它的方法", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  class Garden {
    prompt() {
      return "种花";
    }
  }
  const app: App = { id: "garden", version: 1, capabilities: [], channels: [], start: () => new Garden() };
  assert.throws(() => openApp(db, app, t.signal), /garden.*普通对象/);
});
