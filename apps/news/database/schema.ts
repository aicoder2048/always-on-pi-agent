import { now as newsTime } from "../clock.ts";
import type { DatabaseSync as DB } from "node:sqlite";
import { resumeSchedules } from "./schedules.ts";
import {
  enqueue,
  goalGrantActive,
  registerGoalApp,
  syncGoalGrants,
  transaction,
  updateJob,
} from "../../../runtime/app-api.ts";

export function installNews(db: DB, grant?: (goal: number, args: string[]) => string) {
  transaction(db, () => {
    if (
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name='news_schema'").get() &&
      ![1, 2, 3, 4].includes(Number(db.prepare("SELECT max(version) v FROM news_schema").get()?.v))
    )
      throw new Error("不支持此 News 数据版本。");
    db.exec(`
      CREATE TABLE IF NOT EXISTS news_schema(version INTEGER PRIMARY KEY, manual_cursor INTEGER NOT NULL);
      INSERT INTO news_schema SELECT 1,0 WHERE NOT EXISTS (SELECT 1 FROM news_schema);
      CREATE TABLE IF NOT EXISTS news_interests(
        id INTEGER PRIMARY KEY, name TEXT NOT NULL, normalized TEXT NOT NULL UNIQUE,
        state TEXT NOT NULL DEFAULT 'active', resumed INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS news_grants(
        id INTEGER PRIMARY KEY, goal INTEGER NOT NULL REFERENCES goals, interests TEXT NOT NULL,
        source TEXT NOT NULL, expires INTEGER NOT NULL, rounds INTEGER NOT NULL,
        used INTEGER NOT NULL DEFAULT 0, cursor INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL,
        revoked INTEGER, skip TEXT, CHECK(used BETWEEN 0 AND rounds)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS current_news_grant ON news_grants(goal) WHERE revoked IS NULL;
      CREATE TABLE IF NOT EXISTS news_runs(
        job_id INTEGER PRIMARY KEY REFERENCES inbox, request_id TEXT UNIQUE, grant_id INTEGER REFERENCES news_grants,
        due INTEGER, interest INTEGER REFERENCES news_interests, topic TEXT NOT NULL, source TEXT NOT NULL,
        question_id INTEGER REFERENCES news_questions, pick TEXT, stage TEXT, next TEXT DEFAULT 'search',
        reserved INTEGER, outcome TEXT, reason TEXT, UNIQUE(grant_id,due)
      );
      CREATE INDEX IF NOT EXISTS pending_news ON news_runs(grant_id) WHERE outcome IS NULL OR outcome='unknown';
      CREATE TABLE IF NOT EXISTS news_questions(
        id INTEGER PRIMARY KEY, interest INTEGER REFERENCES news_interests, grant_id INTEGER REFERENCES news_grants,
        job_id INTEGER NOT NULL REFERENCES news_runs, parent INTEGER REFERENCES news_questions,
        question TEXT NOT NULL, needed TEXT NOT NULL, conclusion TEXT NOT NULL DEFAULT '',
        earliest INTEGER NOT NULL, state TEXT NOT NULL, origin_report INTEGER REFERENCES news_reports
      );
      CREATE INDEX IF NOT EXISTS due_news ON news_questions(grant_id,interest,earliest) WHERE state='waiting';
      CREATE TABLE IF NOT EXISTS news_steps(
        job_id INTEGER NOT NULL REFERENCES news_runs, stage TEXT NOT NULL, started INTEGER NOT NULL,
        ended INTEGER, state TEXT NOT NULL, PRIMARY KEY(job_id,stage)
      );
      CREATE TABLE IF NOT EXISTS news_sources(
        job_id INTEGER NOT NULL REFERENCES news_runs, id TEXT NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL,
        origin TEXT NOT NULL, published TEXT, excerpt TEXT NOT NULL, fingerprint TEXT NOT NULL,
        fetched INTEGER NOT NULL, PRIMARY KEY(job_id,id)
      );
      CREATE TABLE IF NOT EXISTS news_reports(
        id INTEGER PRIMARY KEY, job_id INTEGER NOT NULL UNIQUE REFERENCES news_runs,
        question_id INTEGER REFERENCES news_questions, previous INTEGER REFERENCES news_reports,
        summary TEXT NOT NULL, body TEXT NOT NULL, sources TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS news_follows(
        question_id INTEGER PRIMARY KEY REFERENCES news_questions, job_id INTEGER UNIQUE NOT NULL REFERENCES news_runs
      );
      CREATE TABLE IF NOT EXISTS news_fetches(
        job_id INTEGER REFERENCES news_runs, stage TEXT, source TEXT, state TEXT, detail TEXT,
        started INTEGER, ended INTEGER, PRIMARY KEY(job_id,stage,source)
      );
      CREATE TABLE IF NOT EXISTS news_schedules(
        id INTEGER PRIMARY KEY, grant_id INTEGER NOT NULL REFERENCES news_grants,
        rule TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'active', binding TEXT, due INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS distinct_news_schedule ON news_schedules(grant_id,rule) WHERE state!='removed';
    `);
    // 旧索引没有限定应用，会拦下其他应用同名的输出。
    const index = db.prepare("SELECT sql FROM sqlite_schema WHERE name='one_news_delivery'").get();
    if (!String(index?.sql).includes("app='news'"))
      db.exec(`
        DROP INDEX IF EXISTS one_news_delivery;
        CREATE UNIQUE INDEX one_news_delivery ON outbox(job_id) WHERE app='news' AND kind='news';
      `);

    if (db.prepare("SELECT version FROM news_schema").get()?.version === 1)
      db.exec(`
        ALTER TABLE news_grants ADD COLUMN flex INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE news_runs ADD COLUMN schedule_id INTEGER REFERENCES news_schedules;
        UPDATE news_schema SET version=2;
      `);
    const version = Number(db.prepare("SELECT version FROM news_schema").get()?.version);
    const outdated = version < 4;
    if (version < 3) db.exec("ALTER TABLE news_sources ADD COLUMN heat TEXT");
    if (outdated) db.exec("ALTER TABLE news_sources ADD COLUMN comments TEXT; UPDATE news_schema SET version=4");

    for (const r of db
      .prepare(
        `SELECT job_id,stage FROM news_runs JOIN inbox ON job_id=id
      WHERE status='running' AND app='news' AND kind='news'`,
      )
      .all()) {
      if (r.stage) finish(db, Number(r.job_id), "unknown", "已发出请求，结果未知，核对前不重试。");
      else updateJob(db, "news", Number(r.job_id), "pending", null, newsTime(db));
    }
    registerGoalApp(db, "news", {
      action: "research",
      change: (goal, action) => onNewsGoal(db, goal, action),
      details: (goal) => grantDetails(db, goal),
      grant: grant && { usage: "天数 轮数 兴趣编号 [flex]", run: grant },
      grants: () =>
        db
          .prepare(
            `
        SELECT id AS ref, goal, expires, rounds AS calls,
               json_array(goal,source,json(interests),flex,rounds) AS scope, revoked FROM news_grants
      `,
          )
          .all(),
    });
    // 简报会访问帖子链接到的网站，联网范围变大，旧授权不能自动沿用。
    if (outdated)
      for (const old of db.prepare("SELECT id FROM news_grants WHERE revoked IS NULL").all())
        revoke(db, Number(old.id), "简报现在会访问帖子链接到的网站，请重新授权");
  });
}

