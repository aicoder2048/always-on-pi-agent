import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { callHistory } from "../../../runtime/calls.ts";
import { openWordsDb as openDb } from "../database/words-db.ts";
import { claim, enqueue } from "../../../runtime/db.ts";
import { decide, mail, takeMail } from "../database/access.ts";
import { initialize, queueQuiz, tick } from "../loop.ts";
import { reviews } from "../database/memory.ts";
import { chatBlocker } from "../smalltalk.ts";
import { timerCard } from "../timers.ts";
import { readWords } from "../words.ts";

function setup(t: TestContext) {
  const root = process.cwd();
  const path = process.env.PATH;
  const temp = mkdtempSync(join(tmpdir(), "aoa-"));
  const script = resolve("apps/words/tests/fixtures/pi.mjs");
  writeFileSync(join(temp, "pi"), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, {
    mode: 0o700,
  });
  for (const dir of ["core/models","core/prompts","apps/words/models","apps/words/prompts","apps/words/skills","apps/words/tools"])
    cpSync(dir, join(temp, dir), { recursive: true });
  process.env.PATH = temp;
  process.chdir(temp);
  mkdirSync("context/apps/words",{recursive:true});
  writeFileSync("context/apps/words/words.txt", "apple: 苹果\nwalk: 走\n");
  const db = openDb();
  t.after(() => {
    if (db.isOpen) db.close();
    process.chdir(root);
    process.env.PATH = path;
    delete process.env.STUB_PI;
    rmSync(temp, { recursive: true });
  });
  initialize(db, "minute");
  const status = (id: number) => db.prepare("SELECT * FROM inbox WHERE id=?").get(id)!;
  const tools: string[] = [];
  async function run(mode = "quiz") {
    process.env.STUB_PI = mode;
    await tick(db, "minute", t.signal, (name) => tools.push(name), {
      timeoutMs: mode === "hang" ? 100 : 10_000,
    });
  }
  return { db, status, run, tools };
}

test("只投递最后一条助手消息，读取后不再出现", async (t) => {
  const { db, run, status } = setup(t);
  const id = queueQuiz(db)!;
  await run();
  assert.equal(status(id).status, "done");
  const quiz = takeMail(db);
  assert.equal(quiz?.kind, "quiz");
  assert.equal(quiz?.body, "题目\u2028来了\u2029！");
  assert.equal(takeMail(db), undefined);
});

test("批准后重跑相同的动作才会删除单词", async (t) => {
  const { db, run, status, tools } = setup(t);
  const id = enqueue(db, "words", { kind: "chat_task", request: "删掉 apple" });
  await run("delete");
  assert.equal(status(id).status, "waiting");
  assert.equal(takeMail(db)?.kind, "approval");
  assert.equal(readWords().length, 2);
  decide(db, id, true);
  await run("delete");
  assert.equal(status(id).status, "done");
  assert.deepEqual(
    readWords().map((w) => w.word),
    ["walk"],
  );
  assert.deepEqual(tools, ["delete_word", "delete_word"]);
  const history = callHistory(db, String(id));
  assert.match(history, /待审批.*监护人批准.*已返回/s);
  assert.doesNotMatch(history, /apple|mark_word/);
  assert.throws(() => decide(db, id, true));
});

test("同一个任务换了参数仍需批准，拒绝后不再执行", async (t) => {
  const { db, run, status } = setup(t);
  const id = enqueue(db, "words", { kind: "chat_task", request: "删掉 apple" });
  await run("delete");
  decide(db, id, true);
  await run("different");
  assert.equal(status(id).status, "waiting");
  decide(db, id, false);
  await run();
  assert.equal(status(id).status, "denied");
  assert.equal(readWords().length, 2);
  assert.match(takeMail(db)!.body, /拒绝/);
});

test("工具超时后按指数退避，三次后停止重试", async (t) => {
  const { db, run, status } = setup(t);
  const id = queueQuiz(db)!;
  for (const delay of [1000, 2000]) {
    await run("hang");
    const row = status(id);
    assert.equal(row.status, "pending");
    assert.equal(Number(row.retry_at) - Number(row.updated), delay);
    assert.equal(claim(db, "words"), undefined);
    db.prepare("UPDATE inbox SET retry_at=0 WHERE id=?").run(id);
  }
  await run("hang");
  assert.equal(status(id).status, "failed");
  assert.equal(status(id).attempts, 3);
  assert.match(String(status(id).error), /超时/);
  assert.equal(takeMail(db)?.kind, "info");
});

test("只留下 stderr 末尾的诊断", async (t) => {
  const { db, run, status } = setup(t);
  const id = queueQuiz(db)!;
  await run("broken");
  const error = String(status(id).error);
  assert.match(error, /末尾/);
  assert.doesNotMatch(error, /prefix/);
});

