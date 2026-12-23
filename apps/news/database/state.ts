import type { Batch } from "../research.ts";
import { now as newsTime } from "../clock.ts";
import type { DatabaseSync as DB } from "node:sqlite";
import { advanceSchedules } from "./schedules.ts";
import { claim, transaction } from "../../../runtime/app-api.ts";
import { authorized, enqueueNews, finish, nextMorning, revoke, rotate } from "./schema.ts";
import { completeBrief, completeFinding, savePick } from "./reports.ts";
import { sourceRow } from "../heat.ts";
import type { Brief, Finding, Pick, Question, Research, Source, Stage, Terms } from "../types.ts";
export { installNews } from "./schema.ts";
export { newsCommand } from "./commands.ts";

export function schedule(db: DB, source?: string) {
  const now = newsTime(db);
  const due = db
    .prepare(
      `SELECT a.*,g.state FROM news_grants a JOIN goals g ON g.id=a.goal
    WHERE a.revoked IS NULL AND (a.expires<=? OR (a.due<=? AND g.state='active' AND a.used<a.rounds))`,
    )
    .all(now, now);
  if (!due.length) return;
  transaction(db, () => {
    const next = nextMorning(now);
    const previous = new Date(next);
    previous.setDate(previous.getDate() - 1);
    const morning = previous.getTime();
    for (const g of due) {
      const grant = Number(g.id);
      if (Number(g.expires) <= now) {
        revoke(db, grant, "授权已到期");
        continue;
      }
      if (!authorized(db, grant)) continue;
      const advanced = db
        .prepare(
          `UPDATE news_grants SET due=? WHERE id=? AND revoked IS NULL AND due<=?
        AND used<rounds AND goal IN (SELECT id FROM goals WHERE state='active')`,
        )
        .run(next, grant, now);
      if (!advanced.changes) continue;
      const timer = g.flex ? advanceSchedules(db, grant, now) : undefined;
      if (g.flex && !timer) continue;
      const last = timer?.last ?? morning;
      const pending = db
        .prepare(
          "SELECT job_id,outcome FROM news_runs WHERE grant_id=? AND (outcome IS NULL OR outcome='unknown')",
        )
        .get(grant);
      const interest = rotate(db, Number(g.cursor), String(g.interests), last, grant);
      const skip = pending
        ? `任务 #${pending.job_id} ${pending.outcome === "unknown" ? "待核对" : "尚未结束"}`
        : source !== undefined && g.source !== source
          ? "数据源已变更，请撤回旧授权后重新授权。"
          : !interest
            ? "没有可用兴趣或尚未到重访时间。"
            : "";
      if (skip || !interest) db.prepare("UPDATE news_grants SET skip=? WHERE id=?").run(skip, grant);
      else enqueueNews(db, interest.name, String(g.source), interest.id, null, grant, last, timer?.id);
    }
  });
}

/** 拓展和写稿时避开写过的内容。其他兴趣只用来判断含义。 */
function history(db: DB, interest: number) {
  return {
    topics: db
      .prepare("SELECT question FROM news_questions WHERE interest=? ORDER BY id DESC LIMIT 30")
      .all(interest)
      .map((row) => String(row.question)),
    terms: db
      .prepare(
        `SELECT pick FROM news_runs WHERE interest=? AND json_extract(pick,'$.kind')='terms'
        ORDER BY job_id DESC LIMIT 4`,
      )
      .all(interest)
      .flatMap((row) => (JSON.parse(String(row.pick)) as Terms).terms),
    interests: db
      .prepare("SELECT name FROM news_interests WHERE state='active' AND id!=? ORDER BY id LIMIT 20")
      .all(interest)
      .map((row) => String(row.name)),
  };
}

function owner(db: DB, job: number, attempt: number) {
  const row = db
    .prepare(
      `SELECT r.*,g.objective FROM news_runs r JOIN inbox b ON b.id=r.job_id
    LEFT JOIN news_interests i ON i.id=r.interest
    LEFT JOIN news_grants a ON a.id=r.grant_id LEFT JOIN goals g ON g.id=a.goal
    WHERE b.id=? AND b.app='news' AND b.kind='news' AND b.attempts=? AND b.status='running' AND r.outcome IS NULL
    AND (r.schedule_id IS NULL OR EXISTS (SELECT 1 FROM news_schedules s
      WHERE s.id=r.schedule_id AND s.grant_id=r.grant_id AND s.state='active'))
    AND (r.interest IS NULL OR i.state='active')
    AND (r.grant_id IS NULL OR (a.revoked IS NULL AND a.expires>? AND g.state='active'
      AND a.source=r.source AND a.goal=g.id AND r.interest IN (SELECT value FROM json_each(a.interests))
      AND (r.reserved IS NOT NULL OR a.used<a.rounds)))`,
    )
    .get(job, attempt, newsTime(db));
  if (row?.grant_id && !authorized(db, Number(row.grant_id))) return;
  return row;
}

