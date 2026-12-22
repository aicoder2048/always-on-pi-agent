import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openDb } from "../runtime/db.ts";
import { goalGrantActive, goalsCommand, history, installGoals, registerGoalApp } from "../core/goals.ts";

function workspace(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "goal-boundary-"));
  const file = join(root, "memory.db");
  let db = openDb(file);
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true });
  });
  installGoals(db, "bird");
  return {
    get db() {
      return db;
    },
    command: (args: string) => goalsCommand(db, args, async () => assert.fail("应用停用时不应规划"), false),
    restart() {
      db.close();
      db = openDb(file);
      installGoals(db, "bird");
    },
  };
}

const now = Date.UTC(2026, 11, 21);
const grant = { goal: 1, ref: 1, expires: now + 60000, calls: 3, scope: "hn#3", revoked: null };
const news = {
  action: "research",
  grants: () => [grant],
  details: () => undefined,
};

test("同一目标下的授权逐项绑定应用、操作、来源和期限，离线撤权后不能借旧授权", async (t) => {
  const h = workspace(t);
  await h.command("new 阅读");
  await h.command("grant G1 7 1");
  registerGoalApp(h.db, "news", { ...news, change: () => {} });
  const active = () => goalGrantActive(h.db, "news", "research", 1, grant.scope, now);
  assert.ok(active());
  assert.equal(goalGrantActive(h.db, "words", "research", 1, grant.scope, now), false);
  assert.equal(goalGrantActive(h.db, "news", "write", 1, grant.scope, now), false);
  assert.equal(goalGrantActive(h.db, "news", "research", 1, "rss#3", now), false);
  assert.equal(goalGrantActive(h.db, "news", "research", 1, grant.scope, grant.expires), false);
  h.restart();
  await h.command("pause G1");
  assert.equal(active(), false);
  await h.command("resume G1");
  assert.ok(active());
  await h.command("revoke G1 news");
  assert.match(history(h.db, ""), /撤回 news/);
  assert.equal(active(), false);
  h.restart();
  const changes: string[] = [];
  const attach = () =>
    registerGoalApp(h.db, "news", {
      ...news,
      change: (goal, action) => changes.push(`${action} G${goal}`),
    });
  attach();
  h.restart();
  attach();
  assert.deepEqual(changes, ["pause G1", "resume G1", "revoke G1"]);
  assert.equal(active(), false);
  assert.ok(goalGrantActive(h.db, "words", "reduceHint", 1, "due-review", Date.now()));
});

test("首次升级时应用缺席，撤权先于导入。恢复中途失败，重启后重新核对且只提交一次", async (t) => {
  const h = workspace(t);
  await h.command("new 阅读");
  await h.command("revoke G1 news");
  h.db.exec("CREATE TABLE delivery_log(action TEXT)");
  const attach = (fail: boolean) =>
    registerGoalApp(h.db, "news", {
      ...news,
      change(_goal, action) {
        h.db.prepare("INSERT INTO delivery_log VALUES(?)").run(action);
        if (fail) throw new Error("中断");
      },
    });
  assert.throws(() => attach(true), /中断/);
  h.restart();
  attach(false);
  h.restart();
  attach(false);
  assert.deepEqual(
    h.db
      .prepare("SELECT action FROM delivery_log")
      .all()
      .map((row) => row.action),
    ["revoke"],
  );
  assert.equal(goalGrantActive(h.db, "news", "research", 1, grant.scope, now), false);
});
