import type { DatabaseSync } from "node:sqlite";

import { now } from "../clock.ts";

export function panel(db: DatabaseSync) {
  const { active, unread, reports, interests } = db
    .prepare(
      `
    SELECT (SELECT count(*) FROM inbox WHERE app='news' AND status IN ('pending','running')) active,
           (SELECT count(*) FROM outbox WHERE app='news' AND status='unread') unread,
           (SELECT count(*) FROM news_reports) reports,
           (SELECT count(*) FROM news_interests WHERE state='active') interests
  `,
    )
    .get()!;
  const timers = db.prepare(`
    SELECT count(*) FILTER (WHERE g.state='active' AND (a.flex=0 OR s.state='active')) active,
           count(*) FILTER (WHERE g.state='paused' OR s.state='paused') paused,
           min(CASE WHEN a.flex=0 THEN a.due ELSE s.due END) FILTER (
             WHERE g.state='active' AND (a.flex=0 OR s.state='active')
             AND (CASE WHEN a.flex=0 THEN a.due ELSE s.due END)<a.expires
           ) next_due
      FROM news_grants a JOIN goals g ON g.id=a.goal
      LEFT JOIN news_schedules s ON a.id=s.grant_id AND s.state!='removed'
     WHERE a.revoked IS NULL AND a.expires>? AND a.used<a.rounds
       AND g.state IN ('active','paused') AND (a.flex=0 OR s.id IS NOT NULL)
  `).get(now(db))!;
  return {
    active: Number(active), unread: Number(unread), reports: Number(reports), interests: Number(interests),
    timers: { active: Number(timers.active), paused: Number(timers.paused) },
    nextDue: timers.next_due === null ? undefined : Number(timers.next_due),
  };
}

export function timerSummary(db: DatabaseSync) {
  const { timers, nextDue } = panel(db);
  return (
    `运行 ${timers.active} · 暂停 ${timers.paused}` +
    (nextDue === undefined ? "" : ` · 下次 ${new Date(nextDue).toLocaleString("zh-CN")}`)
  );
}

export function jobDetails(db: DatabaseSync, ref: string, status: string): string[] {
  const lines: string[] = [];
  const run = db.prepare("SELECT source, outcome, reason FROM news_runs WHERE job_id=?").get(ref);
  if (run) {
    lines.push(`News · ${run.source} · ${run.outcome || status} ${run.reason || ""}`);
    for (const step of db
      .prepare("SELECT stage, state, started FROM news_steps WHERE job_id=? ORDER BY rowid")
      .all(ref)) {
      lines.push(`${new Date(Number(step.started)).toLocaleString("zh-CN")} · ${step.stage} · ${step.state}`);
    }
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='news_fetches'").get())
      for (const f of db.prepare("SELECT * FROM news_fetches WHERE job_id=? ORDER BY rowid").all(ref))
        lines.push(`${f.stage} · ${f.source} · ${f.state} · ${f.detail || ""}`);
    const ids = db.prepare("SELECT id FROM news_sources WHERE job_id=? ORDER BY rowid").all(ref);
    if (ids.length) lines.push("材料 " + ids.map((row) => row.id).join("、"));
    lines.push("在 /aoa:news open 的「调研」页查看任务 #" + ref);
  }

  return lines;
}
