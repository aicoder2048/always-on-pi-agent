import assert from "node:assert/strict";
import { test } from "node:test";
import { openWordsDb as openDb } from "../database/words-db.ts";
import { enqueue } from "../../../runtime/db.ts";
import { describeOutput, permissionCard } from "../ui/inspection.ts";
import { permissions } from "../tools.ts";

test("输出描述只给题数和种类，旧词表的题另行标出，不改数据库", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const book = [{ word: "apple", meanings: ["苹果"], stage: 0, due: 0, mastered: false, last_mistake: null }];
  const quiz = enqueue(db, "words", { kind: "quiz", words: book });
  const info = enqueue(db, "words", { kind: "chat_task", request: "查进度" });
  db.exec("PRAGMA query_only = ON");
  assert.match(describeOutput(db, "quiz", quiz, book).text, /1 题待答/);
  assert.match(describeOutput(db, "quiz", quiz, []).text, /旧题/);
  assert.equal(describeOutput(db, "info", info, book).text, "教练回复");
});

test("权限卡展示主 Agent 的提交工具和子 Agent 当前权限，保留待审批动作", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const id = enqueue(db, "words", { kind: "chat_task", request: "删掉 apple" });
  db.prepare("UPDATE inbox SET status='waiting' WHERE id=?").run(id);
  db.exec("PRAGMA query_only = ON");
  const card = permissionCard(db);
  assert.equal(card.badge, "1 项待审批");
  assert.match(card.rows[0].text, /enqueue_task/);
  for (const [tool, rule] of Object.entries(permissions())) {
    const group = card.rows.find((row) => row.label?.includes(rule));
    assert.ok(group?.text.split(" · ").includes(tool));
  }
  assert.match(card.hint!, /aoa:alwayson inbox/);
});
