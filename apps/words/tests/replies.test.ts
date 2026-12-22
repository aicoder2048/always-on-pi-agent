import assert from "node:assert/strict";
import { test } from "node:test";
import { workerName } from "../../../core/config.ts";
import { openWordsDb as openDb } from "../database/words-db.ts";
import { enqueue, mail } from "../../../runtime/db.ts";
import { initialize } from "../loop.ts";
import { nextReply, replyCard, replyMessage } from "../replies.ts";

function setup(t: import("node:test").TestContext) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  initialize(db, "minute");
  return db;
}

test("空闲时取出最早一条未读的教练回复，只取 info，不改变已读状态", (t) => {
  const db = setup(t);
  const quiz = enqueue(db, { kind: "quiz", words: [] });
  const ask = enqueue(db, { kind: "chat_task", request: "查进度" });
  mail(db, quiz, "quiz", "题目");
  mail(db, ask, "info", "第一条回复");
  mail(db, ask, "info", "第二条回复");
  const reply = nextReply(db, {});
  assert.equal(reply?.body, "第一条回复");
  assert.equal(nextReply(db, {})?.body, "第一条回复", "只有真正显示后才标记已读");
});

test("答题、批改或前台忙时先不弹出，留在 Outbox", (t) => {
  const db = setup(t);
  mail(db, enqueue(db, { kind: "chat_task", request: "查进度" }), "info", "回复");
  assert.equal(nextReply(db, { answering: true }), undefined);
  assert.equal(nextReply(db, { busy: true }), undefined);
  assert.equal(nextReply(db, {})?.body, "回复");
});

test("闲聊暂停、有未读练习或排队任务，都不挡住教练回复", (t) => {
  const db = setup(t);
  db.exec("UPDATE timers SET paused=1 WHERE id='smalltalk'");
  mail(db, enqueue(db, { kind: "quiz", words: [] }), "quiz", "题目");
  enqueue(db, { kind: "chat_task", request: "还在排队" });
  mail(db, enqueue(db, { kind: "chat_task", request: "查进度" }), "info", "回复");
  assert.equal(nextReply(db, {})?.body, "回复");
});

test("回复卡和写进青鸟上下文的文本都标明是教练说的", () => {
  const card = replyCard("你掌握了 3 个词");
  assert.equal(card.badge, "Inbox → Worker → Outbox → TUI");
  assert.equal(card.title, `${workerName} · 回复`);
  assert.deepEqual(card.rows, [{ text: "你掌握了 3 个词" }]);
  assert.equal(replyMessage("你掌握了 3 个词"), `「${workerName}回复」你掌握了 3 个词`);
});
