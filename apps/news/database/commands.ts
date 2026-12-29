import { syncGoalGrants, transaction } from "../../../runtime/app-api.ts";
import { now as newsTime } from "../clock.ts";
import type { DatabaseSync as DB } from "node:sqlite";
import { newsTimer, resumeSchedules } from "./schedules.ts";
import { normalized, showReport } from "./reports.ts";
import { cancelRuns, enqueueNews, finish, grantDetails, nextManualInterest, nextMorning, revoke } from "./schema.ts";

const interestsUsage = "用法 news add 兴趣（最多 256 字） · news remove 兴趣。暂停和恢复请到 News 网页。";
const interestKey = (name: string) => name.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
const usage =
  "用法 /aoa:news open 委托调研、查看记录与简报。授权用 /aoa:bot goal grant G1 news 7 3 1 flex，撤回用 /aoa:bot goal revoke G1 news。";
export const validTopic = (text: string) =>
  text.length <= 256 && !!normalized(text) && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text);
/** 主题来自已发布的简报，兴趣暂停后仍可深入。 */
export const followable =
  "(q.state='topic' OR (q.state='suggested' AND (q.interest IS NULL OR i.state='active')))";
const idPattern = /^0*[1-9]\d{0,14}$/;
const limits = "每轮最多拓展 1 次、撰写 1 次、每源检索 4 次，并读取原帖链接的摘要和评论";

function interests(db: DB, args: string) {
  const list = /^(?:list(?:\s+([1-9]\d{0,5}))?)?$/.exec(args);
  if (list) {
    const page = Number(list[1] ?? 1);
    const rows = db
      .prepare("SELECT * FROM news_interests WHERE state!='removed' ORDER BY id LIMIT 16 OFFSET ?")
      .all((page - 1) * 15);
    if (!rows.length) return page === 1 ? "暂无兴趣。用 news add 机器人 添加。" : "本页没有兴趣。";
    return (
      rows
        .slice(0, 15)
        .map((i) => `${i.id} · ${i.name} · ${i.state === "paused" ? "已暂停" : "活跃"}`)
        .join("\n") + (rows.length > 15 ? `\nnews interests list ${page + 1}` : "")
    );
  }
  const add = /^add\s+(.+)$/u.exec(args);
  if (add && validTopic(add[1])) {
    const key = interestKey(add[1]);
    db.prepare("INSERT OR IGNORE INTO news_interests(name,normalized) VALUES(?,?)").run(add[1], key);
    const row = db.prepare("SELECT * FROM news_interests WHERE normalized=?").get(key)!;
    return `兴趣 ${row.id} · ${row.name} · ${row.state === "paused" ? "已暂停" : "已保存"}`;
  }
  const match = /^(pause|resume|remove)\s+0*([1-9]\d{0,14})$/.exec(args);
  if (!match) return interestsUsage;
  const id = Number(match[2]);
  if (match[1] === "remove") {
    const changed = db
      .prepare(
        "UPDATE news_interests SET state='removed',normalized=char(0)||id WHERE id=? AND state!='removed'",
      )
      .run(id);
    if (!changed.changes) return "没有这个兴趣。";
    cancelRuns(db, "interest", id, "兴趣已移除");
    db.prepare(
      "UPDATE news_questions SET state='stopped' WHERE interest=? AND state IN ('waiting','suggested')",
    ).run(id);
    return `兴趣 ${id} · 已移除`;
  }
  const pause = match[1] === "pause";
  const state = pause ? "paused" : "active";
  const result = db
    .prepare("UPDATE news_interests SET state=?,resumed=? WHERE id=? AND state!=? AND state!='removed'")
    .run(state, pause ? 0 : newsTime(db), id, state);
  if (!result.changes) return "没有这个兴趣或已经处于该状态。";
  if (pause) cancelRuns(db, "interest", id, "兴趣已暂停");
  return `兴趣 ${id} · ${pause ? "已暂停" : "已恢复，等待下一次机会"}`;
}

function grant(db: DB, args: string, source: string, blocked?: string) {
  const match =
    /^grant\s+G([1-9]\d{0,14})\s+([1-9]\d{0,3})\s+([1-9]\d{0,3})\s+([1-9]\d{0,14}(?:,[1-9]\d{0,14})*)(?:\s+(flex))?$/i.exec(
      args,
    );
  if (!match) return "用法 /aoa:bot goal grant G1 news 天数 轮数 兴趣编号列表 [flex]";
  const [goal, days, rounds] = match.slice(1, 4).map(Number);
  const ids = JSON.stringify(match[4].split(",").map(Number));
  if (!db.prepare("SELECT 1 FROM goals WHERE id=? AND parent IS NULL AND state='active'").get(goal))
    return "请先启用长期目标。";
  const count = db
    .prepare(
      "SELECT count(*) n FROM news_interests WHERE id IN (SELECT value FROM json_each(?)) AND state='active'",
    )
    .get(ids);
  if (count?.n !== match[4].split(",").length) return "请列出不重复的活跃兴趣编号。";
  if (blocked) return blocked;
  const now = newsTime(db);
  const old = db.prepare("SELECT * FROM news_grants WHERE goal=? AND revoked IS NULL").get(goal);
  if (old) {
    if (Number(old.expires) > now) return `已有 News 授权，请先 /aoa:bot goal revoke G${goal} news`;
    revoke(db, Number(old.id), "授权已到期");
  }
  db.prepare(
    `INSERT INTO news_grants(goal,interests,source,expires,rounds,due,flex) VALUES (?,?,?,?,?,?,?)`,
  ).run(
    goal,
    ids,
    source,
    now + days * 86_400_000,
    rounds,
    match[5] ? now + days * 86_400_000 : nextMorning(now),
    Number(!!match[5]),
  );
  syncGoalGrants(db, "news");
  return grantDetails(db, goal)!;
}

