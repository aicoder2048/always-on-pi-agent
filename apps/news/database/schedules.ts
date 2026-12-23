import type { DatabaseSync as DB } from "node:sqlite";
import { now } from "../clock.ts";
import { parseRule, type Rule } from "../recurrence.ts";

export function refreshDue(db: DB, grant: number) {
  db.prepare(
    `UPDATE news_grants SET due=coalesce(
    (SELECT min(due) FROM news_schedules WHERE grant_id=? AND state='active'),expires
  ) WHERE id=? AND flex=1`,
  ).run(grant, grant);
}

export function resumeSchedules(db: DB, grant: number) {
  const time = now(db);
  for (const s of db.prepare("SELECT * FROM news_schedules WHERE grant_id=? AND state='active'").all(grant))
    db.prepare("UPDATE news_schedules SET due=? WHERE id=?").run(parseRule(String(s.rule))!.next(time), s.id);
  refreshDue(db, grant);
}

// Skip the backlog. Calendar rules can have gaps (weekends and DST), so search for
// the last occurrence with the rule's own local-time semantics.
function advance(rule: Rule, first: number, time: number) {
  if (rule.everyMs) {
    const last = time - ((time - first) % rule.everyMs);
    return { last, next: last + rule.everyMs };
  }
  let last = first;
  let end = time;
  while (rule.next(last) <= time) {
    const mid = Math.floor((last + end) / 2);
    const occurrence = rule.next(mid);
    if (occurrence <= time) last = occurrence;
    else end = mid;
  }
  return { last, next: rule.next(time) };
}

export function advanceSchedules(db: DB, grant: number, time: number) {
  let latest: { last: number; id: number } | undefined;
  for (const s of db
    .prepare("SELECT * FROM news_schedules WHERE grant_id=? AND state='active' AND due<=? ORDER BY id")
    .all(grant, time)) {
    const { last, next } = advance(parseRule(String(s.rule))!, Number(s.due), time);
    db.prepare("UPDATE news_schedules SET due=? WHERE id=?").run(next, s.id);
    if (!latest || last > latest.last) latest = { last, id: Number(s.id) };
  }
  refreshDue(db, grant);
  return latest;
}

const help = `先在本机用 /aoa:bot goal grant G1 news 7 3 1 flex 授权，自定义时段共享该授权的总轮数。
news timers [G1] daily 08:00,17:00 · weekdays 08:00-17:00 30m · weekends 10:00 · mon,wed,fri 09:00 · every 2h
news timers list [页] · pause|resume|remove 编号`;

export function newsTimer(db: DB, input: string, binding: string | undefined, cancel: (id: number) => void) {
  let args = input.replace(/^news(?:\s+|$)/i, "").trim();
  const time = now(db);
  const list = /^(?:list(?:\s+([1-9]\d{0,5}))?)?$/.exec(args);
  if (list) {
    const page = Number(list[1] ?? 1);
    const rows = db
      .prepare(
        `SELECT s.*,a.goal,g.state parent,a.used,a.rounds FROM news_schedules s
      JOIN news_grants a ON a.id=s.grant_id JOIN goals g ON g.id=a.goal
      WHERE s.state!='removed' AND a.revoked IS NULL AND a.expires>? AND (? IS NULL OR s.binding=?)
      ORDER BY s.id LIMIT 9 OFFSET ?`,
      )
      .all(time, binding ?? null, binding ?? null, (page - 1) * 8);
    if (!rows.length) return "本页没有自定义时段。news timers help";
    return (
      rows
        .slice(0, 8)
        .map((s) => {
          const status =
            s.state === "paused" || s.parent !== "active"
              ? "已暂停"
              : s.used === s.rounds
                ? "轮数用尽"
                : new Date(Number(s.due)).toLocaleString("zh-CN");
          return `${s.id} · G${s.goal} · ${s.rule} · ${status}${s.binding ? " · Telegram" : ""}`;
        })
        .join("\n") + (rows.length > 8 ? `\nnews timers list ${page + 1}` : "")
    );
  }
  if (/^(pause|resume|remove|cancel)$/.test(args)) {
    const candidates = db
      .prepare(
        `SELECT s.id FROM news_schedules s JOIN news_grants a ON s.grant_id=a.id
      WHERE s.state!='removed' AND a.revoked IS NULL AND a.expires>? AND (? IS NULL OR s.binding=?) LIMIT 2`,
      )
      .all(time, binding ?? null, binding ?? null);
    if (candidates.length !== 1) return "请用 news timers list 查看并指定时段编号。";
    args += " " + candidates[0].id;
  }
  const action = /^(pause|resume|remove|cancel)\s+0*([1-9]\d{0,14})$/.exec(args);
  if (action) {
    const id = Number(action[2]);
    const old = db
      .prepare(
        `SELECT s.*,a.revoked,a.used,a.rounds,a.expires,g.state parent FROM news_schedules s
       JOIN news_grants a ON a.id=s.grant_id JOIN goals g ON g.id=a.goal
       WHERE s.id=? AND s.state!='removed' AND (? IS NULL OR s.binding=?)`,
      )
      .get(id, binding ?? null, binding ?? null);
    if (!old) return "没有可管理的时段。";
    const state = action[1] === "resume" ? "active" : action[1] === "pause" ? "paused" : "removed";
    if (old.state === state) return "时段已处于该状态。";
    if (
      state === "active" &&
      (old.parent !== "active" ||
        old.revoked !== null ||
        Number(old.expires) <= time ||
        old.used === old.rounds)
    )
      return "授权已停止，无法恢复。";
    const due = state === "active" ? parseRule(String(old.rule))!.next(time) : old.due;
    db.prepare("UPDATE news_schedules SET state=?,due=? WHERE id=?").run(state, due, id);
    if (state !== "active") cancel(id);
    refreshDue(db, Number(old.grant_id));
    return `时段 ${id} · ${state === "active" ? "已恢复" : state === "paused" ? "已暂停" : "已移除"}`;
  }
  const goal = /^G([1-9]\d{0,14})\s+/i.exec(args);
  const rule = parseRule(args.slice(goal?.[0].length ?? 0));
  if (!rule) return help;
  const id = goal ? Number(goal[1]) : null;
  const grants = db
    .prepare(
      `SELECT a.id,a.goal FROM news_grants a JOIN goals g ON a.goal=g.id
    WHERE a.flex=1 AND a.revoked IS NULL AND a.expires>? AND a.used<a.rounds
      AND g.state='active' AND (? IS NULL OR g.id=?)`,
    )
    .all(time, id, id);
  if (grants.length !== 1) return grants.length ? "请在规则前指定目标编号，例如 G1。" : help;
  const grant = Number(grants[0].id);
  const due = rule.next(time);
  const result = db
    .prepare("INSERT OR IGNORE INTO news_schedules(grant_id,rule,due,binding) VALUES(?,?,?,?)")
    .run(grant, rule.key, due, binding ?? null);
  if (!result.changes) return "该授权已有相同时段。";
  refreshDue(db, grant);
  return `时段 ${result.lastInsertRowid} · G${grants[0].goal} · ${rule.key} · ${rule.label} · 下次 ${new Date(due).toLocaleString("zh-CN")}`;
}
