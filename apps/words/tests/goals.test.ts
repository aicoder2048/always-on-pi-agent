import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openWordsDb as openDb } from "../database/words-db.ts";
import { enqueue, transaction } from "../../../runtime/db.ts";
import { mail } from "../database/access.ts";
import {
  finishTrial,
  installWordsGoals,
  endTrial,
  reserveTrial,
  restoreUnreadHints,
  trialActive,
  type Planner,
} from "../database/words-goals.ts";
import { addEvidence, addGoal, goalsCommand, history, installGoals } from "../../../core/goals.ts";

const words = [
  { word: "launch", meanings: ["发射", "推出"], due: 1, stage: 1, mastered: false, last_mistake: null },
];
const question = "1 | 中译英 | 请拼写表示「发射」的动词 | ";
const candidate = {
  objective: "检验例句是否暗示了答案",
  action: { app: "words", kind: "reduceHint", word: "launch", sense: "发射" },
  expected: "观察能否独立回忆",
  stopWhen: "试一次后停止",
};
const feedback = "feedback words G1 1 launch 我看到火箭就猜到了";
const grant = "grant G1 words 2 1";

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "goals-"));
  const file = join(dir, "memory.db");
  let db = openDb(file);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true });
  });
  const requests: string[] = [];
  let planner: Planner = async (prompt) => {
    requests.push(prompt);
    return JSON.stringify(candidate);
  };
  const boot = () => {
    installGoals(db, "bird");
    installWordsGoals(db, (prompt, id) => planner(prompt, id));
  };
  boot();
  const grade = enqueue(db, "words", { kind: "grade", words, quiz: question + "rocket", answer: "1. launch" });
  db.prepare("INSERT INTO marks VALUES(?, 'launch', 1)").run(grade);
  db.exec("UPDATE inbox SET status='done'");
  const run = (args: string) => goalsCommand(db, args);
  await run("new 帮我记住英语单词");
  return {
    run,
    requests,
    boot,
    freeze() {
      installWordsGoals(db);
    },
    planWith(next: Planner) {
      planner = next;
    },
    get db() {
      return db;
    },
    restart(enabled = true) {
      db.close();
      db = openDb(file);
      if (enabled) boot();
      else installGoals(db, "bird");
    },
    queue() {
      return enqueue(db, "words", { kind: "quiz", source: "timer", words });
    },
    reserve(job: number) {
      return transaction(db, () => reserveTrial(db, job, words));
    },
  };
}

