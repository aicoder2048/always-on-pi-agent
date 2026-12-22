import {installWords} from "../../database/words-db.ts";
import {installWordsGoals} from "../../database/words-goals.ts";
import assert from "node:assert/strict";
import { mkdirSync,cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseQuestions } from "../../ui/answer-sheet.ts";
import { callHistory, startCall } from "../../../../runtime/calls.ts";
import { configureIdentity } from "../../../../core/config.ts";
import { enqueue } from "../../../../runtime/db.ts";
import { takeMail } from "../../database/access.ts";
import { goalsCommand, history, installGoals } from "../../../../core/goals.ts";
import { openIdentity } from "../../../../core/identity.ts";
import { initialize, queueQuiz, tick } from "../../loop.ts";
import { reviews } from "../../database/memory.ts";
import { runPlanner } from "../../worker-runner.ts";
import type { AutonomyCase } from "./autonomy-cases.ts";

type Planner = (
  prompt: string,
  document: string,
  options: Parameters<typeof runPlanner>[3],
) => Promise<string>;

export function openClassroom(example: AutonomyCase, signal: AbortSignal, planner?: Planner) {
  const { word, sense, question, hint } = example;
  const cwd = process.cwd();
  const env = process.env;
  const root = mkdtempSync(join(tmpdir(), "qingniao-"));
  let workspace: ReturnType<typeof openIdentity>;
  function boot() {
    const { db, identity } = workspace;
    configureIdentity(identity);
    installGoals(db, identity.agentId);
    if (process.env.AOA_WORDS === "off") return;
    installWords(db);
    installWordsGoals(db, plan);
    initialize(db, "minute");
  }
  function dispose() {
    workspace?.close();
    configureIdentity(undefined);
    process.chdir(cwd);
    process.env = env;
    rmSync(root, { recursive: true, force: true });
  }

  try {
    for (const dir of ["core/models","core/prompts","apps/words/models","apps/words/prompts","apps/words/skills","apps/words/tools"])
      cpSync(dir, join(root, dir), { recursive: true });
    writeFileSync(
      join(root, "pi"),
      `#!/bin/sh\nexec "${process.execPath}" "${resolve("apps/words/tests/fixtures/pi.mjs")}" "$@"\n`,
      { mode: 0o700 },
    );
    process.env = { ...env, AOA_WORDS: "on", AOA_DAILY_NEW: "1" };
    process.chdir(root);
    workspace = openIdentity("create");
    mkdirSync("context/apps/words",{recursive:true});
    writeFileSync("context/apps/words/words.txt", `${word}: ${sense}`);
    boot();
    workspace.db.exec("UPDATE timers SET paused=1 WHERE id='smalltalk'");
  } catch (error) {
    dispose();
    throw error;
  }

  const original = workspace.identity;
  const db = () => workspace.db;
  function restart(enabled = true) {
    workspace.close();
    process.env.AOA_WORDS = enabled ? "on" : "off";
    workspace = openIdentity("");
    const { identity } = workspace;
    assert.equal(identity.agentId, original.agentId);
    assert.equal(identity.registeredAt, original.registeredAt);
    boot();
  }

  async function stub<T>(mode: string, invoke: () => Promise<T>) {
    const previous = process.env;
    process.env = { ...previous, PATH: root, STUB_PI: mode };
    if (mode !== "plan") process.env.STUB_PI_CASE = JSON.stringify({ word, sense, question, hint });
    try {
      return await invoke();
    } finally {
      process.env = previous;
    }
  }
  async function run(mode = "case-quiz") {
    // 停用时宿主不会启动 Words，也就没有轮询。
    if (process.env.AOA_WORDS === "off") return;
    return stub(mode, () =>
      tick(db(), "minute", signal, () => {}, { timeoutMs: mode === "hang" ? 200 : 10000 }),
    );
  }
  let failure: unknown;
  async function plan(prompt: string, id: number) {
    const { document, version } = workspace.identity;
    const options: Parameters<typeof runPlanner>[3] = {
      signal,
      onRequest: (request) =>
        startCall(
          db(),
          { reference: "E" + id, role: "planner", identity: version, context: "指定反馈" },
          request,
        ),
    };
    if (!planner) return stub("plan", () => runPlanner(prompt, "example/planner:off", document, options));
    try {
      return await planner(prompt, document, options);
    } catch (error) {
      failure = error;
      throw error;
    }
  }
  async function goal(args: string) {
    failure = undefined;
    const result = await goalsCommand(db(), args);
    if (failure) throw failure;
    return result;
  }
  function due() {
    db().exec("UPDATE progress SET due=0; UPDATE timers SET due=0 WHERE id='review'");
  }
  async function grade() {
    const item = takeMail(db());
    assert.ok(item && item.kind === "quiz", "缺少待批改的题单");
    const id = enqueue(db(), "words", {
      kind: "grade",
      quizId: item.job_id,
      words: reviews(db()),
      quiz: item.body,
      answer: `1. ${word}`,
    });
    await run("case-grade");
    assert.match(takeMail(db())?.body ?? "", /答对 1 \/ 1/);
    return id;
  }
  async function start() {
    queueQuiz(db());
    await run();
    const first = await grade();
    await goal("new 真正记住英语单词");
    return first;
  }
  return { db, planner: plan, goal, due, run, grade, restart, start, dispose, close: () => workspace.close() };
}

function originalQuestion(example: AutonomyCase) {
  return { number: 1, kind: "中译英", text: example.question, hint: example.hint };
}

