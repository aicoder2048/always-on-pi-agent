import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { caseNames, loadCases } from "./fixtures/autonomy-cases.ts";

function casesDir(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "aoa-cases-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "holdout"));
  const { id, ...data } = loadCases()[0];
  assert.equal(id, "launch");
  const add = (name: string, changes = {}) =>
    writeFileSync(join(root, name + ".json"), JSON.stringify({ ...data, ...changes }));
  return { root, add };
}

test("新 JSON 自动加入开发集，随机和全部都跳过留出集", (t) => {
  const { root, add } = casesDir(t);
  add("fresh");
  add("holdout/hidden");
  assert.deepEqual(caseNames(root), ["fresh"]);
  assert.equal(loadCases("random", root)[0].id, "fresh");
  add("fresh-2");
  assert.deepEqual(
    loadCases("all", root).map((c) => c.id),
    ["fresh", "fresh-2"],
  );
  assert.deepEqual(loadCases("holdout", root), loadCases("holdout/hidden", root));
  assert.throws(() => loadCases("hidden", root), /找不到案例/);
  assert.throws(() => loadCases("holdout/../fresh", root), /找不到案例/);
});

test("批量开始前校验所有选中案例，指出文件和字段", (t) => {
  const { root, add } = casesDir(t);
  add("fresh");
  add("invalid", { hint: "" });
  assert.throws(() => loadCases("all", root), /invalid.json.*hint/);
  assert.equal(loadCases("fresh", root)[0].id, "fresh");
  add("invalid", { question: "缺少指定词义" });
  assert.throws(() => loadCases("invalid", root), /invalid.json.*sense/);
  add("invalid", { independent: "同一句", guessed: "同一句" });
  assert.throws(() => loadCases("invalid", root), /invalid.json.*independent.*guessed/);
  writeFileSync(join(root, "invalid.json"), "{");
  assert.throws(() => loadCases("all", root), /invalid.json.*JSON/);
});

test("批量验收遇到模型拒绝规划仍检查下一题，汇总失败并返回非零状态", (t) => {
  const { root } = casesDir(t);
  for (const path of [
    "just",
    "justfile",
    "package.json","context/identity.example.md",
    "apps","core","runtime","channels","services",
  ])
    cpSync(path, join(root, path), { recursive: true });
  for (const path of ["extensions", "node_modules"]) symlinkSync(resolve(path), join(root, path));
  rmSync(join(root,"apps/words/tests/cases/autonomy"),{recursive:true});
  for (const name of ["launch", "rhythm"]) {
    const file = `apps/words/tests/cases/autonomy/${name}.json`;
    cpSync(file, join(root, file));
  }
  mkdirSync(join(root, "apps/words/tests/cases/autonomy/holdout"));
  writeFileSync(join(root, "apps/words/tests/cases/autonomy/holdout/hidden.json"), "{");
  writeFileSync(join(root, "core/models/main-agent.md"), "example/planner:off");
  writeFileSync(
    join(root, "pi"),
    `#!/bin/sh
echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"null"}]}}'
`,
    { mode: 0o700 },
  );
  const result = spawnSync("just", ["verify-v2", "autonomy", "all"], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, PATH: root + ":" + process.env.PATH },
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /案例 · launch.*案例 · rhythm.*验收通过 0\//s);
  assert.match(result.stderr, /模型未根据猜题反馈提出符合授权的子目标/);
  assert.doesNotMatch(result.stdout, /案例 · holdout/);
});