for (const mode of ["grade", "miss"]) {
  test(mode === "grade" ? "补判成功时不会重复升级" : "补判仍有遗漏就发说明，不猜对错", async (t) => {
    const { db, run, status } = setup(t);
    const id = enqueue(db, "words", { kind: "grade", words: reviews(db), quiz: "苹果，走", answer: "apple wal" });
    await run("miss");
    assert.equal(status(id).status, "pending");
    assert.equal(takeMail(db), undefined);
    await run(mode);
    assert.equal(status(id).status, "done");
    assert.equal(status(id).attempts, 2);
    assert.equal(reviews(db)[0].stage, 1);
    if (mode === "miss") {
      const info = takeMail(db)!;
      assert.equal(info.kind, "info");
      assert.match(info.body, /walk/);
      assert.equal(db.prepare("SELECT * FROM progress WHERE word='walk'").get(), undefined);
    } else {
      assert.equal(reviews(db)[1].last_mistake, "漏写了 k");
    }
    const feedback = takeMail(db)!;
    assert.equal(feedback.kind, "feedback");
    assert.match(feedback.body, /apple 2 分钟后/);
    if (mode === "grade") assert.match(feedback.body, /walk 1 分钟后/);
    assert.equal(takeMail(db), undefined);
  });
}

test("定时器只补一次，跳过暂停、未完成任务和未读题目", async (t) => {
  const { db, run } = setup(t);
  const due = Date.now() - 610_000;
  db.prepare("UPDATE timers SET paused=1, due=? WHERE id='review'").run(due);
  await run();
  assert.equal(takeMail(db), undefined);
  db.exec("UPDATE timers SET paused=0 WHERE id='review'");
  await run();
  const timer = db.prepare("SELECT due FROM timers WHERE id='review'").get()!;
  assert.equal(timer.due, due + 660_000);
  db.prepare("UPDATE timers SET due=? WHERE id='review'").run(due);
  await run();
  assert.equal(takeMail(db)?.kind, "quiz");
  assert.equal(takeMail(db), undefined);
  assert.equal(db.prepare("SELECT count(*) AS n FROM inbox").get()?.n, 1);
  const id = queueQuiz(db)!;
  for (const state of ["pending", "running", "waiting"]) {
    db.prepare("UPDATE inbox SET status=? WHERE id=?").run(state, id);
    assert.equal(queueQuiz(db), undefined);
  }
});

test("按到期顺序取五个，排除已掌握、未到期和删除的词", (t) => {
  const { db, status } = setup(t);
  writeFileSync("context/apps/words/words.txt", "a: 一\nb: 二\nc: 三\nd: 四\ne: 五\nf: 六\ng: 七\nh: 八\n");
  db.exec(`INSERT INTO progress(word,due,updated,mastered) VALUES
    ('a',1,0,1), ('b',9999999999999,0,0), ('h',2,0,0), ('g',1,0,0), ('old',0,0,0)`);
  const task = JSON.parse(String(status(queueQuiz(db)!).payload));
  assert.deepEqual(
    task.words.map((item: { word: string }) => item.word),
    ["g", "h", "c", "d", "e"],
  );
});

test("重启恢复 running，正式模式改在本地 19 点检查", (t) => {
  const { db, status } = setup(t);
  const id = queueQuiz(db)!;
  assert.equal(claim(db, "words")?.id, id);
  assert.equal(status(id).status, "running");
  initialize(db, "day");
  assert.equal(status(id).status, "pending");
  const next = new Date(Number(db.prepare("SELECT due FROM timers WHERE id='review'").get()?.due));
  assert.equal(next.getHours(), 19);
  assert.equal(next.getMinutes(), 0);
  assert.ok(next.getTime() > Date.now());
});

test("答题跨过检查时间，照常推进定时器，避免重复考这组词", async (t) => {
  const { db, run } = setup(t);
  queueQuiz(db);
  await run();
  assert.equal(takeMail(db)?.kind, "quiz");
  db.exec("UPDATE timers SET due=0 WHERE id='review'");
  await tick(db, "minute", t.signal, () => {}, { answering: true });
  assert.equal(takeMail(db), undefined);
  assert.equal(db.prepare("SELECT count(*) AS n FROM inbox").get()?.n, 1);
  assert.ok(Number(db.prepare("SELECT due FROM timers WHERE id='review'").get()?.due) > Date.now());
});

