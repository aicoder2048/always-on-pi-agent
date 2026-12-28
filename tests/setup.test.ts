import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

const pi = "@earendil-works/pi-coding-agent";
const bundled = ["@earendil-works/pi-ai", "@earendil-works/pi-agent-core", "@earendil-works/pi-tui", "typebox", "@types/node", "undici-types"];

/** 造一份假的全局 Pi，只带 `packages` 里的包，再运行链接脚本。 */
function setup(t: TestContext, packages: string[]) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aoa-setup-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "global/node_modules", pi);
  for (const name of packages) mkdirSync(join(root, "node_modules", name), { recursive: true });
  mkdirSync(join(root, "dist"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: pi }));
  writeFileSync(join(root, "dist/cli.js"), "", { mode: 0o755 });
  for (const name of ["bin", "project"]) mkdirSync(join(dir, name));
  symlinkSync(join(root, "dist/cli.js"), join(dir, "bin/pi"));
  const result = spawnSync(process.execPath, [resolve("just/setup.ts")], {
    cwd: join(dir, "project"),
    encoding: "utf8",
    env: { PATH: join(dir, "bin") },
  });
  return { ...result, root, installed: (name: string) => realpathSync(join(dir, "project/node_modules", name)) };
}

test("just setup 把 Pi 自带的包链接到 pi 命令所在的那份 Pi", (t) => {
  const { status, stderr, root, installed } = setup(t, bundled);
  assert.equal(status, 0, stderr);
  assert.equal(installed(pi), root);
  for (const name of bundled) assert.equal(installed(name), join(root, "node_modules", name));
});

test("Pi 不再自带某个包时说明缺哪个", (t) => {
  const { status, stderr } = setup(t, bundled.filter((name) => name !== "typebox"));
  assert.equal(status, 1);
  assert.match(stderr, /没有 typebox/);
});

test("package.json 不另装 Pi 自带的包", () => {
  const { dependencies, devDependencies = {} } = JSON.parse(readFileSync("package.json", "utf8"));
  const own = Object.keys({ ...dependencies, ...devDependencies });
  assert.deepEqual(own.filter((name) => name === pi || bundled.includes(name)), []);
});