export function active(db: DB, input: Research) {
  return !!owner(db, input.job, input.attempt);
}

export function claimNews(db: DB, source?: string, briefing = false): Research | undefined {
  return transaction(db, () => {
    const b = claim(db, "news", "news");
    if (!b) return;
    const r = owner(db, b.id, b.attempts);
    const now = newsTime(db);
    if (!r || (source !== undefined && r.source !== source)) {
      finish(db, b.id, "cancelled", r ? "数据源已变更，请重新委托。" : "授权失效或已暂停。");
      return;
    }
    const interest = r.interest === null ? undefined : Number(r.interest);
    const grant = r.grant_id === null ? undefined : Number(r.grant_id);
    if (r.reserved === null) {
      if (grant) {
        db.prepare("UPDATE news_grants SET used=used+1,cursor=? WHERE id=?").run(r.interest, grant);
        const q = !briefing && db
          .prepare(
            `SELECT id FROM news_questions WHERE grant_id=? AND interest=?
          AND state='waiting' AND earliest<=? ORDER BY earliest,id LIMIT 1`,
          )
          .get(grant, r.interest, now);
        r.question_id = q ? q.id : null;
      }
      if (briefing && interest && r.next === "search") {
        r.next = "expand";
        db.prepare("UPDATE news_runs SET next='expand' WHERE job_id=?").run(b.id);
      }
      db.prepare("UPDATE news_runs SET reserved=?,question_id=? WHERE job_id=?").run(
        now,
        r.question_id,
        b.id,
      );
    }
    const chosen: Pick | Terms | undefined = r.pick ? JSON.parse(String(r.pick)) : undefined;
    const terms = chosen?.kind === "terms" ? chosen.terms : undefined;
    const pick = chosen?.kind === "terms" ? undefined : chosen;
    const brief = !!interest && (!!terms || r.next === "expand");
    const question =
      pick?.kind === "new"
        ? undefined
        : (db
            .prepare(
              `SELECT id,question,needed,conclusion,earliest FROM news_questions
      WHERE id=? AND grant_id=? AND interest=? AND state='waiting'`,
            )
            .get(r.question_id, r.grant_id, r.interest) as Question | undefined);
    const previous = interest
      ? (db
          .prepare(
            `SELECT s.id,s.title,s.url,s.origin,s.published,s.excerpt,s.fingerprint,s.fetched,s.heat,s.comments FROM news_sources s JOIN news_reports p USING(job_id) JOIN news_runs n USING(job_id)
      WHERE n.interest=? AND (? OR n.grant_id IS ?) AND s.id IN (SELECT value FROM json_each(p.sources))
      ORDER BY p.id DESC LIMIT 80`,
          )
          .all(interest, Number(brief), r.grant_id)
          .map(sourceRow))
      : [];
    const sources = db
      .prepare(
        "SELECT id,title,url,origin,published,excerpt,fingerprint,fetched,heat,comments FROM news_sources WHERE job_id=? ORDER BY rowid",
      )
      .all(b.id)
      .map(sourceRow);
    return {
      job: b.id,
      attempt: b.attempts,
      topic: String(r.topic),
      direct: !interest,
      goal: grant ? String(r.objective) : undefined,
      interest,
      grant,
      question,
      previous,
      sources,
      now,
      next: r.next as Stage,
      pick,
      terms,
      history: brief ? history(db, interest) : undefined,
    };
  });
}

export function beginStage(db: DB, input: Research, stage: Stage) {
  return transaction(db, () => {
    const r = owner(db, input.job, input.attempt);
    if (!r || r.stage || r.next !== stage || r.reserved === null) return false;
    db.prepare("INSERT INTO news_steps(job_id,stage,started,state) VALUES (?,?,?,'running')").run(
      input.job,
      stage,
      newsTime(db),
    );
    db.prepare("UPDATE news_runs SET stage=? WHERE job_id=?").run(stage, input.job);
    return true;
  });
}

