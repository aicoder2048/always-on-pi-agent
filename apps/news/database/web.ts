import type { DatabaseSync as DB } from "node:sqlite";
import type { PrivateSite, WebAction, WebApp } from "../../../runtime/app-api.ts";
import type { createNews } from "../engine.ts";
import { readSettings, saveSettings } from "../settings.ts";
import { followable, validTopic } from "./commands.ts";
import { authorized, cancelRuns, nextManualInterest } from "./schema.ts";
import { refreshDue } from "./schedules.ts";
import { panel } from "./panel.ts";
import { showReport } from "./reports.ts";
import { parseRule } from "../recurrence.ts";
import { now } from "../clock.ts";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readReports } from "./publication.ts";
import { parseReport } from "../web/report-page.ts";
import { audioFor } from "../web/tts.ts";

type Engine = ReturnType<typeof createNews>;
type Grant = {
  id: number;
  goal: number;
  objective: string;
  parent: string;
  interests: string;
  source: string;
  expires: number;
  rounds: number;
  used: number;
  flex: number;
  due: number;
  revoked: number | null;
  skip: string | null;
};

function grantRows(db: DB) {
  return db
    .prepare(
      `SELECT a.*,g.objective,g.state parent FROM news_grants a
    JOIN goals g ON a.goal=g.id ORDER BY a.id DESC`,
    )
    .all() as Grant[];
}

function grantState(db: DB, grant: Grant, adapter: Engine["adapter"]) {
  if (grant.revoked !== null) return "已撤回";
  if (grant.expires <= now(db)) return "已到期";
  if (grant.parent !== "active") return "父目标未启用";
  if (grant.used >= grant.rounds) return "轮数用尽";
  if (!authorized(db, grant.id)) return "授权失效";
  if (adapter.blocked || grant.source !== adapter.source) return "数据源不可用或已变更";
  return "有效";
}

function safeUrl(raw: string): string | null {
  const url = URL.parse(raw);
  if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password) return null;
  return url.href;
}

function hasReportAudio(archive: PrivateSite, id: number): boolean {
  if (!archive.published(`/audio/${id}.mp3`)) return false;
  const base = join(archive.directory, "audio", String(id));
  try {
    const media = lstatSync(base + ".mp3", { throwIfNoEntry: false });
    const srt = lstatSync(base + ".srt", { throwIfNoEntry: false });
    return !!media?.isFile() && media.size >= 1000 && !!srt?.isFile();
  } catch {
    return false;
  }
}

function reportTitle(body: string, question: string | null, topic: string): string {
  const parts = body.split(/\r?\n\r?\n/);
  return parts[1]?.match(/^标题 · (.+)$/)?.[1] || question || topic;
}

function readReportDetail(db: DB, archive: PrivateSite, id: number) {
  const report = readReports(db).find((r) => r.id === id);
  if (!report) return { error: "没有这份简报。" };
  const parsed = parseReport(report);
  const audio = archive.published(`/audio/${id}.mp3`)
    ? audioFor(archive.directory, id, parsed.blocks)
    : undefined;
  let voice: string | null = null;
  if (
    audio &&
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='news_audio'").get()
  ) {
    const row = db.prepare("SELECT voice,ready FROM news_audio WHERE report=?").get(id) as
      | { voice: string; ready: number }
      | undefined;
    if (row?.ready === 0) voice = row.voice;
  }
  return {
    id: report.id,
    job: report.job,
    topic: report.topic,
    question: report.question,
    previous: report.previous,
    source: report.source,
    at: report.at,
    summary: report.summary,
    title: parsed.title,
    headline: parsed.headline,
    sinceLast: parsed.sinceLast,
    readingMinutes: parsed.readingMinutes,
    lang: parsed.lang,
    links: parsed.links,
    sections: parsed.sections,
    findings: parsed.findings,
    blocks: parsed.blocks,
    topics: db
      .prepare(
        "SELECT id,question,state FROM news_questions WHERE origin_report=? AND needed GLOB 'S[0-9]*' AND state IN ('topic','followed') ORDER BY id",
      )
      .all(id),
    citations: report.citations.map((c) => ({
      id: c.id,
      title: c.title,
      url: safeUrl(c.url),
      origin: safeUrl(c.origin),
      published: c.published,
      excerpt: c.excerpt,
    })),
    audio: audio
      ? {
          src: `archive/audio/${id}.mp3`,
          cues: audio.cues.map((c) => [c.start, c.end, c.k]),
          voice,
        }
      : null,
  };
}

