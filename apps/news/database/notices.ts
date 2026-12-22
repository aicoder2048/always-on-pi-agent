import type { DatabaseSync as DB } from "node:sqlite";

export type Notices = ReturnType<typeof notices>;

export function notices(db: DB) {
  return {
    request: (key: string) => db.prepare("SELECT job_id,topic FROM news_runs WHERE request_id=?").get(key),
    counts: () =>
      db
        .prepare("SELECT count(*) total, count(*) FILTER (WHERE outcome IS NULL) pending FROM news_runs")
        .get()!,
    result(job: number) {
      return db
        .prepare(
          `SELECT r.outcome,coalesce(q.question,r.topic) topic,i.updated,p.id,p.body
    FROM news_runs r JOIN inbox i ON i.id=r.job_id AND i.app='news'
    LEFT JOIN news_questions q ON q.id=r.question_id LEFT JOIN news_reports p ON p.job_id=r.job_id
    WHERE r.job_id=?`,
        )
        .get(job);
    },
    finished: (job: number) =>
      !!db.prepare("SELECT 1 FROM news_runs WHERE job_id=? AND outcome IS NOT NULL").get(job),
    scheduled(binding: string) {
      return db
        .prepare(
          `
        SELECT r.job_id FROM news_runs r JOIN news_schedules s ON r.schedule_id=s.id
        WHERE s.binding=? AND r.outcome IS NOT NULL
      `,
        )
        .all(binding)
        .map((row) => Number(row.job_id));
    },
  };
}
