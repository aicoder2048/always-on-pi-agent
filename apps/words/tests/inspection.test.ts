import assert from "node:assert/strict";
import { test } from "node:test";
import { openWordsDb as openDb } from "../database/words-db.ts";
import { enqueue, mail, takeMail } from "../../../runtime/db.ts";
import { outboxCard, permissionCard } from "../ui/inspection.ts";
import { permissions } from "../tools.ts";

test("预览未读清单时不进入答题，不泄露题目，不消耗输出", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const book = [{ word: "apple", meanings: ["苹果"], stage: 0, due: 0, mastered: false, last_mistake: null }];
  const quiz = enqueue(db, { kind: "quiz", words: book });
  const info = enqueue(db, { kind: "chat_task", request: "查进度" });
  mail(db, quiz, "quiz", "题目正文");
  mail(db, info, "info", "回复正文");
  db.exec("PRAGMA query_only = ON");
  const card = outboxCard(db, book);
  assert.equal(card.badge, "2 项未读");
  assert.match(card.rows[0].text, /1 题待答/);
  assert.equal(card.rows[1].text, "教练回复");
  assert.doesNotMatch(JSON.stringify(card), /正文/);
  assert.match(outboxCard(db, []).rows[0].text, /旧题/);
  db.exec("PRAGMA query_only = OFF");
  assert.equal(takeMail(db)?.job_id, quiz);
  assert.equal(takeMail(db)?.job_id, info);
  assert.equal(outboxCard(db, book).badge, "0 项未读");
});

test("权限卡展示主 Agent 的提交工具和子 Agent 当前权限，保留待审批动作", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const id = enqueue(db, { kind: "chat_task", request: "删掉 apple" });
  db.prepare("UPDATE inbox SET status='waiting' WHERE id=?").run(id);
  db.exec("PRAGMA query_only = ON");
  const card = permissionCard(db);
  assert.equal(card.badge, "1 项待审批");
  assert.match(card.rows[0].text, /enqueue_task/);
  for (const [tool, rule] of Object.entries(permissions())) {
    const group = card.rows.find((row) => row.label?.includes(rule));
    assert.ok(group?.text.split(" · ").includes(tool));
  }
  assert.match(card.hint!, /approvals/);
});
