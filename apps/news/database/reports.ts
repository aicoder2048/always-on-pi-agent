import { appPath, mail } from "../../../runtime/app-api.ts";
import { now as newsTime } from "../clock.ts";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { DatabaseSync as DB } from "node:sqlite";
import { finish, nextMorning } from "./schema.ts";
import { heatLabel, hottest, titleOnly } from "../heat.ts";
import { briefMarkdown } from "../web/markdown.ts";
import { citationsOf } from "./publication.ts";
import type { Brief, Finding, Pick, Research, Terms } from "../types.ts";

export function reportTitle(body: string, question: string | null, topic: string): string {
  const parts = body.split(/\r?\n\r?\n/);
  return parts[1]?.match(/^标题 · (.+)$/)?.[1] || question || topic;
}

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

/** 引用材料全部只有标题的主题放进快讯，只留一句话和链接。每个主题存成一行，状态为 topic，needed 记它引用的材料编号，点「深入调研」时用。 */
export function completeBrief(db: DB, input: Research, brief: Extract<Brief, { kind: "brief" }>) {
  const { job, interest = null, grant = null } = input;
  const bare = new Set(input.sources.filter(titleOnly).map((s) => s.id));
  const isFlash = ({ sources }: { sources: string[] }) => sources.every((id) => bare.has(id));
  const flashes = brief.topics.filter(isFlash);
  const top = hottest(input.sources);
  if (top && !brief.topics.some(({ sources }) => sources.includes(top.id)))
    flashes.push({ title: top.title, what: "本期互动最多的讨论，正文没有展开。", sources: [top.id] });
  const main = brief.topics.filter((topic) => !isFlash(topic));
  const cited = [...new Set([...main, ...flashes].flatMap((topic) => topic.sources))];
  const references = cited.map((id) => reference(input, id));
  const previous = db
    .prepare("SELECT max(p.id) id FROM news_reports p JOIN news_runs r USING(job_id) WHERE r.interest=?")
    .get(interest)!.id;
  const body = [
    `任务 #${job} · ${input.topic}`,
    `标题 · ${brief.title}`,
    previous && "接续上份报告",
    `简报 · ${brief.summary}`,
    ...main.map((topic) =>
      [
        `主题 · ${topic.title}`,
        `发生了什么 · ${topic.what}`,
        topic.views && `大家怎么看 · ${topic.views}`,
        topic.why && `为什么值得看 · ${topic.why}`,
        topic.sources.map((id) => `[${id}]`).join(" "),
      ]
        .filter(Boolean)
        .join("\n"),
    ),
    ...flashes.map(
      (topic) => `快讯 · ${topic.title}\n${topic.what}\n${topic.sources.map((id) => `[${id}]`).join(" ")}`,
    ),
    `讨论范围 · ${brief.coverage}`,
    ...references,
  ]
    .filter(Boolean)
    .join("\n\n");
  const report = Number(
    db
      .prepare("INSERT INTO news_reports(job_id,previous,summary,body,sources) VALUES(?,?,?,?,?)")
      .run(job, previous, brief.summary, body, JSON.stringify(cited)).lastInsertRowid,
  );
  const add = db.prepare(
    `INSERT INTO news_questions(interest,grant_id,job_id,question,needed,earliest,state,origin_report)
    VALUES(?,?,?,?,?,?,'topic',?)`,
  );
  for (const { title, sources } of [...main, ...flashes])
    add.run(interest, grant, job, title, sources.join(), newsTime(db), report);
  mail(db, job, "news", `简报 · ${brief.summary}\n/aoa:news open → 简报`, "news");
  const names = (label: string, topics: typeof main) =>
    topics.length ? [label + " · " + topics.map((topic) => topic.title).join("、")] : [];
  finish(db, job, "report", [...names("本期主题", main), ...names("快讯", flashes)].join("；"));
}

function reference(input: Research, id: string) {
  const s = input.sources.find((s) => s.id === id);
  if (!s) throw new Error("来源不在本轮材料中。");
  const heat = s.heat ? " · " + heatLabel(s.heat) : "";
  const comments = (s.comments ?? []).map((text) => "\n原帖评论 · " + text).join("");
  return `[${id}] ${s.title} · ${s.published || "日期未知"}${heat}\n${s.url} · 原始出处 ${s.origin}\n${s.excerpt}${comments}`;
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
  const references = sources.map((id) => reference(input, id));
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
    previous && `上份报告 · 任务 #${previous.job_id}`,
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
  mail(db, job, "news", `简报 · ${summary}\n/aoa:news open → 简报`, "news");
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
      const indented = () =>
        String(r.body)
          .split(/\r?\n/)
          .map((line) => "    " + line)
          .join("\n");
      const text =
        briefMarkdown(String(r.body), citationsOf(db, Number(r.report))) ??
        `# 简报 · 任务 #${job}\n\n${indented()}\n`;
      writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
      renameSync(tmp, path);
    } finally {
      rmSync(tmp, { force: true });
    }
    return path;
  }
  const pick: Pick | Terms | undefined = r.pick ? JSON.parse(String(r.pick)) : undefined;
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
    pick?.kind === "terms" && `搜索词 · ${pick.terms.join("、")} · ${pick.why}`,
    pick && pick.kind !== "wait" && pick.kind !== "terms" && `模型选题依据 · ${pick.why} · ${pick.leads.join("、")}`,
    r.reason,
    r.outcome === "unknown" && `请核对 /aoa:alwayson inbox ${job} 后输入 /aoa:alwayson inbox resolve ${job} confirm`,
    r.report && `报告\n${r.body}`,
    ...sources.map(
      (s) =>
        `检索 ${s.id}${s.duplicate ? " · 与 #" + s.duplicate + " 所引材料指纹相同" : ""} · ${s.title} · ${s.published || "日期未知"} · ${s.url} · 原始出处 ${s.origin} · 指纹 ${s.fingerprint}\n${s.excerpt}`,
    ),
  ]
    .filter(Boolean)
    .join("\n");
}
