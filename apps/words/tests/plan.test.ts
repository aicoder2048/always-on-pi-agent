import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { openWordsDb as openDb } from "../database/words-db.ts";
import { enqueue, mail, takeMail } from "../../../runtime/db.ts";
import { dashboard, statsSnapshot } from "../ui/dashboard.ts";
import { notebook } from "../ui/learning.ts";
import { initialize, queueQuiz } from "../loop.ts";
import { dailyLimit, dueWords, markWord, reviews, studyPlan, type Review } from "../database/memory.ts";

function book(t: TestContext) {
  const cwd = process.cwd();
  const limit = process.env.AOA_DAILY_NEW;
  const dir = mkdtempSync(join(tmpdir(), "aoa-plan-"));
  process.chdir(dir);
  delete process.env.AOA_DAILY_NEW;
  t.after(() => {
    if (limit === undefined) delete process.env.AOA_DAILY_NEW;
    else process.env.AOA_DAILY_NEW = limit;
    process.chdir(cwd);
    rmSync(dir, { recursive: true });
  });
  mkdirSync("context/apps/words",{recursive:true});
  writeFileSync("context/apps/words/words.txt", Array.from({ length: 50 }, (_, i) => `w${i}: 词${i}`).join("\n"));
}

test("每日 20 个新词，优先按到期顺序复习，余量不足时只补当天剩余的新词", (t) => {
  book(t);
  const db = openDb();
  t.after(() => db.close());
  const noon = new Date(2026, 2, 8, 12).getTime();
  const next = (now: number) => dueWords(db, now).map((w) => w.word);
  assert.equal(studyPlan(db, noon).due, 0);
  assert.equal(studyPlan(db, noon).available, 20);
  assert.deepEqual(next(noon), ["w0", "w1", "w2", "w3", "w4"]);
  for (let i = 0; i < 17; i++) markWord(db, `w${i}`, true, undefined, noon, "day");
  markWord(db, "W48", false, "拼写", noon, "minute");
  markWord(db, "w49", false, "词义", noon - 1, "minute");
  const later = noon + 60_000;
  assert.equal(studyPlan(db, later).due, 2);
  assert.deepEqual(next(later), ["w49", "w48", "w17"]);
  markWord(db, "w17", true, undefined, later, "day");
  assert.deepEqual(next(later), ["w49", "w48"]);
  markWord(db, "w49", true, undefined, later, "day");
  markWord(db, "w48", true, undefined, later, "day");
  assert.equal(studyPlan(db, later).used, 20);
  assert.deepEqual(next(later), []);
  const tomorrow = new Date(2026, 2, 9, 0).getTime();
  assert.equal(studyPlan(db, tomorrow - 1).used, 20);
  assert.equal(studyPlan(db, tomorrow).used, 0);
  assert.deepEqual(next(tomorrow), ["w18", "w19", "w20", "w21", "w22"]);
});

test("旧库升级保留进度，重复判题、重启和切换词表不改变当天已学数量", (t) => {
  book(t);
  process.env.AOA_DAILY_NEW = "2";
  const now = Date.now();
  const old = new DatabaseSync("context/memory.db");
  old.exec(`
    CREATE TABLE progress(word TEXT PRIMARY KEY, stage INTEGER NOT NULL DEFAULT 0,
      due INTEGER NOT NULL, mastered INTEGER NOT NULL DEFAULT 0, last_mistake TEXT, updated INTEGER NOT NULL);
    INSERT INTO progress(word, due, updated) VALUES ('w3', 0, ${now});
  `);
  old.close();
  const db = openDb();
  assert.deepEqual(
    dueWords(db, now).map((w) => w.word),
    ["w3", "w0", "w1"],
  );
  markWord(db, "w3", true, undefined, now, "day");
  assert.equal(studyPlan(db, now).used, 0);
  markWord(db, "w0", true, undefined, now, "day");
  markWord(db, "W0", false, "漏字", now, "minute");
  db.close();
  writeFileSync("context/apps/words/words.txt", "a: 一\nb: 二");
  const reopened = openDb();
  t.after(() => reopened.close());
  assert.equal(studyPlan(reopened, now).used, 1);
  assert.deepEqual(
    dueWords(reopened, now).map((w) => w.word),
    ["a"],
  );
  const nextDay = new Date(now).setHours(24, 0, 0, 0);
  markWord(reopened, "w0", true, undefined, nextDay, "minute");
  assert.equal(studyPlan(reopened, nextDay).used, 0);
  assert.equal(studyPlan(reopened, now).used, 1);
});

test("出题失败不扣额度，未批改完毕时定时器和主动请求都不重复出题", (t) => {
  book(t);
  const db = openDb();
  t.after(() => db.close());
  assert.ok(queueQuiz(db));
  db.exec("UPDATE inbox SET status='failed'");
  assert.equal(studyPlan(db).used, 0);
  const id = enqueue(db, { kind: "grade", words: reviews(db).slice(0, 5), answer: "a", quiz: "题" });
  for (const status of ["pending", "running", "waiting"]) {
    db.prepare("UPDATE inbox SET status=? WHERE id=?").run(status, id);
    assert.equal(queueQuiz(db), undefined);
    assert.equal(queueQuiz(db, "timer"), undefined);
  }
  db.prepare("UPDATE inbox SET status='done' WHERE id=?").run(id);
  assert.ok(queueQuiz(db, "timer"));
});