function status(db: DB) {
  const lines: string[] = [];
  for (const g of db.prepare("SELECT DISTINCT goal FROM news_grants ORDER BY goal").all())
    lines.push(grantDetails(db, Number(g.goal))!);
  const last = db
    .prepare(
      `SELECT job_id, json_extract(pick,'$.why') why FROM news_runs
    WHERE json_extract(pick,'$.why') IS NOT NULL ORDER BY job_id DESC LIMIT 1`,
    )
    .get();
  if (last) lines.push(`上次选题 #${last.job_id} · ${last.why}`);
  const skipped = db
    .prepare("SELECT job_id,reason FROM news_runs WHERE outcome='quiet' ORDER BY job_id DESC LIMIT 1")
    .get();
  if (skipped) lines.push(`上次静默 #${skipped.job_id} · ${skipped.reason}`);
  for (const q of db
    .prepare(
      `SELECT q.*,i.name FROM news_questions q LEFT JOIN news_interests i ON i.id=q.interest
    WHERE q.state IN ('waiting','suggested') ORDER BY q.id DESC`,
    )
    .all()) {
    lines.push(`Q${q.id} · ${q.grant_id ? "授权 N" + q.grant_id : "仅建议"} · ${q.name || "指定主题"} · ${q.question}
等待 ${q.needed} · 最早 ${new Date(Number(q.earliest)).toLocaleString("zh-CN")} · 任务 #${q.job_id}`);
  }
  for (const u of db.prepare("SELECT job_id FROM news_runs WHERE outcome='unknown'").all())
    lines.push(`#${u.job_id} 结果未知，请核对 /aoa:alwayson inbox ${u.job_id} 后 /aoa:alwayson inbox resolve ${u.job_id} confirm`);
  for (const r of db.prepare("SELECT * FROM news_runs ORDER BY job_id DESC LIMIT 10").all())
    lines.push(
      `#${r.job_id} · ${r.topic} · ${r.outcome || r.stage || "等待执行"}${r.reason ? " · " + r.reason : ""}`,
    );
  return lines.join("\n") || "没有 News 授权或委托。";
}

function manual(db: DB, args: string, request: string, source: string, blocked?: string) {
  const prior = db.prepare("SELECT * FROM news_runs WHERE request_id=?").get(request);
  const receipt = (job: unknown, topic: unknown, interest: unknown, adapter: unknown) =>
    `News 任务 #${job} · ${topic} · 一次委托 · ${adapter} · ${interest ? limits : "最多撰写 1 次、每源检索 1 次，中文主题另译成英文 1 次"}`;
  if (prior) return receipt(prior.job_id, prior.topic, prior.interest, prior.source);
  if (blocked) return blocked;
  let interest: number | null = null;
  let topic = args.replace(/^topic\s+/i, "");
  if (!args) {
    const next = nextManualInterest(db);
    if (!next) return "没有活跃兴趣。用 news add 机器人 添加。";
    interest = next.id;
    topic = next.name;
    db.prepare("UPDATE news_schema SET manual_cursor=?").run(interest);
  } else if (/^\d+$/.test(args)) {
    if (!idPattern.test(args)) return usage;
    const i = db.prepare("SELECT * FROM news_interests WHERE id=? AND state='active'").get(args);
    if (!i) return "兴趣不存在或已暂停。";
    interest = Number(i.id);
    topic = String(i.name);
  }
  if (!validTopic(topic)) return usage + "（主题限一行，最多 256 字）";
  const job = enqueueNews(db, topic, source, interest, request);
  return receipt(job, topic, interest, source);
}