export function saveStage(db: DB, input: Research, stage: Stage, result: Source[] | Pick | Finding | Terms | Brief) {
  const next = transaction(db, () => {
    const r = owner(db, input.job, input.attempt);
    if (!r || r.next !== stage) return;
    const quiet = !Array.isArray(result) && (result.kind === "quiet" || result.kind === "wait");
    if (r.stage !== stage && !(quiet && !r.stage)) return;
    db.prepare("UPDATE news_steps SET ended=?,state='done' WHERE job_id=? AND stage=?").run(
      newsTime(db),
      input.job,
      stage,
    );
    let next: Stage | undefined;
    if (Array.isArray(result)) {
      if (stage !== "search" && stage !== "check") throw new Error("检索阶段错误。");
      const insert = db.prepare(
        "INSERT INTO news_sources(job_id,id,title,url,origin,published,excerpt,fingerprint,fetched,heat,comments) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      );
      for (const s of result)
        insert.run(
          input.job,
          s.id,
          s.title,
          s.url,
          s.origin,
          s.published,
          s.excerpt,
          s.fingerprint,
          s.fetched,
          s.heat ? JSON.stringify(s.heat) : null,
          s.comments?.length ? JSON.stringify(s.comments) : null,
        );
      next = stage === "search" && !input.direct && !input.terms ? "pick" : "write";
    } else if (result.kind === "terms") {
      if (stage !== "expand") throw new Error("拓展阶段错误。");
      db.prepare("UPDATE news_runs SET pick=? WHERE job_id=?").run(JSON.stringify(result), input.job);
      next = "search";
    } else if (result.kind === "brief") {
      if (stage !== "write") throw new Error("撰写阶段错误。");
      completeBrief(db, input, result);
    } else if (result.kind === "new" || result.kind === "revisit") {
      if (stage !== "pick") throw new Error("选题阶段错误。");
      savePick(db, input, result);
      next = "check";
    } else {
      if (result.kind === "report" && stage !== "write") throw new Error("撰写阶段错误。");
      if (result.kind === "wait")
        db.prepare("UPDATE news_runs SET pick=? WHERE job_id=?").run(JSON.stringify(result), input.job);
      completeFinding(db, input, result.kind === "wait" ? { kind: "quiet", reason: result.reason } : result);
    }
    db.prepare("UPDATE news_runs SET stage=NULL,next=? WHERE job_id=?").run(next ?? null, input.job);
    return next;
  });
  input.next = next;
  if (next && Array.isArray(result)) input.sources.push(...result);
  if (next && !Array.isArray(result) && (result.kind === "new" || result.kind === "revisit"))
    input.pick = result;
  if (next && !Array.isArray(result) && result.kind === "terms") input.terms = result.terms;
}

export function failNews(db: DB, input: Research, reason: string) {
  transaction(db, () => {
    const r = owner(db, input.job, input.attempt);
    if (r) finish(db, input.job, "failed", `${r.stage ?? r.next} · ${reason}`);
  });
}

export function canNotify(db: DB, job: number, source: string) {
  const row = db
    .prepare(
      `
    SELECT r.grant_id FROM news_runs r JOIN inbox b ON b.id=r.job_id
    WHERE b.app='news' AND r.job_id=? AND r.source=? AND coalesce(r.outcome,'') NOT IN ('cancelled','unknown','resolved')
      AND (r.interest IS NULL OR EXISTS (SELECT 1 FROM news_interests WHERE id=r.interest AND state='active'))
      AND (r.schedule_id IS NULL OR EXISTS (
        SELECT 1 FROM news_schedules WHERE id=r.schedule_id AND grant_id=r.grant_id AND state='active'
      ))
  `,
    )
    .get(job, source);
  return !!row && (row.grant_id === null || authorized(db, Number(row.grant_id)));
}

export function beginFetch(db: DB, input: Research, stage: Stage, sources: string[]) {
  transaction(db, () => {
    const run = db.prepare("SELECT source,stage FROM news_runs WHERE job_id=?").get(input.job);
    if (!active(db, input) || run?.source !== sources.join(",") || run.stage !== stage)
      throw new Error("News 检索授权或数据源已变更。");
    const start = db.prepare(
      "INSERT INTO news_fetches(job_id,stage,source,started,state) VALUES(?,?,?,?,'running')",
    );
    for (const source of sources) start.run(input.job, stage, source, newsTime(db));
  });
}

export function endFetch(db: DB, input: Research, stage: Stage, batches: Batch[]) {
  transaction(db, () => {
    const finish = db.prepare(
      `UPDATE news_fetches SET state=?,detail=?,ended=? WHERE job_id=? AND stage=? AND source=? AND state='running'`,
    );
    for (const batch of batches)
      finish.run(
        batch.error ? "failed" : "done",
        batch.error ?? [batch.ids.join(",") || "无新增材料", batch.note].filter(Boolean).join(" · "),
        newsTime(db),
        input.job,
        stage,
        batch.name,
      );
  });
}