test("主动闲聊到点只发一条，未读时跳过，不追补", async (t) => {
  const { db, run, status } = setup(t);
  const due = db.prepare("UPDATE timers SET due=0 WHERE id='smalltalk'");
  due.run();
  await run("smalltalk");
  const job = status(1);
  assert.equal(job.status, "done");
  assert.deepEqual(JSON.parse(String(job.payload)), { kind: "smalltalk", source: "timer" });
  due.run();
  await run();
  const item = takeMail(db)!;
  assert.equal(item.kind, "smalltalk");
  assert.equal(item.job_id, job.id);
  assert.match(item.body, /双关笑话/);
  await run();
  assert.equal(takeMail(db), undefined);
  assert.equal(status(2), undefined);
});

test("答题、前台忙、待审批或复习出题时跳过闲聊，仍推进下次时间", async (t) => {
  const { db, run, status } = setup(t);
  const due = db.prepare("UPDATE timers SET due=0 WHERE id='smalltalk'");
  const timer = db.prepare("SELECT due FROM timers WHERE id='smalltalk'");
  for (const options of [{ busy: true }, { answering: true }]) {
    due.run();
    await tick(db, "minute", t.signal, () => {}, options);
    assert.ok(Number(timer.get()?.due) > Date.now());
    assert.equal(status(1), undefined);
  }
  const id = queueQuiz(db)!;
  db.prepare("UPDATE inbox SET status='waiting' WHERE id=?").run(id);
  due.run();
  await run();
  assert.ok(Number(timer.get()?.due) > Date.now());
  assert.equal(status(2), undefined);
  db.prepare("UPDATE inbox SET status='done' WHERE id=?").run(id);
  db.exec("UPDATE timers SET due=0");
  await run();
  assert.equal(takeMail(db)?.kind, "quiz");
  assert.ok(Number(timer.get()?.due) > Date.now());
  assert.equal(status(3), undefined);
});

test("重启保留闲聊进度和暂停状态，切模式改频率，过期闲聊不补发", async (t) => {
  const start = Date.now();
  const { db, run, status } = setup(t);
  const timer = db.prepare("SELECT * FROM timers WHERE id='smalltalk'");
  assert.equal(timer.get()?.every_ms, 120_000);
  const first = Number(timer.get()?.due);
  assert.ok(first >= start + 30_000 && first <= Date.now() + 30_000);
  const future = Date.now() + 10_000;
  db.prepare("UPDATE timers SET paused=1, due=? WHERE id='smalltalk'").run(future);
  initialize(db, "minute");
  assert.equal(timer.get()?.due, future);
  initialize(db, "day");
  assert.equal(timer.get()?.every_ms, 7_200_000);
  assert.ok(Number(timer.get()?.due) > future);
  assert.equal(timer.get()?.paused, 1);
  initialize(db, "minute");
  db.exec("UPDATE timers SET due=0 WHERE id='smalltalk'");
  await run();
  assert.equal(status(1), undefined);
  db.exec("UPDATE timers SET paused=0 WHERE id='smalltalk'");
  const id = enqueue(db, "words", { kind: "smalltalk", source: "timer" });
  initialize(db, "minute");
  assert.ok(Number(timer.get()?.due) > Date.now());
  await run();
  assert.equal(status(id).status, "cancelled");
  assert.equal(takeMail(db), undefined);
});

test("闲聊失败只在 Inbox 记录原因，不重试也不打扰学生", async (t) => {
  const { db, run, status } = setup(t);
  db.exec("UPDATE timers SET due=0 WHERE id='smalltalk'");
  await run("broken");
  assert.equal(status(1).status, "failed");
  assert.match(String(status(1).error), /末尾/);
  assert.equal(status(1).attempts, 1);
  assert.equal(takeMail(db), undefined);
});

test("生成中暂停闲聊再恢复，不投递旧结果，未展示闲聊也不挡住练习题", async (t) => {
  const { db, run, status } = setup(t);
  db.exec("UPDATE timers SET due=0 WHERE id='smalltalk'");
  const generating = run("smalltalk");
  assert.equal(status(1).status, "running");
  timerCard(db, "minute", "chat pause");
  timerCard(db, "minute", "chat resume");
  await generating;
  assert.equal(status(1).status, "cancelled");
  assert.equal(takeMail(db), undefined);
  db.exec("UPDATE timers SET due=0 WHERE id='smalltalk'");
  await run("smalltalk");
  assert.equal(status(2).status, "done");
  queueQuiz(db);
  await run();
  timerCard(db, "minute", "chat pause");
  assert.equal(takeMail(db)?.kind, "quiz");
  assert.equal(takeMail(db), undefined);
});

