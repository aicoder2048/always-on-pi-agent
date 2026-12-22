import type { DatabaseSync as DB } from "node:sqlite";
import { mail, transaction, type Action } from "../../../runtime/db.ts";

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

export function decide(db: DB, id: number, approve: boolean) {
  transaction(db, () => {
    const row = db
      .prepare("SELECT pending_action, grants FROM inbox WHERE app='words' AND id=? AND status='waiting'")
      .get(id);
    if (!row) throw new Error("找不到这个等待批准的任务，请用 /aoa:approvals 查看编号。");
    const grants: Action[] = JSON.parse(String(row.grants));
    if (approve) grants.push(JSON.parse(String(row.pending_action)));
    db.prepare("UPDATE inbox SET status=?, grants=?, pending_action=NULL, updated=? WHERE id=?").run(
      approve ? "pending" : "denied",
      JSON.stringify(grants),
      Date.now(),
      id,
    );
    db.prepare("UPDATE outbox SET status='read' WHERE app='words' AND job_id=? AND kind='approval'").run(id);
    db.prepare(
      "UPDATE model_calls SET events=events||? WHERE id=(SELECT max(id) FROM model_calls WHERE ref=?)",
    ).run(approve ? " · 监护人批准" : " · 监护人拒绝", String(id));
    if (!approve) mail(db, id, "info", `任务 #${id} 已拒绝，没有执行这次操作。`, "words");
  });
}
