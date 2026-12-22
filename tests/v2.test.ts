import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { callHistory } from "../runtime/calls.ts";
import { enqueue } from "../runtime/db.ts";
import { takeMail } from "../apps/words/database/access.ts";
import { history } from "../core/goals.ts";
import { reviews } from "../apps/words/database/memory.ts";
import { enqueueTool } from "../apps/words/index.ts";
import { openSessionHost, type HostOptions } from "../runtime/session-host.ts";
import { loadCases } from "../apps/words/tests/fixtures/autonomy-cases.ts";
import { offlinePlanner, openClassroom, verifyAutonomy } from "../apps/words/tests/fixtures/autonomy.ts";

const launch = loadCases()[0];

async function scenario(t: TestContext) {
  const classroom = openClassroom(launch, t.signal);
  t.after(classroom.dispose);
  const { db, goal } = classroom;
  const first = await classroom.start();
  await goal("grant G1 words 7 2");
  const feedback = `feedback words G1 ${first} ${launch.word} ${launch.guessed}`;
  assert.match(await goal(feedback), /G2.*检验例句/);
  await goal(feedback);
  assert.equal(db().prepare("SELECT count(*) n FROM model_calls WHERE role='planner'").get()?.n, 1);
  return { ...classroom, first };
}

for (const decision of ["允许", "暂停", "取消"] as const) {
  test(`重启后${decision}试验，正常到期只出一题，原成绩不变`, async (t) => {
    const { db, goal, due, run, grade, restart, first } = await scenario(t);
    if (decision === "暂停") await goal("pause G2");
    if (decision === "取消") await goal("cancel G2 confirm");
    writeFileSync("core/models/main-agent.md", "example/next:off");
    restart(false);
    due();
    await run();
    assert.equal(db().prepare("SELECT count(*) n FROM inbox").get()?.n, 2);
    db().exec("UPDATE timers SET due=9999999999999");
    restart();
    await run();
    assert.equal(db().prepare("SELECT count(*) n FROM model_calls").get()?.n, 3);
    due();
    await run();
    const rows = db().prepare("SELECT job_id,body FROM outbox WHERE status='unread'").all();
    assert.equal(rows.length, 1);
    const active = decision === "允许";
    assert.equal(String(rows[0].body).includes(launch.hint), !active);
    assert.equal(readFileSync("context/apps/words/last-prompt.md", "utf8").includes("只去掉短提示"), active);
    assert.equal(callHistory(db(), String(rows[0].job_id)).includes("P1"), active);
    assert.match(await goal("G1"), active ? /1\/1/ : /0\/1/);
    const second = await grade();
    restart();
    const episode = history(db(), "E1");
    if (active) assert.match(episode, new RegExp("实际出题.*无提示.*批改 #" + second + ".*答对", "s"));
    else assert.doesNotMatch(episode, /实际出题/);
    if (decision === "取消") await assert.rejects(goal("resume G2"));
    if (decision === "暂停") {
      await goal("resume G2");
      due();
      await run();
      assert.ok(!takeMail(db())!.body.includes(launch.hint));
    }
    assert.deepEqual(
      db()
        .prepare("SELECT job_id,correct FROM marks ORDER BY job_id")
        .all()
        .map((x) => [x.job_id, x.correct]),
      [
        [first, 1],
        [second, 1],
      ],
    );
    assert.equal(reviews(db())[0].stage, 2);
  });
}

test("暂停后迟到的试验不投递，同一任务回到普通复习", async (t) => {
  const { db, goal, due, run } = await scenario(t);
  due();
  const late = run();
  await goal("pause G1");
  await goal("resume G1");
  await late;
  assert.equal(takeMail(db()), undefined);
  assert.match(history(db(), "E1"), /已停止/);
  await run();
  assert.ok(takeMail(db())!.body.includes(launch.hint));
});

