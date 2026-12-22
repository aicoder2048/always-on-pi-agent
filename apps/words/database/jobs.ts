import type { DatabaseSync as DB } from "node:sqlite";

type Mail = {
  id: number;
  job_id: number;
  kind: "quiz" | "feedback" | "approval" | "info" | "smalltalk";
  body: string;
};

export function expireSmalltalk(db: DB) {
  db.prepare(
    "UPDATE inbox SET status='cancelled', updated=? WHERE app='words' AND kind='smalltalk' AND status IN ('pending','running')",
  ).run(Date.now());
  db.exec("UPDATE outbox SET status='dismissed' WHERE app='words' AND kind='smalltalk' AND status='unread'");
}

export function takeMail(db: DB) {
  return db
    .prepare(
      `
    UPDATE outbox SET status='read'
    WHERE id=(SELECT id FROM outbox WHERE status='unread' AND app='words' ORDER BY id LIMIT 1)
    RETURNING id, job_id, kind, body
  `,
    )
    .get() as Mail | undefined;
}

/** 人工核对结果未知的改词请求。 */
export function resolveChat(db: DB, id: number) {
  const result = db
    .prepare(
      "UPDATE inbox SET status='failed',error='监护人已核对，不再重试',updated=? WHERE app='words' AND id=? AND kind='chat_task' AND status='unknown'",
    )
    .run(Date.now(), id);
  return result.changes ? "已核对，不再重试。" : "没有这项待核对的操作。";
}