export function newsCommand(
  db: DB,
  name: "news" | "interest" | "timer",
  raw: string,
  requestId: string,
  source: string,
  blocked?: string,
  binding?: string,
): string {
  const args = raw.trim();
  if (name === "timer")
    return transaction(db, () =>
      newsTimer(db, args, binding, (id) => cancelRuns(db, "schedule_id", id, "时段已停止")),
    );
  if (name === "interest") return transaction(db, () => interests(db, args));
  const [action, ref, ...extra] = args.split(/\s+/);
  switch (action.toLowerCase()) {
    case "add":
    case "remove":
      return transaction(db, () => {
        if (action.toLowerCase() === "add") return interests(db, "add " + args.slice(3).trim());
        const name = args.slice(6).trim();
        const row = db
          .prepare("SELECT id,name FROM news_interests WHERE normalized=? AND state!='removed'")
          .get(interestKey(name));
        if (!row) return `没有关注「${name.slice(0, 80)}」。`;
        interests(db, `remove ${row.id}`);
        return `${row.name} · 已移除`;
      });
    case "suggestions": {
      if (ref) return usage;
      const rows = db
        .prepare(
          `SELECT q.id,q.question,q.needed,q.job_id FROM news_questions q
        LEFT JOIN news_interests i ON i.id=q.interest WHERE q.state='suggested'
        AND (q.interest IS NULL OR i.state='active') ORDER BY q.id DESC`,
        )
        .all();
      return (
        rows
          .map(
            (q) => `Q${q.id} · ${q.question} · 等待 ${q.needed} · 来自 #${q.job_id} · /aoa:news open → 调研`,
          )
          .join("\n") || "没有可跟进的建议。"
      );
    }
    case "follow":
      if (extra.length || !idPattern.test(ref)) return usage;
      return transaction(db, () => {
        const prior = db.prepare("SELECT 1 FROM news_runs WHERE request_id=?").get(requestId);
        if (prior) return manual(db, "", requestId, source, blocked);
        const q = db
          .prepare(
            `SELECT q.id,q.question,q.state,q.job_id,q.needed FROM news_questions q
          LEFT JOIN news_interests i ON i.id=q.interest
          WHERE q.id=? AND ${followable}`,
          )
          .get(ref);
        if (!q) return "没有可跟进的建议。";
        if (!validTopic(String(q.question))) return "建议超过单次查询限制，请缩短后在 /aoa:news open 中自行委托。";
        const text = manual(db, "topic " + q.question, requestId, source, blocked);
        const job = db.prepare("SELECT job_id FROM news_runs WHERE request_id=?").get(requestId);
        if (job) {
          db.prepare("UPDATE news_questions SET state='followed' WHERE id=?").run(q.id);
          db.prepare("INSERT INTO news_follows(question_id,job_id) VALUES(?,?)").run(q.id, job.job_id);
          // 主题名未必搜得到东西，先带上简报引用过的材料。
          if (q.state === "topic")
            for (const [n, id] of String(q.needed).split(",").entries())
              db.prepare(
                `INSERT INTO news_sources(job_id,id,title,url,origin,published,excerpt,fingerprint,fetched,heat)
                SELECT ?,?,title,url,origin,published,excerpt,fingerprint,fetched,heat
                FROM news_sources WHERE job_id=? AND id=?`,
              ).run(job.job_id, "S" + (n + 1), q.job_id, id);
        }
        return text;
      });
    case "help":
      return usage;
    case "show":
    case "export":
      if (extra.length || !idPattern.test(ref)) return usage;
      return showReport(db, Number(ref), action.toLowerCase() === "export");
    case "grant":
      return transaction(db, () => grant(db, args, source, blocked));
    case "status":
      return ref ? usage : [blocked, status(db)].filter(Boolean).join("\n");
    case "stop":
      if (extra.length || !idPattern.test(ref)) return usage;
      return transaction(db, () =>
        cancelRuns(db, "job_id", Number(ref), "已手动停止")
          ? `News #${ref} 已停止`
          : "没有这项可停止的 News 任务。",
      );
    case "revoke":
      if (extra.length || !/^G[1-9]\d{0,14}$/i.test(ref)) return usage;
      return transaction(db, () => {
        const g = db
          .prepare("SELECT id FROM news_grants WHERE goal=? AND revoked IS NULL")
          .get(Number(ref.slice(1)));
        if (!g) return "没有可撤回的 News 授权。";
        revoke(db, Number(g.id), "监护人撤回 News 授权");
        return `已撤回 News 授权 N${g.id}。`;
      });
    case "resolve":
      if (!idPattern.test(ref) || extra.join(" ") !== "confirm") return usage;
      return transaction(db, () => {
        const r = db.prepare("SELECT grant_id FROM news_runs WHERE job_id=? AND outcome='unknown'").get(ref);
        if (!r) return "没有这项待核对任务。";
        finish(db, Number(ref), "resolved", "已核对，额度按已用计，不再重试。");
        if (db.prepare("SELECT flex FROM news_grants WHERE id=?").get(r.grant_id)?.flex)
          resumeSchedules(db, Number(r.grant_id));
        else db.prepare("UPDATE news_grants SET due=? WHERE id=?").run(nextMorning(newsTime(db)), r.grant_id);
        return `已核对 News #${ref}，不再重试。`;
      });
    case "topic":
      if (!ref) return usage;
  }
  return transaction(db, () => {
    // 主题正好是活跃兴趣时出简报，写明 topic 的始终调研。
    const known = db
      .prepare("SELECT id FROM news_interests WHERE normalized=? AND state='active'")
      .get(interestKey(args));
    return manual(db, known ? String(known.id) : args, requestId, source, blocked);
  });
}
