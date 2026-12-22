import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { addGoal, installGoals } from "../core/goals.ts";
import { installWordsGoals } from "../apps/words/database/words-goals.ts";
import { installNews } from "../apps/news/database/schema.ts";
import { openDb } from "../runtime/db.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const owner = "05fd3401-b1f5-4631-986a-8df6bcde0a1a";
const names = (db: DatabaseSync, sql: string) =>
  db
    .prepare(sql)
    .all()
    .map((row) => row.name);
const versions = (db: DatabaseSync) =>
  db
    .prepare("SELECT version FROM goal_schema")
    .all()
    .map((row) => row.version);
const tables = (db: DatabaseSync) => names(db, "SELECT name FROM sqlite_schema WHERE type='table'");
const columns = (db: DatabaseSync) => names(db, "SELECT name FROM pragma_table_info('goals')");
const dump = (db: DatabaseSync) =>
  JSON.stringify(
    ["goals", "goal_evidence", "goal_feedback", "goal_grants", "goal_events", "goal_plans"].map((table) =>
      db.prepare(`SELECT * FROM ${table} ORDER BY id`).all(),
    ),
  );

/** V2.1.1 样本，补上跳号反馈、修订、已删原话和一个子目标。 */
function legacy(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "goal-migration-"));
  const file = join(root, "memory.db");
  const old = new DatabaseSync(file);
  old.exec(readFileSync("tests/fixtures/v211.sql", "utf8"));
  old.exec(`
    INSERT INTO goal_feedback VALUES(3,1,3,'apple',NULL,'f3',100,NULL,NULL,'withdrawn');
    INSERT INTO goal_feedback VALUES(7,1,3,'apple','看图猜的','f7',200,NULL,1,'planned');
    INSERT INTO goal_feedback VALUES(9,1,3,'apple','其实不会','f9',300,7,NULL,'saved');
    INSERT INTO goals VALUES(2,1,'检验提示','active',7,'根据 E7 检验');
    INSERT INTO goal_plans(id,child,sense,kind,text,expected,stop_when)
      VALUES(1,2,'苹果','中译英','苹果','能回忆','试一次');
  `);
  old.close();
  const opened: DatabaseSync[] = [];
  t.after(() => {
    for (const db of opened) if (db.isOpen) db.close();
    rmSync(root, { recursive: true });
  });
  return () => {
    for (const db of opened) if (db.isOpen) db.close();
    const db = openDb(file);
    opened.push(db);
    return db;
  };
}