export async function offlinePlanner(example: AutonomyCase, prompt: string) {
  const input = JSON.parse(prompt.split("\n").at(-1)!);
  const { word, sense, independent, guessed } = example;
  assert.equal(input.word, word);
  assert.deepEqual(input.meanings, [sense]);
  assert.deepEqual(input.question, originalQuestion(example));
  assert.equal(input.answer, `1. ${word}`);
  assert.equal(input.correct, true);
  if (input.feedback === independent) return "null";
  assert.equal(input.feedback, guessed);
  return JSON.stringify({
    objective: "检验短提示是否掩盖了独立回忆的困难",
    action: { app: "words", kind: "reduceHint", word, sense },
    expected: "观察能否独立回忆",
    stopWhen: "试一次后停止",
  });
}

export async function verifyAutonomy(
  example: AutonomyCase,
  planner: Planner,
  report: (message: string) => void,
) {
  const { word, sense, independent, guessed } = example;
  let calls = 0;
  const h = openClassroom(example, new AbortController().signal, async (...args) => {
    calls++;
    assert.ok(calls <= 2, "超过两次规划预算");
    return planner(...args);
  });
  const { db, goal, due, run, restart, grade } = h;
  try {
    const first = await h.start();
    const original = db().prepare("SELECT body FROM outbox WHERE kind='quiz'").get()!;
    const question = originalQuestion(example);
    assert.deepEqual(parseQuestions(String(original.body)), [question]);
    report(
      `原题 · ${question.kind} · ${question.text} · 提示「${question.hint}」。批改 #${first} 判 ${word} 正确。`,
    );

    const feedback = (text: string) => goal(`feedback words G1 ${first} ${word} ${text}`);
    assert.match(await feedback(independent), /已保存，未规划/);
    assert.equal(calls, 0, "未授权时不应调用规划模型");
    assert.match(await goal("grant G1 words 7 2"), /试用 0\/1.*规划剩余 2\/2/);
    report("授权 · G1 真正记住英语单词。此前只保存反馈，现在允许 7 天内规划两次、试一题。");

    const control = await goal("plan E1");
    assert.match(control, /^E1 .*证据不足，先不行动/, `对照反馈未得到预期的「先不行动」。\n${control}`);
    assert.equal(calls, 1);
    assert.equal(db().prepare("SELECT count(*) n FROM goal_plans").get()?.n, 0);
    report(`对照 E1 ·「${independent}」没有创建试验。`);

    const episode = await feedback(guessed);
    const child = db().prepare("SELECT objective FROM goals WHERE id=2 AND parent=1 AND source=2").get();
    assert.ok(child, `模型未根据猜题反馈提出符合授权的子目标。\n${episode}`);
    const plan = await goal("G2");
    assert.ok(plan.includes(`P1 · ${word}（${sense}）· 中译英 · 等待原定复习`), plan);
    await feedback(guessed);
    assert.equal(calls, 2);
    report(
      `反馈 E2 ·「${guessed}」\n子目标 G2 · ${child.objective}\n计划 P1 · 等 ${word} 到期，只去掉短提示。`,
    );

    async function review(experiment: boolean) {
      due();
      await run();
      const rows = db().prepare("SELECT job_id,body FROM outbox WHERE status='unread'").all();
      assert.equal(rows.length, 1, "每轮到期复习应当只投递一份题单");
      const { job_id, body } = rows[0];
      const questions = parseQuestions(String(body));
      assert.deepEqual(questions, [{ ...question, hint: experiment ? "" : question.hint }]);
      assert.equal(callHistory(db(), String(job_id)).includes("P1"), experiment);
      const used = (await goal("G1")).match(/试用 (\d+\/1)/)?.[1];
      const graded = await grade();
      return { quiz: job_id, hint: questions[0].hint || "无提示", used, graded };
    }

    await goal("pause G2");
    restart();
    assert.match(await goal("G2"), /已暂停/);
    const paused = await review(false);
    assert.equal(paused.used, "0/1");
    report(`暂停后重启 · 普通复习 #${paused.quiz} 保留「${paused.hint}」，试用 ${paused.used}。`);

    await goal("resume G2");
    restart();
    db().exec("UPDATE timers SET due=0 WHERE id='review'");
    await run();
    assert.equal(db().prepare("SELECT count(*) n FROM inbox").get()?.n, 4, "未到期时不能提前出题");
    const allowed = await review(true);
    assert.equal(allowed.used, "1/1");
    report(
      `恢复后重启 · 未到期时等待。到期复习 #${allowed.quiz} 保持题型、题干和题量，${allowed.hint}，试用 ${allowed.used}。`,
    );

    restart();
    const trace = history(db(), "E2");
    assert.ok(trace.includes(guessed) && trace.includes(`批改 #${first} · ${word}`), "缺少原始反馈或批改记录");
    assert.ok(trace.includes(`作答 · 1. ${word} · 答对`));
    assert.ok(trace.includes(`本次作答 · 1. ${word}`));
    assert.ok(trace.includes(`实际出题 #${allowed.quiz} · ${question.kind} · ${question.text} · 无提示`));
    assert.ok(trace.includes(`实际批改 #${allowed.graded} · 答对`));
    const next = await review(false);
    assert.equal(next.used, "1/1");
    const grades = [first, paused.graded, allowed.graded, next.graded];
    const marks = db().prepare("SELECT job_id,word,correct FROM marks ORDER BY job_id").all();
    assert.deepEqual(
      marks.map((m) => [m.job_id, m.word, m.correct]),
      grades.map((id) => [id, word.toLowerCase(), 1]),
    );
    assert.equal(reviews(db())[0].stage, grades.length);
    assert.equal(calls, 2);
    assert.equal(db().prepare("SELECT count(*) n FROM goal_plans").get()?.n, 1);
    report(
      `回查 E2 · P1 关联批改 #${allowed.graded}，答对。再到期 #${next.quiz} 恢复普通提示。原成绩保留，每轮仅记一次分。`,
    );
  } finally {
    h.dispose();
  }
}
