import type { DatabaseSync } from "node:sqlite";
import {
  active,
  beginStage,
  canNotify,
  claimNews,
  failNews,
  installNews,
  newsCommand,
  saveStage,
  schedule,
} from "./state.ts";

export type ResearchStore = ReturnType<typeof openResearch>;

export function openResearch(db: DatabaseSync, grant?: (goal: number, args: string[]) => string) {
  installNews(db, grant);
  // Only new or unfinished requests can produce a notification in this session.
  const previous = Number(db.prepare("SELECT coalesce(max(job_id),0) id FROM news_runs").get()!.id);
  const pending = new Set(
    db
      .prepare("SELECT job_id FROM news_runs WHERE outcome IS NULL")
      .all()
      .map((r) => Number(r.job_id)),
  );
  return {
    active: active.bind(null, db),
    beginStage: beginStage.bind(null, db),
    claimNews: claimNews.bind(null, db),
    failNews: failNews.bind(null, db),
    newsCommand: newsCommand.bind(null, db),
    saveStage: saveStage.bind(null, db),
    schedule: schedule.bind(null, db),
    canNotify: (job: number, source: string) =>
      (job > previous || pending.has(job)) && canNotify(db, job, source),
    canNarrate: canNotify.bind(null, db),
  };
}
