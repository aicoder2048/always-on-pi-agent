import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { workspace, type FixtureApp } from "./host-fixture.ts";

// 解耦的完成标准，见 docs/specs/app-decoupling.md 第 9 节。「不点名」「不偷引」在 dependencies.test.ts。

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
