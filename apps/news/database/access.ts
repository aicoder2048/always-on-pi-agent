import * as panel from "./panel.ts";
import type { DatabaseSync } from "node:sqlite";
import { connection, type Store } from "../../../runtime/storage.ts";
import { startCall } from "../../../runtime/calls.ts";
import { active, beginFetch, endFetch } from "./state.ts";
import * as publication from "./publication.ts";
import * as research from "./research.ts";
import * as notifications from "./notices.ts";

export type NewsStore = Store<"news">;
function operation<A extends unknown[], R>(fn: (db: DatabaseSync, ...args: A) => R) {
  return (store: NewsStore, ...args: A) => fn(connection(store, "news"), ...args);
}

export const openResearch = operation(research.openResearch);
export const notices = operation(notifications.notices);
export const published = operation(publication.published);
export const audioStore = operation(publication.audioStore);
export const providerStore = operation((db) => ({
  active: active.bind(null, db),
  beginFetch: beginFetch.bind(null, db),
  endFetch: endFetch.bind(null, db),
  startCall: startCall.bind(null, db),
}));

export const timerSummary = operation(panel.timerSummary);
export const agentStats = operation((db) => {
  const has = (name: string) =>
    !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
  const interests = has("news_interests")
    ? Number(db.prepare("SELECT count(*) AS n FROM news_interests WHERE state='active'").get()?.n ?? 0)
    : 0;
  const reports = has("news_reports")
    ? Number(db.prepare("SELECT count(*) AS n FROM news_reports").get()?.n ?? 0)
    : 0;
  const activeJobs = Number(
    db.prepare("SELECT count(*) AS n FROM inbox WHERE app='news' AND status IN ('pending','running')").get()
      ?.n ?? 0,
  );
  return { interests, reports, active: activeJobs };
});
