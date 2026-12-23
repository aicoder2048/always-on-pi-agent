import type { DatabaseSync } from "node:sqlite";
import type { Report } from "../web/reports.ts";
import { sourceRow } from "../heat.ts";
import type { Source } from "../types.ts";

/** 报告引用的材料，按引用顺序。 */
export function citationsOf(db: DatabaseSync, report: number): Source[] {
  return db
    .prepare(
      `SELECT s.* FROM news_reports r, json_each(r.sources) ref
    JOIN news_sources s ON s.job_id=r.job_id AND s.id=ref.value
    WHERE r.id=? ORDER BY ref.key`,
    )
    .all(report)
    .map(sourceRow);
}

export function readReports(db: DatabaseSync) {
  const rows = db
    .prepare(
      `
    SELECT r.id, r.job_id job, q.question, r.previous, r.summary, r.body, n.topic, n.source, i.updated AS "at"
    FROM news_reports r JOIN news_runs n ON n.job_id=r.job_id JOIN inbox i ON i.id=r.job_id AND i.app='news'
    LEFT JOIN news_questions q ON q.id=r.question_id ORDER BY i.updated DESC, r.id DESC
  `,
    )
    .all() as Omit<Report, "citations">[];
  return rows.map((row) => ({ ...row, citations: citationsOf(db, row.id) }));
}

export function published(db: DatabaseSync, id: number) {
  return !!db.prepare("SELECT 1 FROM news_reports WHERE id=?").get(id);
}

export function audioStore(db: DatabaseSync, voice: string, options: { tts?: boolean; newOnly?: boolean }) {
  const latest = db.prepare("SELECT coalesce(max(id),0) id FROM news_reports");
  let after = 0;
  if (options.tts) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS news_audio(
        report INTEGER PRIMARY KEY REFERENCES news_reports, voice TEXT NOT NULL, ready INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS news_audio_start(id INTEGER PRIMARY KEY, afterReportId INTEGER NOT NULL);
    `);
    if (options.newOnly !== false) {
      db.exec("INSERT OR IGNORE INTO news_audio_start SELECT 1,coalesce(max(id),0) FROM news_reports");
      after = Number(
        db.prepare("SELECT afterReportId FROM news_audio_start WHERE id=1").get()!.afterReportId,
      );
    }
  } else if (
    options.tts === false &&
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='news_audio_start'").get()
  ) {
    db.exec("DELETE FROM news_audio_start WHERE id=1");
  }

  const recording = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='news_audio'").get()
    ? db.prepare("SELECT voice,ready FROM news_audio WHERE report=?")
    : undefined;
  return {
    after,
    readReports: () => readReports(db),
    latest: () => Number(latest.get()!.id),
    recording: (id: number) => recording?.get(id) as { voice: string; ready: number } | undefined,
    mark(id: number, ready: number) {
      db.prepare("INSERT OR REPLACE INTO news_audio(report,voice,ready) VALUES(?,?,?)").run(id, voice, ready);
    },
    job: (id: number) => Number(db.prepare("SELECT job_id FROM news_reports WHERE id=?").get(id)?.job_id),
  };
}
