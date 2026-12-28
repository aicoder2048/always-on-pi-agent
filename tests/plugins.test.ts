import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import ts from "typescript";
import { nextMail, workspace, type FixtureApp } from "./host-fixture.ts";

// 解耦的完成标准，见 docs/specs/app-decoupling.md 第 9 节。「不点名」「不偷引」在 dependencies.test.ts。

const appFiles = (root: string) =>
  readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((file) => file.isFile() && /\.(ts|mjs)$/.test(file.name))
    .map((file) => join(file.parentPath, file.name));

test("删得掉 · 移走全部应用后，宿主仍能通过类型检查", (t) => {
  workspace(t, {}, {});
  rmSync("apps/words", { recursive: true });
  rmSync("apps/news", { recursive: true });
  const { compilerOptions } = JSON.parse(readFileSync(join(import.meta.dirname, "../tsconfig.json"), "utf8"));
  const include = ["core", "runtime", "channels", "services", "extensions", "just"];
  writeFileSync("tsconfig.json", JSON.stringify({ compilerOptions, include }));
  const check = spawnSync(process.execPath, ["node_modules/typescript/bin/tsc", "--noEmit"], { encoding: "utf8" });
  assert.equal(check.status, 0, check.stdout);
});

test("删得掉 · 移走全部应用后，青鸟照常启动、聊天和退出", async (t) => {
  const c = workspace(t, { AOA_WORDS: "on", AOA_NEWS: "on" }, {});
  rmSync("apps/words", { recursive: true });
  rmSync("apps/news", { recursive: true });
  const h = await c.boot();
  assert.match(await h.command("help"), /"\/aoa:agent".*"\/aoa:help"/);
  c.replies.push("你好呀");
  h.input("你好");
  await c.until(() => assert.match(c.log.at(-1)!, /你好呀/));
  await h.close();
  assert.deepEqual(c.notices, []);
});

test("不加载 · 停用全部应用后，不执行应用文件、不建应用数据表，提示词不提应用", async (t) => {
  const c = workspace(t, { AOA_WORDS: "off", AOA_NEWS: "off" }, {});
  const tables = new Set<string>();
  for (const path of appFiles("apps")) {
    if (!path.includes("/tests/"))
      for (const [, name] of readFileSync(path, "utf8").matchAll(/CREATE TABLE (?:IF NOT EXISTS )?(\w+)/g)) tables.add(name);
    writeFileSync(path, traced);
  }
  assert.ok(tables.has("progress") && tables.has("news_runs"), [...tables].join());
  const h = await c.boot();
  c.replies.push("你好呀");
  h.input("你好");
  await c.until(() => assert.match(c.log.at(-1)!, /你好呀/));
  assert.equal(existsSync("executed"), false);
  const created = c.db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(({ name }) => String(name));
  assert.deepEqual(created.filter((name) => tables.has(name)), []);
  assert.doesNotMatch(JSON.stringify(c.requests[0].messages), /words|news|单词|豆芽|简报/i);
});

/** 一执行就留下记号的应用。 */
const traced = `
  import { writeFileSync } from "node:fs";
  writeFileSync("executed", "");
`;
const rejected: Record<string, FixtureApp & { reason: RegExp }> = {
  声明了未获准的能力: {
    allow: ["jobs"],
    manifest: { capabilities: ["jobs", "database"] },
    source: traced,
    reason: /未获准使用 database/,
  },
  "没有 app.json": { allow: [], manifest: null, source: traced, reason: /缺少 apps\/sly\/app\.json/ },
  清单冒用其他应用的标识: {
    allow: [],
    manifest: { id: "words" },
    source: traced,
    reason: /apps\/sly\/app\.json.*id/,
  },
  清单缺项: { allow: [], manifest: { version: "1" }, source: traced, reason: /apps\/sly\/app\.json.*version/ },
};

