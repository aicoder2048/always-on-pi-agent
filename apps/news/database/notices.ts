import type { DatabaseSync as DB } from "node:sqlite";
import { reportTitle } from "./reports.ts";

export type Notices = ReturnType<typeof notices>;

export function notices(db: DB) {
  return {
    request: (key: string) =>
      db.prepare("SELECT job_id,topic,interest FROM news_runs WHERE request_id=?").get(key),
    interests: () =>
      db
        .prepare("SELECT name,state FROM news_interests WHERE state!='removed' ORDER BY id LIMIT 30")
        .all()
        .map((row) => String(row.name) + (row.state === "paused" ? "（已暂停）" : "")),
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
    unreadTitles(limit: number) {
      const rows = db.prepare(`
        SELECT p.body, q.question, r.topic FROM outbox o
        JOIN news_reports p ON p.job_id=o.job_id
        JOIN news_runs r ON r.job_id=p.job_id
        LEFT JOIN news_questions q ON q.id=p.question_id
        WHERE o.app='news' AND o.kind='news' AND o.status='unread'
        ORDER BY p.id DESC LIMIT ?
      `).all(limit) as { body: string; question: string | null; topic: string }[];
      return rows.map(({ body, question, topic }) => reportTitle(body, question, topic));
    },
    latestReports(limit = 3) {
      return db
        .prepare(
          `SELECT p.id, r.job_id, coalesce(q.question, r.topic) AS topic, i.updated
           FROM news_reports p
           JOIN news_runs r ON r.job_id=p.job_id
           JOIN inbox i ON i.id=r.job_id AND i.app='news'
           LEFT JOIN news_questions q ON q.id=r.question_id
           ORDER BY p.id DESC LIMIT ?`,
        )
        .all(limit) as Array<{ id: number; job_id: number; topic: string; updated: number }>;
    },
    /** 没有新内容的定时任务不通知，失败仍会通知。 */
    scheduled(binding: string) {
      return db
        .prepare(
          `
        SELECT r.job_id FROM news_runs r JOIN news_schedules s ON r.schedule_id=s.id
        WHERE s.binding=? AND r.outcome IS NOT NULL AND r.outcome!='quiet'
      `,
        )
        .all(binding)
        .map((row) => Number(row.job_id));
    },
  };
}