function snapshot(db: DB, adapter: Engine["adapter"], archive: PrivateSite) {
  const { active, unread } = panel(db);
  const interests = db
    .prepare("SELECT id,name,state FROM news_interests WHERE state!='removed' ORDER BY id")
    .all();
  const grants = grantRows(db).map((g) => ({
    ...g,
    interests: db
      .prepare(
        "SELECT id,name,state FROM news_interests WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id",
      )
      .all(g.interests),
    state: grantState(db, g, adapter),
  }));
  const schedules = db
    .prepare(
      `SELECT id,grant_id,rule,state,binding,due FROM news_schedules
    WHERE state!='removed' ORDER BY id`,
    )
    .all()
    .map(({ binding, ...s }) => ({ ...s, telegram: binding !== null }));
  const runs = db
    .prepare(
      `SELECT r.job_id,r.topic,r.source,r.interest,r.grant_id,r.stage,r.next,r.outcome,r.reason,
    b.status,b.created,b.updated,p.id report FROM news_runs r JOIN inbox b ON b.id=r.job_id
    LEFT JOIN news_reports p ON p.job_id=r.job_id
    WHERE r.outcome IS NULL OR r.outcome='unknown' OR r.job_id IN (SELECT job_id FROM news_runs ORDER BY job_id DESC LIMIT 50)
    ORDER BY r.job_id DESC`,
    )
    .all()
    .map((r) => ({
      ...r,
      steps: db
        .prepare("SELECT stage,state,started,ended FROM news_steps WHERE job_id=? ORDER BY started,rowid")
        .all(r.job_id),
      fetches: db
        .prepare("SELECT stage,source,state,detail FROM news_fetches WHERE job_id=? ORDER BY rowid")
        .all(r.job_id),
      sources: db
        .prepare("SELECT id,title,url,origin,published FROM news_sources WHERE job_id=? ORDER BY rowid")
        .all(r.job_id),
    }));
  const suggestions = db
    .prepare(
      `SELECT q.id,q.question,q.needed,q.earliest,q.job_id,q.state,q.grant_id
    FROM news_questions q LEFT JOIN news_interests i ON i.id=q.interest
    WHERE q.state IN ('suggested','waiting') AND (q.interest IS NULL OR i.state='active') ORDER BY q.id DESC`,
    )
    .all();
  const reports = (
    db
      .prepare(
        `SELECT p.id,p.job_id,p.summary,p.previous,p.body,q.question,r.topic,r.source,b.updated,
    json_array_length(p.sources) citations FROM news_reports p JOIN news_runs r USING(job_id)
    JOIN inbox b ON b.id=p.job_id LEFT JOIN news_questions q ON q.id=p.question_id ORDER BY p.id DESC`,
      )
      .all() as {
      id: number;
      job_id: number;
      summary: string;
      previous: number | null;
      body: string;
      question: string | null;
      topic: string;
      source: string;
      updated: number;
      citations: number;
    }[]
  ).map(({ body, question, ...row }) => ({
    ...row,
    title: reportTitle(body, question, row.topic),
    hasAudio: hasReportAudio(archive, row.id),
  }));
  return {
    adapter, active, unread, interests, nextInterest: nextManualInterest(db) ?? null,
    grants, schedules, runs, suggestions, reports,
  };
}

function positiveId(id: string) {
  if (!/^[1-9]\d{0,14}$/.test(id)) throw new Error("编号无效，请刷新。");
  return Number(id);
}

function topicArg(value: unknown) {
  if (typeof value !== "string" || !validTopic(value.trim()))
    throw new Error("请填写一行主题，最多 256 字。");
  return value.trim();
}

function normalizeWebNotice(text: string): string {
  if (/\/timer\s+(?:help|list|\[G1\])/i.test(text)) {
    return "定时时段格式或授权状态有误，请在「定时计划」页核对所属 flex 授权和时段表达式。";
  }
  if (/\/interest\s+(?:add|list|pause)/i.test(text)) {
    return "请先在「兴趣」页添加或恢复活跃兴趣后再操作。";
  }
  return text;
}