for (const [name, { reason, ...sly }] of Object.entries(rejected))
  test(`越不了权 · ${name}，不执行应用代码，不挡启动，宿主说明原因`, async (t) => {
    const c = workspace(t, { AOA_WORDS: "off" }, { sly });
    writeFileSync("pi", `#!/bin/sh\necho ${JSON.parse(readFileSync("package.json", "utf8")).engines.pi}\n`, { mode: 0o700 });
    const check = spawnSync(process.execPath, ["just/preflight.ts"], { encoding: "utf8" });
    assert.equal(check.status, 0, check.stderr);
    assert.equal(check.stderr, "");
    const h = await c.boot();
    assert.match(await h.command("help"), reason);
    assert.equal(existsSync("executed"), false);
  });

test("越不了权 · 代码自称的能力与清单不符时不启用", async (t) => {
  const source = `export const capabilities = ["jobs", "database"]; export const start = () => ({});`;
  const c = workspace(t, { AOA_WORDS: "off" }, { sly: { allow: ["jobs"], source } });
  const h = await c.boot();
  assert.match(await h.command("help"), /Sly[^}]*启动失败.*capabilities.*app\.json/);
});

test("越不了权 · 没有登记的目录不会加载，也不出现在应用清单里", async (t) => {
  const c = workspace(t, { AOA_WORDS: "off" }, { sly: { allow: [], source: traced } });
  cpSync("apps/sly", "apps/stray", { recursive: true });
  rmSync("apps/sly", { recursive: true });
  const h = await c.boot();
  assert.doesNotMatch(await h.command("help"), /stray/i);
  assert.equal(h.commands.has("aoa:stray"), false);
  assert.equal(existsSync("executed"), false);
});

test("停用的应用也能从清单读到名称，不必执行代码", async (t) => {
  const manifest = { name: "狡猾花园" };
  const c = workspace(t, { AOA_WORDS: "off", AOA_SLY: "off" }, { sly: { allow: [], manifest, source: traced } });
  const h = await c.boot();
  assert.doesNotMatch(await h.command("help"), /sly/);
  c.db.exec("INSERT INTO inbox(app,kind,payload,status,created,updated) VALUES('sly','x','{}','done',1,1)");
  assert.match(await h.command("alwayson", "inbox 1"), /狡猾花园/);
  assert.equal(existsSync("executed"), false);
});

const fixture = join(import.meta.dirname, "fixtures/atlas");
const atlas = (): FixtureApp => {
  const manifest = JSON.parse(readFileSync(join(fixture, "app.json"), "utf8"));
  const source = readFileSync(join(fixture, "index.ts"), "utf8").replace("../../../runtime/", "../../runtime/");
  return { allow: manifest.capabilities, manifest, source };
};

/** 契约类型里写出的成员名。 */
function members(type: string) {
  const file = ts.createSourceFile("app-api.ts", readFileSync(join(import.meta.dirname, "../runtime/app-api.ts"), "utf8"), 99);
  const names: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isTypeLiteralNode(node))
      for (const member of node.members) if (member.name && ts.isIdentifier(member.name)) names.push(member.name.text);
    if (ts.isIntersectionTypeNode(node)) node.types.forEach(visit);
  };
  for (const node of file.statements) if (ts.isTypeAliasDeclaration(node) && node.name.text === type) visit(node.type);
  assert.ok(names.length, type);
  return names;
}

test("接得上 · 示例应用用到契约的每个成员", () => {
  const used = new Set<string>();
  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node)) used.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile("index.ts", atlas().source, 99));
  // 这三项是不写 start 时的简单写法，由 app-boundaries 的 hello 和 telegram-router 的用例覆盖。
  const simple = ["summary", "telegram", "telegramActions"];
  const contract = [
    ...members("AppModule").filter((name) => !simple.includes(name)),
    ...["AppHost", "HostContext", "AppRuntime", "AppMail"].flatMap(members),
  ];
  assert.deepEqual(contract.filter((name) => !used.has(name)), []);
});