test("宽松闲聊允许未读练习，试聊走定时器，自动展示时仍检查策略，不挤掉练习", async (t) => {
  const { db, run, status } = setup(t);
  queueQuiz(db);
  await run();
  const chat = (action: string) => timerCard(db, "minute", "chat " + action);
  const due = () => Number(db.prepare("SELECT due FROM timers WHERE id='smalltalk'").get()?.due);
  const original = due();
  assert.match(String(chat("now")), /未读练习/);
  assert.equal(due(), original);
  chat("relaxed");
  const scheduled = chat("now");
  assert.ok(typeof scheduled === "object" && scheduled.rows.some((row) => row.text.includes("留空输入框")));
  assert.ok(due() <= Date.now());
  await run("smalltalk");
  assert.equal(status(2).kind, "smalltalk");
  assert.equal(status(2).status, "done");
  assert.ok(due() > Date.now());
  assert.match(String(chat("now")), /未读输出/);
  db.exec("UPDATE timers SET due=0 WHERE id='smalltalk'");
  await run("smalltalk");
  assert.equal(status(3), undefined);
  const id = Number(db.prepare("SELECT id FROM outbox WHERE kind='smalltalk'").get()?.id);
  assert.equal(chatBlocker(db, "minute", {}, id), undefined);
  chat("strict");
  assert.match(String(chatBlocker(db, "minute", {}, id)), /未读练习/);
  assert.equal(takeMail(db)?.kind, "quiz");
  assert.equal(takeMail(db)?.kind, "smalltalk");
});

test("宽松闲聊仍避开前台输入、答题、待审批、其他未读输出和复习任务", async (t) => {
  const { db, run, status } = setup(t);
  timerCard(db, "minute", "chat relaxed");
  const now = (activity = {}) => String(timerCard(db, "minute", "chat now", activity));
  assert.match(now({ busy: true }), /前台/);
  assert.match(now({ answering: true }), /答题/);
  for (const kind of ["approval", "info", "feedback"] as const) {
    mail(db, 1, kind, "不可覆盖");
    assert.match(now(), /未读输出/);
    assert.equal(takeMail(db)?.kind, kind);
  }
  const id = queueQuiz(db)!;
  assert.match(now(), /排队/);
  db.prepare("UPDATE inbox SET status='waiting' WHERE id=?").run(id);
  assert.match(now(), /审批/);
  db.prepare("UPDATE inbox SET status='done' WHERE id=?").run(id);
  db.exec("UPDATE timers SET due=0");
  await run();
  assert.equal(takeMail(db)?.kind, "quiz");
  assert.equal(status(3), undefined);
});

test("到期复习关库重开后保留原任务和未读题单，不再次出题", async (t) => {
  const { db, run } = setup(t);
  db.exec("UPDATE timers SET paused=1 WHERE id='smalltalk'; UPDATE timers SET due=0 WHERE id='review'");
  await run();
  const snapshot = (conn: typeof db) => ({
    jobs: conn.prepare("SELECT id, kind, status, attempts FROM inbox").all(),
    mail: conn.prepare("SELECT job_id, kind, status, body FROM outbox").all(),
  });
  const before = snapshot(db);
  assert.deepEqual(
    before.jobs.map((row) => [row.kind, row.status, row.attempts]),
    [["quiz", "done", 1]],
  );
  assert.deepEqual(
    before.mail.map((row) => [row.job_id, row.kind, row.status, row.body]),
    [[before.jobs[0].id, "quiz", "unread", "题目\u2028来了\u2029！"]],
  );
  db.close();
  const reopened = openDb();
  try {
    initialize(reopened, "minute");
    reopened.exec("UPDATE timers SET due=0 WHERE id='review'");
    await tick(reopened, "minute", t.signal, () => {});
    assert.deepEqual(snapshot(reopened), before);
  } finally {
    reopened.close();
  }
});

test("按任务查到当时调用的模型和提示词版本，不读走题单或泄露私人内容", async (t) => {
  const { db, run } = setup(t);
  writeFileSync("apps/words/models/worker-subagent.md", "example/first:off");
  db.exec("INSERT INTO notes(key,value,updated,app) VALUES ('name','私人名字',1,'core')");
  const first = queueQuiz(db)!;
  await run();
  const old = callHistory(db, String(first));
  assert.match(old, /example\/first:off.*系统提示词.*工具 无/s);
  assert.doesNotMatch(old, /私人名字|apple/);
  writeFileSync("apps/words/models/worker-subagent.md", "example/next:low");
  writeFileSync("apps/words/prompts/worker-subagent.system.md", "单词教练{教练名字}。新原则");
  assert.equal(callHistory(db, String(first)), old);
  assert.equal(takeMail(db)?.job_id, first);
  const second = queueQuiz(db)!;
  await run();
  const next = callHistory(db, String(second));
  assert.match(next, /example\/next:low/);
  assert.notEqual(old.match(/系统提示词 (\w+)/)?.[1], next.match(/系统提示词 (\w+)/)?.[1]);
});