test("出题请求超时后冻结额度，重启不再派发试验，人工核对结束", async (t) => {
  const { db, goal, due, run, restart } = await scenario(t);
  due();
  await run("hang");
  restart();
  await run();
  assert.match(history(db(), "E1"), /待核对/);
  assert.equal(takeMail(db()), undefined);
  await goal("resolve E1 confirm");
  assert.match(history(db(), "E1"), /已核对/);
});

test("题单尚未打开时撤权，原题位恢复提示，重启不加题", async (t) => {
  const { db, goal, due, run, restart } = await scenario(t);
  due();
  await run();
  await goal("revoke G1 words");
  restart();
  await run();
  const item = takeMail(db())!;
  assert.ok(item.body.includes(launch.hint));
  assert.equal(takeMail(db()), undefined);
  assert.match(history(db(), "E1"), /已停止/);
  assert.equal(db().prepare("SELECT attempts FROM inbox WHERE id=?").get(item.job_id)?.attempts, 1);
});

test("豆芽保留了提示时不算有效试验，原任务仅投递一份普通题", async (t) => {
  const { db, due, run } = await scenario(t);
  due();
  await run("hint");
  assert.equal(takeMail(db()), undefined);
  await run();
  assert.ok(takeMail(db())!.body.includes(launch.hint));
  assert.equal(takeMail(db()), undefined);
  assert.match(history(db(), "E1"), /未按计划执行/);
});

function practiceHost(db: HostOptions["db"]) {
  return openSessionHost({
    db,
    unit: "minute",
    pi: {} as HostOptions["pi"],
    ctx: { ui: { setWidget() {} } } as unknown as HostOptions["ctx"],
    show() {},
    paint() {},
    busy: () => false,
    quizUnavailable: () => "无题",
    approvals: () => "无",
    enqueueTool,
    runtime: {
      inspect() {
        return undefined;
      },
      async run() {
        throw new Error("未请求聊天");
      },
    },
  });
}

test("网页打开未读题单前授权到期，恢复原提示后再答，不重发出题请求", async (t) => {
  const { db, due, run } = await scenario(t);
  due();
  await run();
  const host = await practiceHost(db());
  try {
    const quiz = host.web!.snapshot().available!;
    db().exec("UPDATE goal_grants SET expires=0 WHERE app='words'");
    host.web!.act({ action: "open-quiz", objectId: String(quiz.id), requestId: "open", args: {} });
    assert.equal(host.web!.snapshot().quiz?.question?.hint, launch.hint);
    assert.match(history(db(), "E1"), /已停止/);
    assert.equal(db().prepare("SELECT attempts FROM inbox WHERE id=?").get(quiz.job_id)?.attempts, 1);
  } finally {
    await host.close();
  }
});

test("打开试验题后退出，保留已出题事实并结束等待批改", async (t) => {
  const { db, due, run, restart } = await scenario(t);
  due();
  await run();
  const host = await practiceHost(db());
  try {
    host.outbox("");
    const quiz = host.web!.snapshot().quiz!;
    assert.equal(quiz.sheet.index, 0);
    host.web!.act({
      action: "finish",
      objectId: String(quiz.id),
      requestId: "finish",
      args: { revision: quiz.revision, confirm: true },
    });
  } finally {
    await host.close();
  }
  restart();
  assert.match(history(db(), "E1"), /未交卷.*实际出题.*无提示/s);
  assert.equal(reviews(db())[0].stage, 1);
});

test("试验批改失败后停止等待，保留以前的判题记录", async (t) => {
  const { db, due, run, restart } = await scenario(t);
  due();
  await run();
  const item = takeMail(db())!;
  const id = enqueue(db(), "words", {
    kind: "grade",
    quizId: item.job_id,
    quiz: item.body,
    answer: `1. ${launch.word}`,
    words: reviews(db()),
  });
  db().prepare("UPDATE inbox SET failures=2 WHERE id=?").run(id);
  await run("broken");
  restart();
  assert.match(history(db(), "E1"), /批改未完成/);
  assert.equal(reviews(db())[0].stage, 1);
});

