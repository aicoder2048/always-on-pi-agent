import type { DatabaseSync as DB } from "node:sqlite";

export type InboxItem = {
  id: number;
  app: string;
  kind: string;
  source: string | null;
  status: string;
  attempts: number;
  error: string | null;
  pending_action: string | null;
  unread: number;
};

const fields = `i.id, i.app, i.kind, json_extract(i.payload, '$.source') source, i.status, i.attempts, i.error,
  i.pending_action, EXISTS(SELECT 1 FROM outbox o WHERE o.app=i.app AND o.job_id=i.id AND o.status='unread') unread`;

/** 待审批和未读在前，其余按时间从新到旧。 */
export const inboxItems = (db: DB) =>
  db
    .prepare(`SELECT ${fields} FROM inbox i ORDER BY i.status='waiting' DESC, unread DESC, i.id DESC LIMIT 10`)
    .all() as InboxItem[];

export const inboxItem = (db: DB, id: number) =>
  db.prepare(`SELECT ${fields} FROM inbox i WHERE i.id=?`).get(id) as InboxItem | undefined;

/** `335` 和 `open 335` 都是打开任务 335。 */
export function taskNumber(args: string) {
  const match = /^(?:open\s+)?#?([1-9]\d{0,14})$/i.exec(args);
  return match ? Number(match[1]) : undefined;
}
