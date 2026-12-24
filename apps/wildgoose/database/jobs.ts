import { connection, type Store } from "../../../runtime/app-api.ts";

const id = "wildgoose";
export type Found = { kind: string; text: string; status: string; error: string | null; body: string | null };

/** 只读自己的任务，用来把结果送回 Telegram。 */
export function jobs(store: Store<typeof id>) {
  const db = connection(store, id);
  return {
    find(job: number): Found | undefined {
      const row = db
        .prepare(
          `SELECT kind, coalesce(json_extract(payload,'$.text'),'') text, status, error,
            (SELECT body FROM outbox o WHERE o.app=i.app AND o.job_id=i.id ORDER BY o.id DESC LIMIT 1) body
          FROM inbox i WHERE app=? AND id=?`,
        )
        .get(id, job);
      return row as Found | undefined;
    },
    /** 一天内结束的每日播报。通知由宿主去重。 */
    daily: (now: number) =>
      db
        .prepare("SELECT id FROM inbox WHERE app=? AND kind='daily' AND status IN ('done','failed') AND updated>?")
        .all(id, now - 86_400_000)
        .map((row) => Number(row.id)),
  };
}