export function finish(
  db: DB,
  job: number,
  outcome: "report" | "quiet" | "failed" | "cancelled" | "unknown" | "resolved",
  reason: string,
) {
  const status = ["report", "quiet", "resolved"].includes(outcome) ? "done" : outcome;
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='news_fetches'").get())
    db.prepare("UPDATE news_fetches SET state=?,ended=? WHERE job_id=? AND state='running'").run(
      outcome === "unknown" ? "unknown" : "cancelled",
      newsTime(db),
      job,
    );
  db.prepare("UPDATE news_steps SET state=?, ended=? WHERE job_id=? AND state='running'").run(
    status,
    newsTime(db),
    job,
  );
  db.prepare("UPDATE news_runs SET outcome=?,reason=?,next=NULL WHERE job_id=?").run(outcome, reason, job);
  updateJob(db, "news", job, status, status === "done" ? null : reason, newsTime(db));
  if (outcome !== "report" && outcome !== "resolved") {
    db.prepare("UPDATE news_grants SET skip=? WHERE id=(SELECT grant_id FROM news_runs WHERE job_id=?)").run(
      `#${job} · ${reason}`,
      job,
    );
  }
}

export function nextMorning(now: number) {
  const day = new Date(now);
  day.setHours(9, 0, 0, 0);
  if (day.getTime() <= now) day.setDate(day.getDate() + 1);
  return day.getTime();
}

export function rotate(
  db: DB,
  cursor: number,
  ids: string | null = null,
  when = newsTime(db),
  grant: number | null = null,
) {
  return db
    .prepare(
      `SELECT id,name FROM news_interests WHERE state='active' AND resumed<=?
    AND (? IS NULL OR id IN (SELECT value FROM json_each(?)))
    AND NOT EXISTS (SELECT 1 FROM news_questions q WHERE q.interest=news_interests.id AND q.grant_id=?
      AND q.state='waiting' GROUP BY q.interest HAVING min(q.earliest)>?)
    ORDER BY id<=?,id LIMIT 1`,
    )
    .get(when, ids, ids, grant, newsTime(db), cursor) as { id: number; name: string } | undefined;
}

