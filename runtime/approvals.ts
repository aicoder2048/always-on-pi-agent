import type { DatabaseSync as DB } from "node:sqlite";
import { mail, transaction, type Action } from "./db.ts";

/** 批准后任务重新排队，拒绝后不再执行。只处理仍在等待的任务，重复处理报错。 */
export function decide(db: DB, id: number, approve: boolean, app?: string) {
  return transaction(db, () => {
    const row = db
      .prepare("SELECT app, pending_action, grants FROM inbox WHERE id=? AND status='waiting' AND (? IS NULL OR app=?)")
      .get(id, app ?? null, app ?? null) as { app: string; pending_action: string | null; grants: string } | undefined;
    if (!row) throw new Error("找不到这个等待批准的任务，请用 /aoa:alwayson inbox 查看编号。");
    const grants: Action[] = JSON.parse(row.grants || "[]");
    if (approve && row.pending_action) {
      try {
        grants.push(JSON.parse(row.pending_action) as Action);
      } catch {
        // 待批动作不是结构化内容时，只保留原有授权
      }
    }
    db.prepare("UPDATE inbox SET status=?, grants=?, pending_action=NULL, updated=? WHERE id=?").run(
      approve ? "pending" : "denied",
      JSON.stringify(grants),
      Date.now(),
      id,
    );
    db.prepare("UPDATE outbox SET status='read' WHERE app=? AND job_id=? AND kind='approval'").run(row.app, id);
    db.prepare(
      "UPDATE model_calls SET events=events||? WHERE id=(SELECT max(id) FROM model_calls WHERE ref=?)",
    ).run(approve ? " · 监护人批准" : " · 监护人拒绝", String(id));
    if (!approve) mail(db, id, "info", `任务 #${id} 已拒绝，没有执行这次操作。`, row.app);
    return row.app;
  });
}
