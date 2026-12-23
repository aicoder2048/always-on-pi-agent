import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { openDb, transaction } from "../../../runtime/db.ts";
import { installGoals, goalsCommand } from "../../../core/goals.ts";
import { setNewsClock } from "../clock.ts";
import { active, installNews, newsCommand, claimNews, schedule } from "../database/state.ts";

async function setup(t: TestContext) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  let now = new Date(2026, 11, 21, 8).getTime(),
    n = 0;
  setNewsClock(db, () => now);
  installGoals(db, "bird");
  installNews(db);
  const run = (name: "news" | "interest" | "timer", args: string, binding?: string) =>
    newsCommand(db, name, args, String(++n), "hn", undefined, binding);
  const goal = (args: string) => goalsCommand(db, args);
  await goal("new 技术进展");
  run("interest", "add 机器人");
  const tick = (hours: number) => {
    now += hours * 3600000;
    schedule(db, "hn");
    return now;
  };
  return { db, run, goal, tick };
}

test("旧授权的每日九点不被附加定时改变，兴趣重建不继承授权", async (t) => {
  const { db, run, tick } = await setup(t);
  run("news", "grant G1 7 3 1");
  assert.match(run("timer", "daily 08:30"), /flex/);
  tick(1);
  const r = claimNews(db)!;
  assert.equal(r.topic, "机器人");
  assert.match(run("interest", "remove 01"), /移除/);
  assert.ok(!active(db, r));
  run("interest", "resume 1");
  assert.match(run("interest", "add 机器人"), /兴趣 2/);
  tick(24);
  assert.equal(claimNews(db), undefined);
  assert.match(run("news", "02"), /机器人/);
});

test("自定义时段在同一授权下合并漏跑、隔离账号、暂停撤销在途任务并服从总额度", async (t) => {
  const { db, run, goal, tick } = await setup(t);
  const timer = (args: string, binding = "a") => run("timer", args, binding);
  assert.match(run("news", "grant G1 7 2 1 flex"), /N1/);
  tick(2);
  assert.equal(claimNews(db), undefined);
  assert.match(timer("G1 every 2h"), /2h/);
  timer("G1 every 120m");
  assert.equal(db.prepare("SELECT count(*) n FROM news_schedules").get()?.n, 1);
  timer("pause 1", "b");
  assert.doesNotMatch(timer("list", "b"), /2h/);
  const now = tick(7);
  installNews(db);
  const r = claimNews(db)!;
  assert.equal(db.prepare("SELECT due FROM news_runs").get()?.due, now - 3600000);
  assert.equal(claimNews(db), undefined);
  timer("pause 1");
  assert.ok(!active(db, r));
  tick(3);
  assert.equal(claimNews(db), undefined);
  timer("resume 1");
  await goal("pause G1");
  tick(10);
  await goal("resume G1");
  tick(1);
  assert.equal(claimNews(db), undefined);
  tick(1);
  const last = claimNews(db)!;
  assert.ok(active(db, last));
  run("timer", "remove 1");
  assert.ok(!active(db, last));
  tick(4);
  assert.equal(claimNews(db), undefined);
});

test("嵌套命令回滚与建议的一次性委托", async (t) => {
  const { db, run } = await setup(t);
  assert.throws(
    () =>
      transaction(db, () => {
        run("news", "topic 旧题");
        throw Error("rollback");
      }),
    /rollback/,
  );
  run("news", "topic 原题");
  db.exec(
    "INSERT INTO news_questions(job_id,question,needed,earliest,state) VALUES(1,'新问题','实验',0,'suggested')",
  );
  assert.match(run("news", "suggestions"), /新问题/);
  assert.match(run("news", "follow 1"), /#2/);
  run("news", "follow 1");
  assert.equal(db.prepare("SELECT count(*) n FROM news_runs").get()?.n, 2);
  assert.doesNotMatch(run("news", "suggestions"), /新问题/);
});

test("V2.1 原地升级保留兴趣游标，旧授权停下等重新授权，恢复未知检索禁止重放", async (t) => {
  const { db, run, tick } = await setup(t);
  run("news", "grant G1 7 3 1");
  db.exec(`ALTER TABLE news_runs DROP COLUMN schedule_id;
    ALTER TABLE news_grants DROP COLUMN flex;
    DROP TABLE news_schedules;
    DROP TABLE news_fetches;
    ALTER TABLE news_sources DROP COLUMN heat;
    ALTER TABLE news_sources DROP COLUMN comments;
    UPDATE news_schema SET version=1,manual_cursor=1;`);
  installNews(db);
  installNews(db);
  assert.deepEqual({ ...db.prepare("SELECT * FROM news_schema").get() }, { version: 4, manual_cursor: 1 });
  const old = db.prepare("SELECT flex,revoked,skip FROM news_grants").get()!;
  assert.equal(old.flex, 0);
  assert.ok(old.revoked);
  assert.match(String(old.skip), /重新授权/);
  tick(1);
  assert.equal(claimNews(db), undefined);
  assert.match(run("news", "grant G1 7 3 1"), /授权 N2/);
  tick(24);
  const r = claimNews(db)!;
  assert.equal(r.topic, "机器人");
  db.exec(
    "UPDATE news_runs SET stage='search'; INSERT INTO news_fetches(job_id,stage,source,state,started) VALUES(1,'search','hn','running',0)",
  );
  installNews(db);
  assert.equal(db.prepare("SELECT state FROM news_fetches").get()?.state, "unknown");
  tick(24);
  assert.equal(claimNews(db), undefined);
});

test("日历和间隔同刻只排一轮，重启跳过旧时段，撤销后无新任务", async (t) => {
  const { db, run, tick } = await setup(t);
  run("news", "grant G1 7 3 1 flex");
  run("timer", "G1 weekdays 09:00,17:00");
  run("timer", "every 1h");
  const now = tick(57.5);
  installNews(db);
  schedule(db);
  assert.equal(db.prepare("SELECT count(*) n FROM news_runs").get()?.n, 1);
  assert.equal(db.prepare("SELECT due FROM news_runs").get()?.due, now - 1800000);
  assert.equal(db.prepare("SELECT due FROM news_grants").get()?.due, now + 1800000);
  run("news", "revoke G1");
  tick(24);
  assert.equal(claimNews(db), undefined);
});

test("兴趣列表逐页返回，已移除项不复活，时段可省略唯一编号", async (t) => {
  const { run, db } = await setup(t);
  for (let i = 2; i <= 16; i++) run("interest", "add 主题" + i);
  assert.doesNotMatch(run("interest", "list"), /主题16/);
  assert.match(run("interest", "list 2"), /主题16/);
  run("interest", "remove 01");
  assert.doesNotMatch(run("interest", "list"), /机器人/);
  run("news", "grant G1 7 2 2 flex");
  run("timer", "weekends 11:00");
  run("timer", "pause");
  assert.equal(db.prepare("SELECT state FROM news_schedules").get()?.state, "paused");
  run("timer", "cancel");
  assert.equal(db.prepare("SELECT state FROM news_schedules").get()?.state, "removed");
});