test("旧反馈迁入公共表，编号、原话和子目标来源不变，应用无须启用", (t) => {
  const db = legacy(t)();
  installGoals(db, owner);
  assert.deepEqual(versions(db), [2]);
  assert.deepEqual(
    db
      .prepare("SELECT * FROM goal_evidence ORDER BY id")
      .all()
      .map((row) => ({ ...row })),
    [
      { id: 3, app: "words", goal: 1, body: null, revision: null, created: 100 },
      { id: 7, app: "words", goal: 1, body: "看图猜的", revision: null, created: 200 },
      { id: 9, app: "words", goal: 1, body: "其实不会", revision: 7, created: 300 },
    ],
  );
  assert.equal(db.prepare("SELECT source FROM goals WHERE id=2").get()?.source, 7);
  assert.equal(db.prepare("SELECT source FROM goals WHERE id=1").get()?.source, null);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("旧外键仍在的库可保存其他应用的反馈与子目标，编号接着旧记录", (t) => {
  const db = legacy(t)();
  installGoals(db, owner);
  const id = db
    .prepare("INSERT INTO goal_evidence(app,goal,body,created) VALUES('garden',1,'叶子黄了',400)")
    .run().lastInsertRowid;
  assert.equal(id, 10);
  db.exec("UPDATE goals SET state='active' WHERE id=1");
  const child = addGoal(db, "少浇水", "active", "根据 E10", 10, 1);
  const row = db.prepare("SELECT source,evidence FROM goals WHERE id=?").get(child);
  assert.deepEqual({ ...row }, { source: 10, evidence: null });
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("重复迁移、重启和依次启用应用后，目标数据不再变化", (t) => {
  const open = legacy(t);
  let db = open();
  installGoals(db, owner);
  const before = dump(db);
  installGoals(db, owner);
  db = open();
  installGoals(db, owner);
  assert.equal(dump(db), before);
  installWordsGoals(db);
  assert.equal(dump(db), before);
  const trial = db.prepare("SELECT word,blocked FROM trial_rights").get();
  assert.deepEqual({ ...trial }, { word: "apple", blocked: "父目标已暂停或终止" });
  installNews(db);
  assert.deepEqual(versions(db), [2]);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("迁移最后一步失败时整体回滚，排除故障后可重新迁移", (t) => {
  const open = legacy(t);
  let db = open();
  installNews(db);
  db.exec("DROP TABLE IF EXISTS blocker; CREATE TABLE blocker(x); CREATE INDEX goal_source ON blocker(x)");
  const goals = JSON.stringify(db.prepare("SELECT * FROM goals").all());
  const grants = JSON.stringify(db.prepare("SELECT * FROM goal_grants").all());
  assert.throws(() => installGoals(db, owner), /goal_source/);
  db = open();
  assert.ok(!tables(db).includes("goal_evidence"));
  assert.ok(!tables(db).includes("goal_schema"));
  assert.ok(!columns(db).includes("source"));
  assert.equal(JSON.stringify(db.prepare("SELECT * FROM goals").all()), goals);
  assert.equal(JSON.stringify(db.prepare("SELECT * FROM goal_grants").all()), grants);
  db.exec("DROP TABLE blocker");
  installGoals(db, owner);
  assert.deepEqual(versions(db), [2]);
  assert.equal(db.prepare("SELECT count(*) n FROM goal_evidence").get()?.n, 3);
});

test("版本 1 的库只补第二步，失败后仍是版本 1，更高版本拒绝打开", (t) => {
  const open = legacy(t);
  let db = open();
  installGoals(db, owner);
  // 还原成 Stage 2 之前的结构
  db.exec(`
    DROP VIEW trial_rights; DROP INDEX goal_source; ALTER TABLE goals DROP COLUMN source;
    DROP TABLE goal_evidence; UPDATE goal_schema SET version=1;
    CREATE TABLE blocker(x); CREATE INDEX goal_source ON blocker(x);
  `);
  assert.throws(() => installGoals(db, owner), /goal_source/);
  assert.deepEqual(versions(db), [1]);
  assert.ok(!tables(db).includes("goal_evidence"));
  db.exec("DROP TABLE blocker");
  db = open();
  installGoals(db, owner);
  assert.deepEqual(versions(db), [2]);
  assert.equal(db.prepare("SELECT source FROM goals WHERE id=2").get()?.source, 7);
  db.exec("UPDATE goal_schema SET version=3");
  assert.throws(() => installGoals(db, owner), /版本不兼容/);
});

test("全新的库跳过回填，得到同样的版本与表", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  installGoals(db, owner);
  installGoals(db, owner);
  assert.deepEqual(versions(db), [2]);
  assert.ok(tables(db).includes("goal_evidence"));
  assert.ok(!tables(db).includes("goal_feedback"));
  assert.ok(columns(db).includes("source"));
});

test("撤回迁移前的反馈时，两张表里的原话都被清空", async (t) => {
  const db = legacy(t)();
  installGoals(db, owner);
  installWordsGoals(db);
  const { goalsCommand } = await import("../core/goals.ts");
  await goalsCommand(db, "retract E9 confirm", async () => assert.fail("不应规划"), true);
  for (const table of ["goal_evidence", "goal_feedback"])
    assert.equal(db.prepare(`SELECT body FROM ${table} WHERE id=9`).get()?.body, null, table);
  assert.equal(db.prepare("SELECT body FROM goal_evidence WHERE id=7").get()?.body, "看图猜的");
});