test("宿主在绑定后崩溃，恢复只提示核对，绝不重领原任务", async (t) => {
  const { db, due, restart, run, goal, close } = await scenario(t);
  due();
  close();
  const url = (path: string) => new URL("../" + path + ".ts", import.meta.url).href;
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { openIdentity } from "${url("core/identity")}";
    import { queueQuiz } from "${url("apps/words/loop")}";
    import { claim, transaction } from "${url("runtime/db")}";
    import { bindReview } from "${url("apps/words/review-trial")}";
    const {db} = openIdentity();
    queueQuiz(db, "timer");
    transaction(db,()=>{
      const job=claim(db, "words");
      const trial=bindReview(db,job.id,JSON.parse(job.payload));
      if (trial?.planId !== 1) throw new Error("计划未绑定");
    });
    process.exit(73);
  `,
    ],
    { encoding: "utf8" },
  );
  assert.equal(child.status, 73, child.stderr);
  restart();
  await run();
  assert.match(history(db(), "E1"), /待核对/);
  assert.equal(db().prepare("SELECT count(*) n FROM inbox").get()?.n, 3);
  assert.equal(db().prepare("SELECT attempts FROM inbox WHERE status='unknown'").get()?.attempts, 1);
  assert.equal(takeMail(db()), undefined);
  await goal("resolve E1 confirm");
  restart();
  assert.match(history(db(), "E1"), /已核对/);
});

const rhythm = loadCases("rhythm")[0];
for (const [example, other] of [[launch, rhythm], [rhythm, launch]]) {
  test(`自主性验收 ${example.id} 只用当前反馈，重启后既能停止也能按计划试一次`, async () => {
    const cwd = process.cwd();
    const { PATH, STUB_PI, STUB_PI_CASE } = process.env;
    const lines: string[] = [];
    const feedback: string[] = [];
    const unrelated = [other.word, other.sense, other.question, other.hint, other.independent, other.guessed];
    await verifyAutonomy(
      example,
      async (prompt, document) => {
        assert.equal(process.env.PATH, PATH);
        assert.equal(process.env.STUB_PI, STUB_PI);
        assert.equal(process.env.STUB_PI_CASE, STUB_PI_CASE);
        assert.match(document, /使命/);
        assert.notEqual(process.cwd(), cwd);
        const input = JSON.parse(prompt.split("\n").at(-1)!);
        feedback.push(input.feedback);
        const excluded = input.feedback === example.independent ? example.guessed : example.independent;
        for (const text of [excluded, ...unrelated]) {
          assert.ok(!prompt.includes(text) && !document.includes(text), `规划请求混入其他证据：${text}`);
        }
        return offlinePlanner(example, prompt);
      },
      (message) => lines.push(message),
    );
    assert.deepEqual(feedback, [example.independent, example.guessed]);
    const report = lines.join("\n");
    assert.match(report, /对照 E1.*子目标 G2.*暂停后重启.*0\/1.*恢复后重启.*1\/1.*回查 E2/s);
    assert.ok(report.includes(`中译英 · ${example.question} · 提示「${example.hint}」`));
    assert.ok(report.includes(`判 ${example.word} 正确`));
    for (const text of unrelated) assert.ok(!report.includes(text), `报告混入其他案例：${text}`);
    assert.equal(process.cwd(), cwd);
    assert.equal(process.env.PATH, PATH);
  });
}

test("把所有反馈都当成猜题时，验收失败且恢复工作目录", async () => {
  const cwd = process.cwd();
  await assert.rejects(
    verifyAutonomy(
      launch,
      async () =>
        JSON.stringify({
          objective: "检验题目",
          action: { app: "words", kind: "reduceHint", word: launch.word, sense: launch.sense },
          expected: "验证是否记住",
          stopWhen: "试一次",
        }),
      () => {},
    ),
    /对照反馈/,
  );
  assert.equal(process.cwd(), cwd);
});

test("正反反馈均未生成子目标时，报告缺少正例", async () => {
  await assert.rejects(
    verifyAutonomy(
      launch,
      async () => "null",
      () => {},
    ),
    /模型未根据猜题反馈提出符合授权的子目标.*证据不足/s,
  );
});