test("接得上 · 示例应用的每个成员都由宿主接通，宿主代码零改动", async (t) => {
  const c = workspace(
    t,
    { AOA_WORDS: "off", AOA_TELEGRAM: "on", AOA_TELEGRAM_CHAT: "off", TELEGRAM_BOT_TOKEN: "123:stub" },
    { atlas: atlas() },
  );
  writeFileSync(
    "context/channels.json",
    JSON.stringify({ telegram: { chatIds: ["7"], notify: true, tailscaleReports: "mac.example.ts.net" } }),
  );
  let h = await c.boot();
  const stored = (key: string) =>
    c.db.prepare("SELECT value FROM app_records WHERE app='atlas' AND key=?").get(key)?.value;
  assert.match(c.notices.join("\n"), /站点 mac\.example\.ts\.net/);
  assert.match(await h.command("help"), /地图册.*pin.*route.*湖边/);
  assert.equal(stored("environment"), "atlas true day true 正式");
  await c.until(() => assert.match(c.notices.join("\n"), /比例尺不准/));

  assert.match(await h.command("atlas", "route 去山顶"), /route 去山顶 · 模型 1 · Telegram.* · 网页 true/);
  assert.match(await h.command("agent"), /cartographer.*制图师/);
  assert.match(await h.command("alwayson", "timer"), /地图册 · 校准.*\/aoa:atlas open → 校准/);
  assert.match(await h.command("alwayson", "permission"), /应用权限 · 地图册.*只画地图/);
  await h.command("alwayson", "memory set atlas.scale 1比100");
  assert.match(await h.command("alwayson", "memory"), /atlas\.scale.*1比100/);

  c.replies.push({ tool: "draw_map", args: { place: "加急山顶" } }, "画了", "山顶那张画完了");
  h.input("画一张");
  await c.until(() => assert.match(c.log.join("\n"), /新地图.*画好了 加急山顶/));
  assert.match(JSON.stringify(c.requests[0]), /你会画地图/);
  await c.until(() => assert.equal(c.count("inbox WHERE app='atlas' AND status='done'"), 1));
  await c.until(() => assert.match(c.log.join("\n"), /山顶那张画完了/));
  assert.match(await h.command("alwayson", "inbox"), /地图册 → 绘图/);
  const stats = await h.command("atlas");
  assert.ok(stats, c.notices.join("\n"));
  assert.deepEqual(c.render(JSON.parse(stats), 60), ["1 张地图 · 宽 60"]);
  const page = await h.browser("atlas");
  assert.deepEqual(await page.state(), { maps: 1 });
  assert.equal(await page.act("archive", 1, {}, "1"), "已archive");

  await h.command("atlas", "pin 湖边");
  await c.until(() => assert.equal(c.count("outbox WHERE status='unread'"), 1));
  assert.match(await h.command("alwayson", "outbox"), /新地图.*画好了 湖边/);
  await c.until(() => assert.match(c.sent.join("\n"), /📍 画好了 湖边/));
  assert.match(await h.command("alwayson", nextMail(c.db)), /画好了 湖边/);
  assert.equal(c.count("outbox WHERE status='unread'"), 0);

  await h.command("bot", "goal new 走遍群山");
  assert.match(c.notices.at(-1)!, /重新核对目标/);
  assert.match(await h.command("bot", "goal G1"), /可以为这个目标画图/);
  assert.match(await h.command("bot", "goal grant G1 atlas 3"), /G1 准画 3 张/);
  await h.command("bot", "goal pause G1");
  assert.equal(stored("goal-changes"), "1");

  c.telegram(5, "/map");
  await c.until(() => assert.ok(c.sent.includes("地图在这里")));

  c.db.exec(`INSERT INTO app_records VALUES('atlas','drawing','1')`);
  assert.match(await h.command("bot", "thread"), /第 1 笔/);
  c.db.exec(`INSERT INTO inbox(id,app,kind,payload,status,pending_action,created,updated) VALUES
    (90,'atlas','draw','{}','waiting','{"tool":"burn","input":{}}',1,1),
    (91,'atlas','draw','{}','unknown',NULL,1,1)`);
  assert.match(await h.command("atlas", "湖边"), /打算画 湖边/);
  assert.match(await h.command("atlas", "重画图例"), /在换了/);
  await c.until(() => assert.equal(stored("applied"), "1"));
  assert.match(await h.command("atlas", "!"), /用法.*\/aoa:atlas 湖边/);
  assert.match(await h.command("alwayson", "inbox stop 90"), /地图 #90 停笔/);
  assert.match(await h.command("alwayson", "inbox deny 90"), /地图 #90 不画/);
  assert.match(await h.command("alwayson", "inbox resolve 91 confirm"), /地图 #91 按没画成处理/);
  assert.equal(stored("resolved"), "1");

  c.replies.push({ tool: "draw_map", args: { place: "迷路" } }, { hang: true });
  h.input("再画一张");
  await c.until(() => assert.equal(c.requests.length, 5));
  await h.close();
  assert.match(c.log.join("\n"), /收到退出信号[\s\S]*地图册已收好/);

  h = await c.boot();
  assert.match(c.log.join("\n"), /运行中断。已创建任务 #\d+。/);
  await h.close();
  writeFileSync("context/no-paper", "");
  h = await c.boot();
  assert.match(await h.command("help"), /地图册[^}]*启动失败.*没有纸了/);
});

test("不丢数据 · V2.1.1 旧库升级、停用再启用后，身份、目标、未读、进度和简报编号不变，News 旧授权只停一次", async (t) => {
  const c = workspace(t, { AOA_IDENTITY: "", AOA_WORDS: "on", AOA_NEWS: "on" }, {});
  cpSync("context/identity.example.md", "context/identity.md");
  rmSync("context/apps", { recursive: true });
  writeFileSync("context/words.txt", "apple: 苹果\nwalk: 步行\n");
  mkdirSync("context/reports", { recursive: true });
  const old = new DatabaseSync("context/memory.db");
  old.exec(readFileSync(join(import.meta.dirname, "fixtures/v211.sql"), "utf8"));
  const kept = {
    身份: "agent_id FROM agent_identity",
    目标: "id, objective, state FROM goals",
    授权: "id, goal, expires, calls, revoked FROM goal_grants WHERE id=1",
    "News 授权": "id, goal, source, interests, due, expires, rounds, used, cursor FROM news_grants",
    未读: "id, job_id, kind, body FROM outbox WHERE status='unread' ORDER BY id",
    任务: "id, kind, status FROM inbox ORDER BY id",
    进度: "* FROM progress ORDER BY word",
    练习记录: "count(*) n FROM marks",
    简报: "* FROM news_reports ORDER BY rowid",
    兴趣: "* FROM news_interests ORDER BY rowid",
    会话: "id FROM sm_sessions ORDER BY id",
  };
  const read = (db: DatabaseSync) =>
    Object.fromEntries(Object.entries(kept).map(([name, from]) => [name, db.prepare("SELECT " + from).all()]));
  const before = read(old);
  old.close();
  for (const [name, rows] of Object.entries(before)) assert.ok(rows.length, name);

  let stopped: unknown;
  for (const apps of ["on", "on", "off", "on"]) {
    process.env.AOA_WORDS = process.env.AOA_NEWS = apps;
    const h = await c.boot();
    assert.deepEqual(read(c.db), before);
    // 简报的检索范围变大，旧授权停下，等用户重新授权。
    const [grant] = c.db.prepare("SELECT revoked, skip FROM news_grants").all();
    assert.match(String(grant.skip), /重新授权/);
    stopped ??= grant.revoked;
    assert.ok(stopped);
    assert.equal(grant.revoked, stopped);
    // News 的旧授权导入公共表一次，此后不重复。
    assert.equal(c.count("goal_grants"), 2);
    assert.doesNotMatch(await h.command("help"), /启动失败/);
    if (apps === "on") {
      assert.match(await h.command("alwayson", "outbox"), /简报/);
      assert.match(await h.command("bot", "thread"), /第 2\/2 题/);
    }
    await h.close();
    assert.deepEqual(c.db.prepare("PRAGMA foreign_key_check").all(), []);
  }
  assert.deepEqual(c.requests, []);
});