test("允许将每日新词设为零，仍可以复习，非法额度报错", (t) => {
  book(t);
  const db = openDb();
  t.after(() => db.close());
  process.env.AOA_DAILY_NEW = "999";
  assert.equal(studyPlan(db).available, 50);
  process.env.AOA_DAILY_NEW = "0";
  assert.equal(queueQuiz(db), undefined);
  markWord(db, "w2", false, "拼错", 0, "minute");
  assert.deepEqual(
    dueWords(db).map((w) => w.word),
    ["w2"],
  );
  for (const invalid of ["-1", "1.5", "1000", "a", ""]) {
    process.env.AOA_DAILY_NEW = invalid;
    assert.throws(() => dailyLimit(), /AOA_DAILY_NEW/);
  }
});

test("面板、进度卡与出题共享额度，未学词不计入到期数", (t) => {
  book(t);
  process.env.AOA_DAILY_NEW = "2";
  const now = new Date(2026, 10, 7, 14).getTime();
  const db = openDb();
  t.after(() => db.close());
  initialize(db, "minute");
  db.prepare("INSERT INTO heartbeat VALUES ('main', 42, '', '', ?, 0, ?)").run(now, now);
  const home = () => dashboard(db, "idle", "", "minute", now);
  const view = home();
  assert.equal(view.book.due, 0);
  assert.equal(view.book.fresh, 50);
  assert.match(view.headline, /可学新词 2/);
  const card = notebook(studyPlan(db, now), "minute", "progress", "", now);
  assert.equal(card.rows.filter((row) => row.text.includes("今天可学")).length, 2);
  assert.equal(card.rows.filter((row) => row.text.includes("待安排")).length, 4);
  markWord(db, "w0", true, undefined, now, "minute");
  markWord(db, "w1", false, "拼写", now, "minute");
  assert.match(home().headline, /新词计划已完成/);
  assert.doesNotMatch(home().hint, /quiz/);
  const later = dashboard(db, "idle", "", "minute", now + 60_000);
  assert.equal(later.book.due, 1);
  assert.equal(later.plan.available, 0);
  assert.match(later.hint, /quiz/);
});

test("换书后标明未打开的旧题，保留原题并提示跳过方法", (t) => {
  book(t);
  const db = openDb();
  t.after(() => db.close());
  initialize(db, "day");
  const now = Date.now();
  db.prepare("INSERT INTO heartbeat VALUES ('main', 42, '', '', ?, 0, ?)").run(now, now);
  const home = () => dashboard(db, "idle", "", "day", now);
  const previous = dueWords(db);
  const id = queueQuiz(db)!;
  db.prepare("UPDATE inbox SET status='done' WHERE id=?").run(id);
  mail(db, id, "quiz", "本轮练习");
  assert.equal(home().next, "练习题");
  writeFileSync("context/apps/words/words.txt", "# 生物医药 · 专题精选\ncell: 细胞\ntissue: 组织");
  assert.equal(home().next, "旧词表练习题");
  assert.match(home().hint, /outbox.*done/);
  assert.equal(home().unread, 1);
  assert.equal(takeMail(db)?.job_id, id);
  const answering = dashboard(db, "answering", "", "day", now, previous);
  assert.match(answering.hint, /done.*quiz/);
  const next = queueQuiz(db)!;
  const payload = db.prepare("SELECT payload FROM inbox WHERE id=?").get(next)!.payload;
  assert.deepEqual(
    JSON.parse(String(payload)).words.map((w: Review) => w.word),
    ["cell", "tissue"],
  );
});

test("/stats 与 Header 共用学习统计，查询不改变任务和未读输出，也不复制词表", (t) => {
  book(t);
  const db = openDb(":memory:");
  t.after(() => db.close());
  const now = new Date(2026, 11, 19, 17, 30, 10).getTime();
  initialize(db, "minute");
  db.prepare("INSERT INTO heartbeat VALUES ('main', 42, '待命', '', ?, 0, ?)").run(now, now);
  markWord(db, "w0", false, "答错", now - 60_000, "minute");
  markWord(db, "w1", true, undefined, now, "minute");
  mail(db, 1, "info", "未读消息");
  const header = dashboard(db, "idle", "", "minute", now);
  db.exec("PRAGMA query_only = ON");
  const stats = statsSnapshot(db, "minute", now);
  assert.deepEqual(stats.book, header.book);
  assert.deepEqual(stats.rounds, header.rounds);
  assert.deepEqual(stats.rounds, [1, 1, 0, 0, 0]);
  assert.equal(stats.book.due, 1);
  assert.equal(stats.plan.used, 2);
  assert.match(stats.title, /学习概览.*17:30:10/);
  assert.doesNotMatch(JSON.stringify(stats), /words|w0|答错|未读消息/);
  db.exec("PRAGMA query_only = OFF");
  markWord(db, "w2", true, undefined, now, "minute");
  assert.equal(statsSnapshot(db, "minute", now).plan.used, 3);
  assert.equal(stats.plan.used, 2);
});
