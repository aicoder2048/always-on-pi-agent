import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { workspace, type FixtureApp } from "./host-fixture.ts";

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
  assert.match(await h.command("app"), /Words[^}]*未安装.*News[^}]*未安装/);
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
  test(`越不了权 · ${name}，不执行应用代码，启动前检查和宿主都说明原因`, async (t) => {
    const c = workspace(t, { AOA_WORDS: "off" }, { sly });
    writeFileSync("pi", "#!/bin/sh\necho 1.10.0\n", { mode: 0o700 });
    const check = spawnSync(process.execPath, ["just/preflight.ts"], { encoding: "utf8" });
    assert.equal(check.status, 0, check.stderr);
    assert.match(check.stderr, reason);
    const h = await c.boot();
    assert.match(await h.command("app"), reason);
    assert.equal(existsSync("executed"), false);
  });

test("越不了权 · 代码自称的能力与清单不符时不启用", async (t) => {
  const source = `export const capabilities = ["jobs", "database"]; export const start = () => ({});`;
  const c = workspace(t, { AOA_WORDS: "off" }, { sly: { allow: ["jobs"], source } });
  const h = await c.boot();
  assert.match(await h.command("app"), /Sly[^}]*启动失败.*capabilities.*app\.json/);
});

test("越不了权 · 没有登记的目录不会加载，也不出现在应用清单里", async (t) => {
  const c = workspace(t, { AOA_WORDS: "off" }, { sly: { allow: [], source: traced } });
  cpSync("apps/sly", "apps/stray", { recursive: true });
  rmSync("apps/sly", { recursive: true });
  const h = await c.boot();
  assert.doesNotMatch(await h.command("app"), /stray/i);
  assert.equal(h.commands.has("aoa:stray"), false);
  assert.equal(existsSync("executed"), false);
});

test("停用的应用也能从清单读到名称，不必执行代码", async (t) => {
  const manifest = { name: "狡猾花园" };
  const c = workspace(t, { AOA_WORDS: "off", AOA_SLY: "off" }, { sly: { allow: [], manifest, source: traced } });
  const h = await c.boot();
  assert.match(await h.command("app"), /狡猾花园[^}]*已停用/);
  assert.equal(existsSync("executed"), false);
});
