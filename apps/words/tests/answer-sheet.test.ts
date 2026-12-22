import assert from "node:assert/strict";
import { test } from "node:test";
import { answerText, back, current, parseQuestions, record, skip, SKIPPED, startSheet } from "../ui/answer-sheet.ts";

const quiz = [
  "1 | 中译英 | 恐龙生活在“古代的”世界 | 7 个字母",
  "2 | 英译中 | We set up camp by the lake. | 和帐篷有关",
  "3 | 填空 | Can a T-Rex ___ fast? | 跑",
].join("\n");

test("按题号解析题目，题数以解析出的题目为准", () => {
  const questions = parseQuestions(quiz);
  assert.equal(questions.length, 3);
  assert.deepEqual(questions[1], { number: 2, kind: "英译中", text: "We set up camp by the lake.", hint: "和帐篷有关" });
  assert.equal(startSheet(quiz, 3).total, 3);
});

test("一题一题记录答案，答完最后一题才算完成", () => {
  let sheet = startSheet(quiz, 3);
  assert.equal(current(sheet, quiz)?.number, 1);
  sheet = record(sheet, " ancient ");
  assert.equal(sheet.index, 1);
  assert.equal(sheet.done, false);
  sheet = record(sheet, "露营");
  sheet = record(sheet, "run");
  assert.equal(sheet.done, true);
  assert.equal(answerText(sheet), "1. ancient\n2. 露营\n3. run");
});

test("/skip 记为跳过，保证每个词都会被批改；/back 回到上一题重答", () => {
  let sheet = skip(startSheet(quiz, 3));
  assert.equal(sheet.answers[0], SKIPPED);
  sheet = record(sheet, "露营");
  const previous = back(sheet);
  assert.ok(typeof previous !== "string");
  assert.equal(previous.index, 1);
  sheet = record(previous, "野营");
  sheet = record(sheet, "run");
  assert.equal(answerText(sheet), `1. ${SKIPPED}\n2. 野营\n3. run`);
  assert.equal(typeof back(startSheet(quiz, 3)), "string", "第一题之前没有上一题");
});

test("单题答案里的换行压成一行，空答案不算数", () => {
  const sheet = record(startSheet(quiz, 3), "look\n  after ");
  assert.equal(sheet.answers[0], "look after");
  assert.throws(() => record(sheet, "   "), /答案不能为空/);
});

test("题目行数和本轮词数对不上时，整组只收一次答案，原样交给批改", () => {
  const broken = quiz.replace("2 | 英译中 | We set up camp by the lake. | 和帐篷有关", "2. 旧格式的题");
  for (const [text, count] of [[broken, 3], [quiz, 5], ["先想想这组题\n不是标准格式", 2]] as const) {
    const sheet = startSheet(text, count);
    assert.equal(sheet.whole, true);
    assert.equal(sheet.total, 1);
    assert.equal(current(sheet, text), undefined);
    assert.equal(answerText(record(sheet, "1 ancient 2 露营 3 run")), "1 ancient 2 露营 3 run");
  }
  assert.equal(startSheet(quiz, 3).whole, false);
});