test("无授权或未启用时只保存。重复反馈及重启不再次规划，相同题位只用一次", async (t) => {
  const h = await setup(t);
  assert.match(await h.run(feedback), /已保存/);
  assert.match(await h.run("G1"), /监护人提出.*未授权.*用户 · E1 反馈/s);
  assert.equal(h.requests.length, 0);
  await h.run(grant);
  assert.match(await h.run("G1"), /监护人授权 · Words.reduceHint 试用 0\/1/);
  h.restart(false);
  await assert.rejects(h.run("plan E1"), /words 未启用/);
  h.restart();
  assert.equal(h.requests.length, 0);
  assert.match(await h.run(feedback), /G2.*E1.*检验例句/);
  await h.run(feedback);
  h.restart();
  await h.run("plan E1");
  await h.run(feedback + "，下次呢");
  assert.equal(h.requests.length, 1);
  assert.match(h.requests[0], /rocket.*1. launch.*看到火箭/);
  const job = h.queue();
  assert.equal(reserveTrial(h.db, job, [{ ...words[0], due: Date.now() + 10000 }]), undefined);
  assert.equal(reserveTrial(h.db, job, [{ ...words[0], meanings: ["推出"] }]), undefined);
  assert.equal(h.reserve(job)?.text, "请拼写表示「发射」的动词");
  assert.equal(h.reserve(job)?.planId, 1);
  assert.equal(h.reserve(h.queue()), undefined);
  assert.match(await h.run("G2"), /试用 1\/1/);
  assert.equal(finishTrial(h.db, job, "shown"), true);
  mail(h.db, job, "quiz", question);
  const grade = enqueue(h.db, "words", { kind: "grade", words, quiz: question, answer: "1. lanch" });
  h.db.prepare("INSERT INTO marks VALUES(?,'launch',0)").run(grade);
  h.db.prepare("UPDATE inbox SET status='done' WHERE id=?").run(grade);
  endTrial(h.db, job, "graded", grade);
  h.restart();
  h.db.exec("PRAGMA query_only=ON");
  assert.match(history(h.db, "E1"), /答对.*实际出题 #2.*无提示.*实际批改 #4 · 答错/s);
  assert.match(await h.run("G2"), /一次观察不足/);
});

test("冻结后不再接受授权、反馈和规划，已有记录可查可删可撤权", async (t) => {
  const h = await setup(t);
  const calls = () => h.requests.length;
  await h.run("grant G1 words 2 5");
  await h.run(feedback);
  await h.run(feedback + "！");
  h.freeze();
  assert.doesNotMatch(await h.run(""), /words|plan E1/);
  await assert.rejects(h.run("grant G1 words 2 1"), /words 不接受授权/);
  await assert.rejects(h.run(feedback + "？"), /words 不接受反馈/);
  for (const action of ["plan E1", "correct E1 改一下"]) await assert.rejects(h.run(action), /已冻结/);
  assert.equal(calls(), 2);
  assert.equal(h.reserve(h.queue()), undefined);
  assert.match(await h.run("G1"), /已冻结.*E1 · 批改 #1/s);
  assert.match(await h.run("G2"), /试验已冻结/);
  assert.match(history(h.db, "E1"), /看到火箭/);
  await h.run("retract E1 confirm");
  assert.doesNotMatch(history(h.db, "E1"), /看到火箭/);
  assert.match(await h.run("revoke G1 words"), /已撤回/);
  await h.run("new 没有用过试验的目标");
  assert.doesNotMatch(await h.run("G4"), /Words/);
});

for (const stage of ["出题中", "未打开"])
  test(`冻结时${stage}的试验停下，恢复普通复习`, async (t) => {
    const h = await setup(t);
    await h.run(grant);
    await h.run(feedback);
    const job = h.queue();
    assert.ok(h.reserve(job));
    if (stage === "未打开") {
      assert.ok(finishTrial(h.db, job, "shown"));
      mail(h.db, job, "quiz", question);
    }
    h.freeze();
    assert.equal(trialActive(h.db, job), false);
    if (stage === "未打开") {
      restoreUnreadHints(h.db);
      assert.match(String(h.db.prepare("SELECT body FROM outbox").get()?.body), /rocket/);
    } else finishTrial(h.db, job, "shown");
    assert.match(history(h.db, "E1"), /已停止/);
    assert.match(await h.run("G2"), /已结束/);
  });

test("其他应用提出的子目标，启用 Words 时也能查看", async (t) => {
  const h = await setup(t);
  const source = addEvidence(h.db, "garden", 1, "叶子黄了");
  addGoal(h.db, "少浇水", "active", "根据 E1", source, 1);
  assert.match(await h.run("G2"), /少浇水/);
  h.freeze();
  assert.match(await h.run("G2"), /少浇水/);
});

test("暂停、恢复和取消在重启后生效。父目标恢复不改变子目标原有的暂停决定", async (t) => {
  const h = await setup(t);
  await h.run(grant);
  await h.run(feedback);
  await h.run("pause G1");
  h.restart();
  const job = h.queue();
  assert.match(await h.run("G2"), /父目标已暂停/);
  assert.equal(h.reserve(job), undefined);
  await h.run("pause G2");
  await h.run("resume G1");
  assert.equal(h.reserve(job), undefined);
  assert.match(await h.run("G2"), /试用 0\/1/);
  await h.run("resume G2");
  h.restart(false);
  assert.match(await h.run("G1"), /Words.reduceHint · 等待启用/);
  assert.match(await h.run("G2"), /进行中 · 内部试验/);
  h.restart();
  assert.match(await h.run("cancel G1"), /confirm/);
  assert.ok(h.reserve(job));
  await h.run("pause G1");
  await h.run("resume G1");
  assert.equal(trialActive(h.db, job), false);
  assert.equal(finishTrial(h.db, job, "shown"), true);
  assert.match(history(h.db, "E1"), /已停止/);
  await h.run("cancel G1 confirm");
  h.restart();
  await assert.rejects(h.run("resume G1"), /已取消/);
  assert.equal(h.reserve(h.queue()), undefined);
});

test("撤回授权、重新授权或授权过期都不能恢复旧计划", async (t) => {
  const h = await setup(t);
  await h.run(grant);
  await h.run(feedback);
  await h.run("revoke G1 words");
  await h.run(grant);
  h.restart();
  assert.match(await h.run("G2"), /授权已撤回/);
  assert.equal(h.reserve(h.queue()), undefined);
  await h.run(feedback + "！");
  t.mock.method(Date, "now", () => Date.UTC(2300, 0, 1));
  assert.equal(h.reserve(h.queue()), undefined);
  assert.match(await h.run("G3"), /授权已到期/);
});

test("同一反馈的并发规划只有一次，暂停期间的迟到结果不能创建计划", async (t) => {
  const h = await setup(t);
  await h.run(grant);
  let reply!: (text: string) => void;
  const pending = new Promise<string>((resolve) => {
    reply = resolve;
  });
  h.planWith(() => pending);
  const running = h.run(feedback);
  assert.match(await h.run(feedback), /规划中/);
  await h.run("pause G1");
  await h.run("resume G1");
  reply(JSON.stringify(candidate));
  assert.match(await running, /已停止/);
  assert.equal(h.requests.length, 0);
  assert.equal(h.reserve(h.queue()), undefined);
});

test("中断的规划与试用均须人工核对，核对后不重发", async (t) => {
  const h = await setup(t);
  await h.run("grant G1 words 2 2");
  let reply!: (text: string) => void;
  const pending = new Promise<string>((resolve) => {
    reply = resolve;
  });
  h.planWith(() => pending);
  const running = h.run(feedback);
  h.boot();
  reply(JSON.stringify(candidate));
  assert.match(await running, /待核对/);
  await h.run("resolve E1 confirm");
  await h.run(feedback);
  assert.equal(h.requests.length, 0);
  h.planWith(async () => JSON.stringify(candidate));
  await h.run(feedback + "！");
  const job = h.queue();
  assert.ok(h.reserve(job));
  finishTrial(h.db, job, "unknown");
  h.db.prepare("UPDATE inbox SET status='unknown' WHERE id=?").run(job);
  h.restart();
  assert.match(history(h.db, "E2"), /待核对/);
  assert.match(await h.run("resolve E2 confirm"), /不再重试/);
  assert.equal(h.db.prepare("SELECT status FROM inbox WHERE id=?").get(job)?.status, "failed");
  assert.equal(h.reserve(job), undefined);
  assert.equal(h.reserve(h.queue()), undefined);
});

test("修订保留关系并停止使用旧推断，撤回删除原话", async (t) => {
  const h = await setup(t);
  await h.run("grant G1 words 2 2");
  await h.run(feedback);
  await h.run("correct E1 我就是不会");
  assert.match(history(h.db, "E1"), /已修订为 E2/);
  assert.equal(h.reserve(h.queue()), undefined);
  assert.match(history(h.db, "E2"), /修订自 E1/);
  await h.run("retract E2 confirm");
  assert.doesNotMatch(history(h.db, "E2"), /我就是不会/);
  assert.equal(h.requests.length, 1);
});

test("模型只能在原词义上减少提示，不能改题、加工具或自授额度", async (t) => {
  const h = await setup(t);
  await h.run("grant G1 words 2 5");
  const answers = [
    null,
    { ...candidate, calls: 2 },
    ...[{ sense: "推出" }, { kind: "delete_word" }, { app: "news" }].map((change) => ({
      ...candidate,
      action: { ...candidate.action, ...change },
    })),
  ];
  for (const [i, result] of answers.entries()) {
    h.planWith(async () => JSON.stringify(result));
    const reply = await h.run(feedback + i);
    assert.match(reply, i === 0 ? /证据不足/ : /不符合约束/);
  }
  assert.equal(h.reserve(h.queue()), undefined);
  assert.match(await h.run("G1"), /规划剩余 0\/5/);
  assert.throws(() => installGoals(h.db, "other"), /身份不匹配/);
});

for (const action of ["accept", "reject"]) {
  test("采纳不授权，拒绝后不能换个说法重复提议 · " + action, async (t) => {
    const h = await setup(t);
    await h.run("grant G1 words 2 2");
    const suggest = (label: string) => {
      h.planWith(async () => JSON.stringify({ proposal: label, reason: "改进教学" }));
      return h.run(feedback + label);
    };
    await suggest("学习教学法");
    assert.match(await h.run("G2"), /待采纳/);
    await assert.rejects(h.run("grant G2 words 2 2"));
    await h.run(action + " G2");
    if (action === "accept") assert.match(await h.run("G2"), /监护人 · 采纳，未授权/);
    else {
      await suggest("学习如何教学");
      await assert.rejects(h.run("G3"));
      await assert.rejects(h.run("accept G2"));
    }
  });
}