function act(db: DB, news: Engine, input: WebAction): string {
  const { action, objectId, args, requestId } = input;
  const command = (name: "news" | "interest" | "timer", text: string) =>
    normalizeWebNotice(news.command(name, text, "web:" + requestId));
  const sourceCheck = () => {
    if (news.adapter.blocked) throw new Error(news.adapter.blocked);
    if (args.source !== news.adapter.source) throw new Error("数据源已变更，请刷新后核对委托。");
  };
  const enqueue = (text: string) => {
    sourceCheck();
    const result = command("news", text);
    if (!db.prepare("SELECT 1 FROM news_runs WHERE request_id=?").get("web:" + requestId))
      throw new Error(result);
    return result;
  };
  if (action === "settings-save" && objectId === "local") return saveSettings(args);
  if (action === "report-export") {
    const report = db.prepare("SELECT job_id FROM news_reports WHERE id=?").get(positiveId(objectId));
    if (!report) throw new Error("没有这份简报，请刷新。");
    return "已导出到 " + command("news", "export " + report.job_id);
  }
  if (action === "interest-add" || action === "research-topic") {
    if (objectId !== "new") throw new Error("操作对象无效。");
    const topic = topicArg(args.topic);
    return action === "interest-add" ? command("interest", "add " + topic) : enqueue("topic " + topic);
  }
  if (
    ![
      "interest-pause",
      "interest-resume",
      "interest-remove",
      "research-interest",
      "research-rotate",
      "research-stop",
      "research-follow",
      "schedule-add",
      "schedule-edit",
      "schedule-pause",
      "schedule-resume",
      "schedule-remove",
    ].includes(action)
  )
    throw new Error("News 不支持此操作。新授权请回到 TUI。");
  const id = positiveId(objectId);
  if (action === "research-rotate") {
    const next = nextManualInterest(db);
    if (!next || next.id !== id || next.name !== args.topic) throw new Error("轮换兴趣已变更，请刷新。");
    return enqueue("");
  }
  if (action.startsWith("interest-") || action === "research-interest") {
    const i = db.prepare("SELECT name,state FROM news_interests WHERE id=? AND state!='removed'").get(id);
    if (!i) throw new Error("兴趣已移除，请刷新。");
    if (action === "research-interest") {
      if (i.state !== "active" || args.topic !== i.name) throw new Error("兴趣已变更或暂停，请刷新。");
      return enqueue(String(id));
    }
    const verb = action.slice("interest-".length);
    if ((verb === "pause" && i.state === "paused") || (verb === "resume" && i.state === "active"))
      throw new Error("兴趣已处于该状态，请刷新。");
    return command("interest", `${verb} ${id}`);
  }
  if (action === "research-stop") {
    if (!db.prepare("SELECT 1 FROM news_runs WHERE job_id=? AND outcome IS NULL").get(id))
      throw new Error("任务已结束或需要回到 TUI 核对。");
    return command("news", `stop ${id}`);
  }
  if (action === "research-follow") {
    const q = db
      .prepare(
        `SELECT q.question FROM news_questions q LEFT JOIN news_interests i ON i.id=q.interest
      WHERE q.id=? AND ${followable}`,
      )
      .get(id);
    if (!q || args.topic !== q.question) throw new Error("建议已变更，请刷新。");
    topicArg(q.question);
    return enqueue(`follow ${id}`);
  }
  const schedule =
    action === "schedule-add"
      ? undefined
      : db.prepare("SELECT * FROM news_schedules WHERE id=? AND state!='removed'").get(id);
  if (action !== "schedule-add" && !schedule) throw new Error("时段已移除，请刷新。");
  const grantId = schedule ? Number(schedule.grant_id) : id;
  const grant = grantRows(db).find((g) => g.id === grantId);
  if (!grant) throw new Error("没有这项授权，请回到 TUI 核对。");
  if (action === "schedule-add" || action === "schedule-edit" || action === "schedule-resume") {
    const state = grantState(db, grant, news.adapter);
    if (state !== "有效" || !grant.flex)
      throw new Error(`${state === "有效" ? "此授权只准许每日 09:00" : state}，请回到 TUI 核对授权。`);
  }
  if (action === "schedule-add" || action === "schedule-edit") {
    const rule = typeof args.rule === "string" && args.rule.length <= 256 ? parseRule(args.rule) : undefined;
    if (!rule) throw new Error("时段格式无效，例如 daily 09:00,17:00 或 every 2h。");
    if (schedule && args.previousRule !== schedule.rule) throw new Error("时段已变更，请刷新。");
    if (
      db
        .prepare("SELECT 1 FROM news_schedules WHERE grant_id=? AND rule=? AND state!='removed' AND id!=?")
        .get(grantId, rule.key, schedule ? id : 0)
    )
      throw new Error("该授权已有相同时段。");
    if (!schedule) return command("timer", `news G${grant.goal} ${rule.key}`);
    if (schedule.rule === rule.key) return `时段 ${id} · ${rule.label}`;
    db.prepare("UPDATE news_schedules SET rule=?,due=? WHERE id=?").run(rule.key, rule.next(now(db)), id);
    cancelRuns(db, "schedule_id", id, "时段已调整");
    refreshDue(db, grantId);
    news.interrupt();
    return `时段 ${id} · 已调整为 ${rule.label}`;
  }
  const verb = action.slice("schedule-".length);
  const state = verb === "pause" ? "paused" : verb === "resume" ? "active" : "removed";
  if (schedule?.state === state) throw new Error("时段已处于该状态，请刷新。");
  return command("timer", `news ${verb} ${id}`);
}

export function newsWeb(
  db: DB,
  news: Engine,
  archive: PrivateSite,
  status?: () => string,
): WebApp & { read(kind: string, objectId: string): unknown } {
  return {
    get page() {
      return readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
    },
    archive,
    snapshot: () => ({ ...snapshot(db, news.adapter, archive), settings: readSettings(), delivery: status?.() }),
    act: (input) => act(db, news, input),
    read: (kind, objectId) =>
      kind === "research"
        ? showReport(db, positiveId(objectId), false)
        : kind === "report"
          ? readReportDetail(db, archive, positiveId(objectId))
          : undefined,
  };
}
