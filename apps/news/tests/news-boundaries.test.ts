import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openDb } from "../../../runtime/db.ts";
import { goalsCommand, installGoals } from "../../../core/goals.ts";
import {
  beginStage,
  claimNews,
  installNews,
  newsCommand,
  saveStage,
  schedule,
} from "../database/state.ts";
import { setNewsClock } from "../clock.ts";
import { createNews } from "../engine.ts";

test("报告、待追踪问题、Outbox 和任务终态一起回滚，重启后待核对", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "news-rollback-"));
  const path = join(dir, "memory.db");
  let db = openDb(path);
  t.after(() => {
    if (db.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  installGoals(db, "bird");
  installNews(db);
  newsCommand(db, "interest", "add 机器人", "a", "hn");
  newsCommand(db, "news", "1", "b", "hn");
  const r = claimNews(db, "hn")!;
  assert.ok(beginStage(db, r, "search"));
  saveStage(db, r, "search", [
    {
      id: "S1",
      title: "实验",
      url: "https://example.org",
      origin: "https://example.org",
      published: null,
      excerpt: "固定光照",
      fingerprint: "a",
      fetched: Date.now(),
    },
  ]);
  assert.ok(beginStage(db, r, "pick"));
  saveStage(db, r, "pick", {
    kind: "new",
    question: "抓稳了吗？",
    needed: "测量",
    why: "有数据",
    leads: ["S1"],
  });
  assert.ok(beginStage(db, r, "check"));
  saveStage(db, r, "check", []);
  assert.ok(beginStage(db, r, "write"));
  db.exec(`CREATE TEMP TRIGGER fail_after_mail BEFORE UPDATE OF status ON inbox
    WHEN NEW.status='done' AND EXISTS (SELECT 1 FROM outbox WHERE job_id=NEW.id)
    BEGIN SELECT RAISE(ABORT, 'simulated crash'); END`);
  assert.throws(
    () =>
      saveStage(db, r, "write", {
        kind: "report",
        summary: "首次测量",
        changes: "有新数据",
        sources: ["S1"],
        followUp: { question: "弱光下呢？", needed: "分组实验", earliest: "2030-01-01" },
      }),
    /simulated crash/,
  );
  db.close();
  db = openDb(path);
  installGoals(db, "bird");
  installNews(db);
  installNews(db);
  assert.equal(db.prepare("SELECT * FROM news_reports").get(), undefined);
  assert.equal(db.prepare("SELECT * FROM outbox").get(), undefined);
  assert.deepEqual(
    db
      .prepare("SELECT state FROM news_questions")
      .all()
      .map((row) => row.state),
    ["selected"],
  );
  assert.equal(db.prepare("SELECT status FROM inbox").get()?.status, "unknown");
  assert.equal(db.prepare("SELECT outcome FROM news_runs").get()?.outcome, "unknown");
  assert.equal(claimNews(db), undefined);
});

test("更改授权范围不扩大权限，停用期间撤权不补发，恢复后保留历史和已用轮数", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "news-scope-"));
  const path = join(dir, "memory.db");
  let db = openDb(path);
  t.after(() => {
    if (db.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let now = Date.now();
  const goal = (args: string) => goalsCommand(db, args, async () => "", false);
  let calls = 0;
  const provider = {
    name: "hn",
    model: "stub",
    async search() {
      calls++;
      return [];
    },
    async pick(): Promise<never> {
      throw Error("unexpected pick");
    },
    async write(): Promise<never> {
      throw Error("unexpected write");
    },
  };
  setNewsClock(db, () => now);
  installGoals(db, "bird");
  await goal("new 研究");
  const news = createNews(db, "v", provider);
  news.command("interest", "add 机器人");
  news.command("news", "grant G1 7 3 1 flex");
  news.command("timer", "G1 every 1h");
  now += 3_600_000;
  db.exec("UPDATE news_grants SET rounds=4");
  schedule(db, "hn");
  assert.equal(db.prepare("SELECT * FROM inbox").get(), undefined);
  db.exec("UPDATE news_grants SET rounds=3");
  news.poll();
  await news.idle();
  assert.equal(calls, 1);
  assert.equal(news.canNotify(1), true);
  now += 3_600_000;
  schedule(db, "hn");
  await news.close();
  db.close();

  db = openDb(path);
  installGoals(db, "bird");
  await goal("revoke G1 news");
  db.close();

  db = openDb(path);
  setNewsClock(db, () => now + 86_400_000);
  installGoals(db, "bird");
  const resumed = createNews(db, "v", provider);
  resumed.poll();
  await resumed.idle();
  assert.equal(calls, 1);
  assert.equal(resumed.canNotify(1), false);
  assert.equal(resumed.canNotify(2), false);
  assert.equal(resumed.canNarrate(1), false);
  assert.equal(db.prepare("SELECT used FROM news_grants").get()?.used, 1);
  assert.deepEqual(
    db
      .prepare("SELECT status FROM inbox ORDER BY id")
      .all()
      .map((row) => row.status),
    ["done", "cancelled"],
  );
  assert.match(resumed.command("news", "show 1"), /机器人/);
  await resumed.close();
});