export function nextManualInterest(db: DB) {
  const cursor = Number(db.prepare("SELECT manual_cursor FROM news_schema").get()!.manual_cursor);
  return rotate(db, cursor);
}

export function enqueueNews(
  db: DB,
  topic: string,
  source: string,
  interest: number | null,
  request: string | null,
  grant: number | null = null,
  due: number | null = null,
  timer: number | null = null,
) {
  const now = newsTime(db);
  const job = enqueue(db, "news", { kind: "news" }, now);
  db.prepare(
    `INSERT INTO news_runs(job_id,topic,source,interest,request_id,grant_id,due,schedule_id)
    VALUES (?,?,?,?,?,?,?,?)`,
  ).run(job, topic, source, interest, request, grant, due, timer);
  return job;
}

export function cancelRuns(
  db: DB,
  by: "schedule_id" | "interest" | "grant_id" | "job_id",
  id: number,
  reason: string,
) {
  const rows = db.prepare(`SELECT job_id FROM news_runs WHERE ${by}=? AND outcome IS NULL`).all(id);
  for (const row of rows) finish(db, Number(row.job_id), "cancelled", reason);
  return rows.length;
}

export function revoke(db: DB, grant: number, reason: string) {
  db.prepare("UPDATE news_grants SET revoked=?,skip=? WHERE id=?").run(newsTime(db), reason, grant);
  db.prepare("UPDATE news_questions SET state='stopped' WHERE grant_id=? AND state='waiting'").run(grant);
  cancelRuns(db, "grant_id", grant, reason);
  syncGoalGrants(db, "news");
}

export function grantDetails(db: DB, goal: number) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='news_grants'").get()) return;
  const g = db
    .prepare(
      `SELECT a.*,g.state FROM news_grants a JOIN goals g ON a.goal=g.id WHERE a.goal=? ORDER BY a.id DESC LIMIT 1`,
    )
    .get(goal);
  if (!g) return "News 未授权。";
  const names = db
    .prepare(
      "SELECT id,name,state FROM news_interests WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id",
    )
    .all(g.interests)
    .map(
      (i) =>
        `${i.id} ${i.name}${i.state === "paused" ? "（暂停）" : i.state === "removed" ? "（已移除）" : ""}`,
    );
  const remaining = Number(g.rounds) - Number(g.used);
  const stopped =
    Number(g.expires) <= newsTime(db)
      ? "已过期"
      : g.revoked !== null
        ? "已撤回"
        : !remaining
          ? "轮数用尽"
          : "";
  const date = (time: unknown) => new Date(Number(time)).toLocaleString("zh-CN");
  return [
    `News 授权 N${g.id} · G${goal} · ${names.join("、")} · 剩余 ${remaining}/${g.rounds} 轮 · 到期 ${date(g.expires)}`,
    [
      stopped ||
        (g.state === "paused"
          ? "父目标已暂停"
          : g.flex && g.due === g.expires
            ? "未设时段 · /aoa:news open → 定时计划"
            : `下次检查 ${date(g.due)}`),
      g.revoked === null && `/aoa:bot goal revoke G${goal} news`,
    ]
      .filter(Boolean)
      .join(" · "),
    `${g.source} · ${g.flex ? "自定义时段" : "每日 09:00"} · 每轮最多拓展 1 次、撰写 1 次、每源检索 4 次，并读取原帖链接的摘要和评论`,
    g.skip && `上次跳过 · ${g.skip}`,
  ]
    .filter(Boolean)
    .join("\n");
}

function onNewsGoal(db: DB, goal: number, action: string) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='news_grants'").get()) return;
  const g = db.prepare("SELECT * FROM news_grants WHERE goal=? AND revoked IS NULL").get(goal);
  if (!g) return;
  if (action === "revoke") revoke(db, Number(g.id), "监护人撤回 News 授权");
  if (action === "cancel") revoke(db, Number(g.id), "目标已取消");
  if (action === "pause") cancelRuns(db, "grant_id", Number(g.id), "目标已暂停");
  if (action === "resume" && g.flex) resumeSchedules(db, Number(g.id));
  else if (action === "resume")
    db.prepare("UPDATE news_grants SET due=? WHERE id=?").run(nextMorning(newsTime(db)), g.id);
}

export function authorized(db: DB, grant: number) {
  const row = db
    .prepare(
      `
    SELECT json_array(goal,source,json(interests),flex,rounds) AS scope FROM news_grants
    WHERE id=? AND revoked IS NULL AND expires>?
  `,
    )
    .get(grant, newsTime(db));
  return !!row && goalGrantActive(db, "news", "research", grant, String(row.scope), newsTime(db));
}
