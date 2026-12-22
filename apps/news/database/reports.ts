import { appPath } from "../../../runtime/capabilities.ts";
import { now as newsTime } from "../clock.ts";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { DatabaseSync as DB } from "node:sqlite";
import { mail } from "../../../runtime/db.ts";
import { finish, nextMorning } from "./schema.ts";
import type { Finding, Pick, Research } from "../types.ts";

export function normalized(text: string) {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}]+/gu, "");
}

function addQuestion(
  db: DB,
  input: Research,
  question: string,
  needed: string,
  earliest: number,
  parent: number | null = null,
  origin: number | null = null,
  conclusion = "",
) {
  const existing =
    input.grant &&
    db
      .prepare(
        `SELECT id,question,needed,earliest FROM news_questions
    WHERE grant_id=? AND interest=? AND state='waiting'`,
      )
      .all(input.grant, input.interest!)
      .find(
        (q) =>
          normalized(String(q.question)) === normalized(question) ||
          normalized(String(q.needed)) === normalized(needed),
      );
  if (existing) {
    if (!parent) throw new Error("已有相同问题或等待条件，应按原编号重访。");
    if (Number(existing.earliest) > newsTime(db)) throw new Error("问题未到重访时间。");
    return Number(existing.id);
  }
  return Number(
    db
      .prepare(
        `INSERT INTO news_questions(interest,grant_id,job_id,parent,question,needed,earliest,state,origin_report,conclusion)
    VALUES(?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        input.interest ?? null,
        input.grant ?? null,
        input.job,
        parent,
        question,
        needed,
        earliest,
        input.grant ? "waiting" : "suggested",
        origin,
        conclusion,
      ).lastInsertRowid,
  );
}

export function savePick(db: DB, input: Research, pick: Exclude<Pick, { kind: "wait" }>) {
  if (
    pick.kind === "revisit" &&
    (!input.grant || input.question?.id !== pick.questionId || input.question.earliest > newsTime(db))
  )
    throw new Error("不是本轮待核对问题。");
  const id =
    pick.kind === "new"
      ? addQuestion(db, input, pick.question, pick.needed, nextMorning(newsTime(db)))
      : pick.questionId;
  if (!input.grant) db.prepare("UPDATE news_questions SET state='selected' WHERE id=?").run(id);
  db.prepare("UPDATE news_runs SET pick=?,question_id=? WHERE job_id=?").run(
    JSON.stringify(pick),
    id,
    input.job,
  );
}

export function completeFinding(db: DB, input: Research, finding: Finding) {
  const job = input.job;
  const q = db
    .prepare(`SELECT q.* FROM news_runs r JOIN news_questions q ON q.id=r.question_id WHERE r.job_id=?`)
    .get(job);
  const next = nextMorning(newsTime(db));
  if (finding.kind === "quiet") {
    if (q) db.prepare("UPDATE news_questions SET earliest=max(earliest,?) WHERE id=?").run(next, q.id);
    finish(db, job, "quiet", finding.reason);
    return;
  }
  const { article, followUp, summary, changes, sources } = finding;
  if (!sources.length) throw new Error("报告缺少来源。");
  const references = sources.map((id) => {
    const s = input.sources.find((s) => s.id === id);
    if (!s) throw new Error("来源不在本轮材料中。");
    return `[${id}] ${s.title} · ${s.published || "日期未知"}\n${s.url} · 原始出处 ${s.origin}\n${s.excerpt}`;
  });
  const previous = !q
    ? db
        .prepare(
          `SELECT p.id,p.job_id FROM news_follows f
    JOIN news_questions old ON f.question_id=old.id JOIN news_reports p ON old.job_id=p.job_id
    WHERE f.job_id=?`,
        )
        .get(job)
    : db
        .prepare(`SELECT id,job_id FROM news_reports WHERE question_id=? OR id=? ORDER BY id DESC LIMIT 1`)
        .get(q.id, q.origin_report);
  const earliest = followUp ? Math.max(next, Date.parse(followUp.earliest) || next) : next;
  const body = [
    `任务 #${job} · ${q ? `Q${q.id} · ${q.question}` : input.topic}`,
    article && `标题 · ${article.title}`,
    previous && `上份报告 R${previous.id} · 任务 #${previous.job_id}`,
    q?.conclusion && `此前判断 · ${q.conclusion}`,
    q && `需要核实 · ${q.needed}`,
    `简报 · ${summary}`,
    `新证据与变化 · ${changes}`,
    ...(article?.points ?? []).map(
      (point) => `${point.section} · ${point.lead}\n${point.text}\n${point.sources.map((id) => `[${id}]`).join(" ")}`,
    ),
    article && `讨论范围 · ${article.coverage}`,
    ...references,
    followUp &&
      `后续建议 · ${followUp.question} · 等待 ${followUp.needed} · 最早 ${new Date(earliest).toLocaleString("zh-CN")}`,
    followUp && !input.grant && "一次委托，不自动跟踪。",
  ]
    .filter(Boolean)
    .join("\n\n");
  const report = Number(
    db
      .prepare(
        `INSERT INTO news_reports(job_id,question_id,previous,summary,body,sources)
    VALUES(?,?,?,?,?,?)`,
      )
      .run(job, q?.id ?? null, previous?.id ?? null, summary, body, JSON.stringify(sources)).lastInsertRowid,
  );
  const same =
    q &&
    followUp &&
    (normalized(String(q.question)) === normalized(followUp.question) ||
      normalized(String(q.needed)) === normalized(followUp.needed));
  if (q)
    db.prepare(`UPDATE news_questions SET state=?,conclusion=?,needed=?,earliest=? WHERE id=?`).run(
      same ? (input.grant ? "waiting" : "suggested") : "resolved",
      summary,
      same ? followUp.needed : q.needed,
      earliest,
      q.id,
    );
  if (followUp && !same)
    addQuestion(
      db,
      input,
      followUp.question,
      followUp.needed,
      earliest,
      q ? Number(q.id) : null,
      report,
      summary,
    );
  mail(db, job, "news", `简报 R${report} · ${summary}\n/aoa:news open → 简报`, "news");
  finish(db, job, "report", changes);
}

export function showReport(db: DB, job: number, exportFile: boolean) {
  const r = db
    .prepare(
      `SELECT b.status,r.*,p.id report,p.body FROM news_runs r JOIN inbox b ON b.id=r.job_id AND b.app='news'
    LEFT JOIN news_reports p ON p.job_id=r.job_id WHERE r.job_id=?`,
    )
    .get(job);
  if (!r) return "没有这项 News 任务。";
  if (exportFile) {
    if (!r.report) return "本次没有报告可导出。";
    const path = appPath("news", `reports/${r.report}.md`);
    const tmp = path + "." + randomUUID() + ".tmp";
    try {
      mkdirSync(appPath("news", "reports"), { recursive: true, mode: 0o700 });
      const body = String(r.body)
        .split(/\r?\n/)
        .map((line) => "    " + line)
        .join("\n");
      writeFileSync(tmp, `# 简报 R${r.report}\n\n${body}\n`, { flag: "wx", mode: 0o600 });
      renameSync(tmp, path);
    } finally {
      rmSync(tmp, { force: true });
    }
    return path;
  }
  const pick: Pick | undefined = r.pick ? JSON.parse(String(r.pick)) : undefined;
  const sources = db
    .prepare(
      `SELECT s.id,s.title,s.url,s.origin,s.published,s.fingerprint,s.excerpt,
    (SELECT p.job_id FROM news_reports p JOIN news_sources t ON p.job_id=t.job_id JOIN news_runs n ON n.job_id=t.job_id
      WHERE n.interest IS ? AND n.grant_id IS ? AND t.job_id<? AND t.id IN (SELECT value FROM json_each(p.sources))
        AND s.fingerprint=t.fingerprint ORDER BY p.job_id DESC LIMIT 1) duplicate
    FROM news_sources s WHERE s.job_id=?`,
    )
    .all(r.interest, r.grant_id, job, job);
  return [
    `任务 #${job} · ${r.grant_id ? "授权 N" + r.grant_id : "一次委托"} · ${r.topic} · ${r.outcome || r.stage || r.status}`,
    r.question_id && `问题 Q${r.question_id}`,
    `来源 · ${r.source}`,
    pick && pick.kind !== "wait" && `模型选题依据 · ${pick.why} · ${pick.leads.join("、")}`,
    r.reason,
    r.outcome === "unknown" && `请核对 /aoa:inbox ${job} 后输入 /aoa:inbox resolve ${job} confirm`,
    r.report && `报告 R${r.report}\n${r.body}`,
    ...sources.map(
      (s) =>
        `检索 ${s.id}${s.duplicate ? " · 与 #" + s.duplicate + " 所引材料指纹相同" : ""} · ${s.title} · ${s.published || "日期未知"} · ${s.url} · 原始出处 ${s.origin} · 指纹 ${s.fingerprint}\n${s.excerpt}`,
    ),
  ]
    .filter(Boolean)
    .join("\n");
}
