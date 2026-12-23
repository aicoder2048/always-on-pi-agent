import { randomUUID } from "node:crypto";
import type { AppApi, AppRuntime, WebAction } from "../../runtime/app-api.ts";
import { clean } from "../../runtime/app-api.ts";
import { page } from "./page.ts";

type Plan = {
  id: string;
  revision: number;
  name: string;
  dose: string;
  tablets?: number;
  notes: string;
  time: string;
  every: number;
  start: string;
  end: string;
  paused: boolean;
  next: string;
};
type Untaken =
  | { status: "待确认"; job: number; queued: boolean; expires: number; title?: string; sentAt?: number }
  | { status: "未确认"; job: number; queued: boolean }
  | { status: "已过期，未确认"; job: number }
  | { status: "稍后提醒"; until: number }
  | { status: "已撤销" | "跳过" | "错过" | "已取消" };
type Status = Untaken | { status: "已服用"; takenAt?: number; previous?: Untaken | "待调度" | "无历史" };
type Entry = Pick<Plan, "id" | "revision" | "name" | "dose" | "tablets" | "notes"> & {
  scheduled: string;
  updated: number;
  state: Status;
  priorJobs?: number[];
  repeats?: number;
};
type Data = { plans: Plan[]; history: Entry[] };
const minute = 60_000;
const windowMs = 120 * minute;
const caution = "仅作提醒，请勿自行补服。";

function expire(entry: Entry, now: number) {
  const { state } = entry;
  if (state.status !== "待确认" || now <= state.expires) return false;
  entry.state = { status: "已过期，未确认", job: state.job };
  entry.updated = now;
  return true;
}

function localDay(now: number) {
  const d = new Date(now);
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
}

// 日期运算只计日历天；真正的提醒时刻由本地时区解析，跨夏令时不累积偏移。
function advance(day: string, days: number) {
  return new Date(Date.parse(day) + days * 86_400_000).toISOString().split("T")[0];
}
function validDay(day: string) {
  return /^\d{4}-\d\d-\d\d$/.test(day) && Number.isFinite(Date.parse(day)) && advance(day, 0) === day;
}
function first(plan: Plan, now: number) {
  const today = localDay(now);
  const days = (Date.parse(today) - Date.parse(plan.start)) / 86_400_000;
  const day = advance(plan.start, Math.max(0, Math.ceil(days / plan.every)) * plan.every);
  return Date.parse(day + "T" + plan.time) + minute <= now ? advance(day, plan.every) : day;
}
function fields(args: WebAction["args"], previous: number | undefined) {
  function text(key: string, limit: number, optional = false) {
    const v = args[key] ?? "";
    if (typeof v !== "string" || (!optional && !v.trim()) || v.length > limit) throw new Error("请检查计划字段和长度。");
    return v.trim();
  }
  const start = text("start", 10), end = text("end", 10, true), time = text("time", 5);
  const every = args.every;
  if (!validDay(start) || (end && (!validDay(end) || end < start))) throw new Error("请检查起止日期。");
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error("请输入有效的服用时间。");
  if (typeof every !== "number" || !Number.isInteger(every) || every < 1 || every > 365)
    throw new Error("重复间隔应为 1 至 365 天的整数。");
  const tablets = args.tablets === undefined ? previous : args.tablets;
  if (tablets !== undefined && (typeof tablets !== "number" || tablets <= 0 || !Number.isSafeInteger(tablets * 2)))
    throw new Error("每次服用片数应为 0.5 片的正整数倍。");
  return { name: text("name", 80), dose: text("dose", 80), tablets, notes: text("notes", 500, true), start, end, time, every };
}

const actions = [
  ["log", "记录服药，默认现在", "计划编号 计划日期 计划时间 [实际日期 实际时间]"],
  ["backfill", "补记服药", "计划编号 计划日期 计划时间 实际日期 实际时间"],
  ["summary", "按药查看近 7 或 21 天服药总结", "[7 或 21]"],
  ["history", "查看计划编号、服药记录和统计", "[计划日期] [页码]"],
  ["edit", "修改实际服药时间", "计划编号 计划日期 计划时间 实际日期 实际时间"],
  ["undo", "撤销一次服药记录", "计划编号 计划日期 计划时间"],
] as const;

function clock(day: string, time: string) {
  if (!validDay(day) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return NaN;
  const value = Date.parse(`${day}T${time}`);
  return new Date(value).toTimeString().startsWith(time) && localDay(value) === day ? value : NaN;
}

function matches(plan: Plan, day: string, time: string) {
  return plan.time === time && day >= plan.start && (!plan.end || day <= plan.end)
    && (Date.parse(day) - Date.parse(plan.start)) % (plan.every * 86_400_000) === 0;
}

function late(entry: Entry) {
  const { state } = entry;
  return state.status === "已服用" && state.takenAt != null
    && state.takenAt - Date.parse(entry.scheduled.replace(" ", "T")) > 60 * minute;
}

function currentStatus({ state }: Entry, now: number) {
  if (state.status === "待确认" && now > state.expires) return "已过期，未确认";
  if (state.status === "稍后提醒" && now - state.until > windowMs) return "错过";
  return state.status;
}

function describe(entry: Entry, now: number) {
  const { state } = entry;
  if (state.status !== "已服用") return currentStatus(entry, now);
  if (state.takenAt == null) return "已服用 · 实际时间未知";
  const time = new Date(state.takenAt).toTimeString().slice(0, 8);
  return `已服用${late(entry) ? "（吃了，但晚了）" : ""} · 实际 ${localDay(state.takenAt)} ${time}`;
}

function take(entry: Entry, takenAt: number, now: number) {
  const previous = entry.state.status === "已服用" ? entry.state.previous : entry.state;
  entry.state = { status: "已服用", takenAt, previous };
  entry.updated = now;
}

function report(data: Data, now: number, day: string, page: number, prefix: string, short: (id: string) => string) {
  const entries = data.history.filter(e => !day || e.scheduled.startsWith(day + " "));
  const rows: string[] = [];
  for (const plan of data.plans) {
    const label = `${short(plan.id)} ${plan.name} · ${plan.dose}`;
    if (!day) {
      rows.push(`${label} · ${plan.time} · ${plan.start} 至 ${plan.end || "长期"} 每${plan.every}天${plan.paused ? " · 已暂停" : ""}`);
    } else if (matches(plan, day, plan.time) && !entries.some(e => e.id === plan.id && e.scheduled === `${day} ${plan.time}`)) {
      rows.push(`${short(plan.id)} ${day} ${plan.time} · ${plan.name} · ${plan.dose} · ${plan.paused ? "已暂停" : "未记录"}`);
    }
  }
  let taken = 0, delayed = 0, missed = 0;
  for (const entry of entries.sort((a, b) => b.scheduled.localeCompare(a.scheduled))) {
    const status = currentStatus(entry, now);
    if (status === "已服用") taken++;
    if (late(entry)) delayed++;
    if (status === "错过") missed++;
    rows.push(`${short(entry.id)} ${entry.scheduled} · ${entry.name} · ${entry.dose} · ${describe(entry, now)}`);
  }
  const pages = Math.max(1, Math.ceil(rows.length / 10));
  if (!Number.isSafeInteger(page) || page < 1 || page > pages) return `请输入页码 1 至 ${pages}。`;
  return [
    `${day || "全部"} · 已服 ${taken} 次（其中晚吃 ${delayed} 次） · 错过 ${missed} 次`,
    day ? "计划编号 计划日期 计划时间" : "计划编号与计划，随后为历史（按计划时间倒序）",
    ...rows.slice((page - 1) * 10, page * 10),
    `第 ${page}/${pages} 页 · ${prefix}history [计划日期] [页码]`,
    `记录用 ${prefix}log 计划编号 计划日期 计划时间 [实际日期 实际时间]`,
    `补记 ${prefix}backfill · 修改 ${prefix}edit · 撤销 ${prefix}undo`,
  ].join("\n");
}

function medicationStats({ plans, history }: Data, now: number, days: number) {
  const today = localDay(now), from = advance(today, 1 - days);
  const groups = new Map<string, Map<string, Set<"已服" | "晚吃" | "漏服" | "未确认">>>();
  function drug(name: string) {
    if (!groups.has(name)) groups.set(name, new Map());
    return groups.get(name)!;
  }
  function dayFor(name: string, day: string) {
    const dates = drug(name);
    if (!dates.has(day)) dates.set(day, new Set());
    return dates.get(day)!;
  }
  const recorded = new Set<string>();
  for (const entry of history) {
    const day = entry.scheduled.slice(0, 10);
    if (day < from || day > today) continue;
    recorded.add(entry.id + ":" + entry.scheduled);
    const status = entry.state.status;
    if (status === "已取消") continue;
    dayFor(entry.name, day).add(status === "已服用" ? late(entry) ? "晚吃" : "已服"
      : status === "跳过" ? "漏服" : "未确认");
  }
  // 查询可能早于恢复后的首次轮询。只补入游标以后已经到点的计划，不写历史。
  for (const plan of plans) {
    drug(plan.name);
    if (plan.paused) continue;
    for (let day = from; day <= today; day = advance(day, 1)) {
      if (day < plan.next || !matches(plan, day, plan.time) || Date.parse(day + "T" + plan.time) > now) continue;
      if (!recorded.has(`${plan.id}:${day} ${plan.time}`)) dayFor(plan.name, day).add("未确认");
    }
  }
  const drugs = Array.from(groups, ([name, dates]) => {
    let streak = 0;
    const delayed: string[] = [], missed: string[] = [], pending: string[] = [];
    for (const day of [...dates.keys()].sort()) {
      const states = dates.get(day)!;
      if (states.has("晚吃")) delayed.push(day);
      if (states.has("未确认")) pending.push(day);
      if (states.has("漏服")) {
        missed.push(day);
        streak = 0;
      } else if (!states.has("未确认")) streak++;
    }
    return { name, streak, delayed, missed, pending };
  });
  return { from, today, drugs };
}

function medicationSummary(data: Data, now: number, days: number) {
  const { from, today, drugs } = medicationStats(data, now, days);
  const lines = [`最近 ${days} 天服药总结 · ${from} 至 ${today}`];
  if (!drugs.length) lines.push("暂无用药记录。");
  for (const { name, streak, delayed, missed, pending } of drugs) {
    lines.push("", name, `连续服药 ${streak} 天`, `晚吃日期：${delayed.join("、") || "无"}`,
      `漏服日期：${missed.join("、") || "无"}`, `未确认日期：${pending.join("、") || "无"}`);
  }
  return lines.join("\n");
}

const queryDescription = "查看今日服药情况和下次提醒时间";
const more = "更多用法　/meds " + actions.map(([name]) => name).join(" · /meds ");
const backfillHint = (entry: Entry) =>
  `${entry.scheduled} ${entry.name} · 已服用请填写实际服药日期和时间后发送：\n/meds backfill ${entry.id} ${entry.scheduled} YYYY-MM-DD HH:mm`;

/** 今天还没记录的各次，提前吃也能记。 */
function unrecorded({ plans, history }: Data, now: number) {
  const today = localDay(now);
  const open = history.filter(e => e.scheduled.startsWith(today + " ")
    && !["已服用", "跳过", "已取消"].includes(e.state.status));
  const planned = plans.filter(p => !p.paused && matches(p, today, p.time)
    && !history.some(e => e.id === p.id && e.scheduled === `${today} ${p.time}`));
  return [
    ...open.map(({ id, name, dose, scheduled }) => ({ id, name, dose, scheduled })),
    ...planned.map(({ id, name, dose, time }) => ({ id, name, dose, scheduled: `${today} ${time}` })),
  ].sort((a, b) => a.scheduled.localeCompare(b.scheduled));
}

function dailyReport({ plans, history }: Data, now: number) {
  const today = localDay(now);
  const groups = new Map<string, { rows: string[]; next: number }>();
  function group(name: string) {
    if (!groups.has(name)) groups.set(name, { rows: [], next: Infinity });
    return groups.get(name)!;
  }
  function when(target: number) {
    const day = localDay(target);
    return (day === today ? "" : day + " ") + new Date(target).toTimeString().slice(0, 5);
  }

  const recorded = new Set<string>();
  for (const entry of history) {
    const { id, name, scheduled, state } = entry;
    recorded.add(id + ":" + scheduled);
    let label: string = late(entry) ? "已服用（吃了，但晚了）" : state.status;
    if (state.status === "稍后提醒") {
      if (now - state.until > windowMs) label = "已错过";
      else {
        const drug = group(name);
        drug.next = Math.min(drug.next, state.until);
        label = "已推迟至 " + when(state.until);
      }
    } else if (state.status === "待确认" && now > state.expires) label = "已过期，未确认";
    else if (state.status === "跳过" || state.status === "错过") label = "已" + state.status;
    if (scheduled.startsWith(today + " ")) group(name).rows.push(`${scheduled.slice(11)} · ${label}`);
  }

  for (const plan of plans) {
    const drug = group(plan.name);
    if (plan.paused) continue;
    // 从调度游标推算，保留跨午夜仍可补发的那一次，不推进实际计划。
    const days = (Date.parse(localDay(now - windowMs)) - Date.parse(plan.next)) / 86_400_000;
    let day = advance(plan.next, Math.max(0, Math.ceil(days / plan.every)) * plan.every);
    while (!plan.end || day <= plan.end) {
      const target = Date.parse(day + "T" + plan.time);
      if (!recorded.has(`${plan.id}:${day} ${plan.time}`)) {
        const missed = now - target > windowMs;
        if (day === today) {
          const label = missed ? "已错过" : target <= now ? "已到点，待提醒" : "尚未到点";
          drug.rows.push(`${plan.time} · ${label}`);
        }
        if (!missed) drug.next = Math.min(drug.next, target);
        if (day >= today && !missed) break;
      }
      day = advance(day, plan.every);
    }
  }

  const lines = [`今日服药情况 · ${today}`];
  if (![...groups.values()].some(g => g.rows.length)) lines.push("今天没有用药安排。");
  for (const [name, { rows, next }] of groups) {
    lines.push("", name, ...rows.sort(), Number.isFinite(next)
      ? `下次提醒：${when(next)}${next <= now ? "（已到点，待提醒）" : ""}` : "无后续提醒");
  }
  return lines.join("\n");
}

export const tasks = { remind: (text: string) => text };
export const jobLabels = { remind: "吃药提醒" };

export function start({ api }: { api: Pick<AppApi, "get" | "put" | "submit"> }): AppRuntime {
  const raw = () => api.get("meds") ?? '{"plans":[],"history":[]}';
  const load = (): Data => JSON.parse(raw());
  const save = (data: Data) => api.put("meds", JSON.stringify(data));

  function command(input: string, prefix = "/aoa:meds ") {
    const [op, ...args] = input.trim().split(/\s+/);
    const action = actions.find(([name]) => name === op);
    if (!action) return;
    const usage = `用法 ${prefix}${op} ${action[2]}\n按电脑本地时间填写 YYYY-MM-DD HH:mm。先用 ${prefix}history 查看计划编号。`;
    const data = load(), now = Date.now();
    if (op === "summary") {
      if (args.length > 1 || (args.length && !["7", "21"].includes(args[0]))) return `用法 ${prefix}summary [7 或 21]`;
      return medicationSummary(data, now, Number(args[0] ?? 7));
    }
    const ids = new Set([...data.plans, ...data.history].map(p => p.id));
    const prefixes = new Map<string, string | null>();
    for (const id of ids) {
      const key = id.slice(0, 8);
      prefixes.set(key, prefixes.has(key) ? null : id);
    }
    const short = (id: string) => prefixes.get(id.slice(0, 8)) ? id.slice(0, 8) : id;
    if (op === "history") {
      const day = validDay(args[0]) ? args.shift()! : "";
      if (args.length > 1 || (args.length && !/^\d+$/.test(args[0]))) return usage;
      return report(data, now, day, Number(args[0] ?? 1), prefix, short);
    }
    const [key, day, time, actualDay, actualTime] = args;
    const needsActual = op === "backfill" || op === "edit" || (op === "log" && actualDay);
    if (args.length !== (needsActual ? 5 : 3)) return usage;
    if (!Number.isFinite(clock(day, time)) || day > localDay(now)) return `请检查计划日期和时间，不能选未来日期。\n${usage}`;
    const id = ids.has(key) ? key : prefixes.get(key);
    const scheduled = `${day} ${time}`;
    const plan = data.plans.find(p => p.id === id && matches(p, day, time));
    let entry = data.history.find(e => e.id === id && e.scheduled === scheduled);
    if (!entry && !plan) return `没有对应的计划次数，请用 ${prefix}history ${day} 核对编号和时间。`;
    if (op === "undo") {
      if (entry?.state.status !== "已服用") return "这次没有可撤销的服药记录。";
      const previous = entry.state.previous;
      if (typeof previous === "object") {
        entry.state = previous;
        entry.updated = now;
        if (previous.status === "稍后提醒" && (!plan || plan.paused || plan.revision !== entry.revision)) {
          entry.state = { status: "已取消" };
        }
        expire(entry, now);
      } else if (previous) {
        // 提前记录期间轮询可能已越过该次。仅回到原本会提醒的日期，历史去重仍有效。
        if (previous === "待调度" && plan && !plan.paused && plan.revision === entry.revision && plan.next > day) plan.next = day;
        data.history.splice(data.history.indexOf(entry), 1);
      } else {
        entry.state = { status: "已撤销" };
        entry.updated = now;
      }
      save(data);
      return `已撤销 ${entry.name} · ${scheduled} 的服药记录。`;
    }
    if (op === "edit" && entry?.state.status !== "已服用") return "这次尚未记录服药，不能修改。";
    if (op !== "edit" && entry?.state.status === "已服用") return `这次已记录，未重复计数。请用 ${prefix}edit 修改。`;
    const takenAt = actualDay ? clock(actualDay, actualTime) : now;
    if (!Number.isFinite(takenAt) || takenAt > now) return `实际服药时间无效或晚于现在。\n${usage}`;
    if (!entry && plan) {
      const { id, revision, name, dose, tablets, notes } = plan;
      entry = { id, revision, name, dose, tablets, notes, scheduled, updated: now,
        state: { status: "已服用", takenAt, previous: !plan.paused && plan.next <= day ? "待调度" : "无历史" } };
      data.history.push(entry);
    } else if (entry) take(entry, takenAt, now);
    else return usage;
    save(data);
    return `${op === "edit" ? "已修改" : op === "backfill" ? "已补记" : "已记录"} ${entry.name} · 计划 ${scheduled} · ${describe(entry, now)}`;
  }

  function reminderText(entry: Omit<Entry, "state">, title: string) {
    const count = entry.tablets == null ? "" : ` · 每次 ${entry.tablets} 片`;
    return [`${title} · ${entry.scheduled}`, `${entry.name} · ${entry.dose}${count}`, entry.notes, caution].filter(Boolean).join("\n");
  }

  function inquiryText(entry: Omit<Entry, "state">) {
    return `状态确认 · ${entry.scheduled}\n${entry.name} · 这次是否已服用？仅核对记录，请勿自行补服。`;
  }

  function reminder(entry: Omit<Entry, "state">, now: number, title: string | null): Status {
    if (title === null) return { status: "未确认", job: api.submit("remind", inquiryText(entry)), queued: false };
    return { status: "待确认", job: api.submit("remind", reminderText(entry, title)), queued: false,
      sentAt: now, expires: now + windowMs, title };
  }

  let lastPoll: number | undefined;
  // 宿主没有唤醒事件。给正常轮询留出几十秒延迟，启动或长时间中断后优先核对状态。
  const recovering = (now: number) => lastPoll === undefined || now - lastPoll > 90_000;
  const overdue = (entry: Entry, now: number) => now - Date.parse(entry.scheduled.replace(" ", "T")) >= windowMs;
  function poll() {
    const data = load(), now = Date.now();
    const recovered = recovering(now);
    let changed = false;
    for (const entry of data.history) {
      const { state, repeats = 0 } = entry;
      if (state.status !== "待确认" && state.status !== "稍后提醒" &&
          !(recovered && (state.status === "已过期，未确认" || state.status === "错过"))) continue;
      const active = data.plans.some(p => p.id === entry.id && p.revision === entry.revision && !p.paused);
      let title: string | null;
      if (active && recovered && (repeats < 2 || state.status === "稍后提醒") && overdue(entry, now)) {
        title = null;
      } else if (active && state.status === "稍后提醒" && state.until <= now) {
        title = now - state.until >= minute ? "补发提醒" : "稍后提醒";
      } else if (active && state.status === "待确认" && repeats < 2 && now - (state.sentAt ?? entry.updated) >= 60 * minute) {
        entry.repeats = repeats + 1;
        title = `再次提醒（${entry.repeats}/2）`;
      } else {
        if (expire(entry, now)) changed = true;
        continue;
      }
      if ("job" in state) (entry.priorJobs ??= []).push(state.job);
      entry.state = reminder(entry, now, title);
      entry.updated = now;
      changed = true;
    }
    for (const plan of data.plans) {
      if (plan.paused) continue;
      while (!plan.end || plan.next <= plan.end) {
        const target = Date.parse(plan.next + "T" + plan.time);
        if (!(target <= now)) break;
        const scheduled = plan.next + " " + plan.time;
        plan.next = advance(plan.next, plan.every);
        changed = true;
        if (data.history.some(e => e.id === plan.id && e.scheduled === scheduled)) continue;
        const { id, revision, name, dose, tablets, notes } = plan;
        const entry = { id, revision, name, dose, tablets, notes, scheduled, updated: now };
        const title = now - target >= windowMs ? null : now - target >= minute ? "补发提醒" : "吃药提醒";
        data.history.push({ ...entry, state: reminder(entry, now, title) });
      }
    }
    if (changed) save(data);
    lastPoll = now;
  }

  function record({ action, objectId, args }: WebAction, data: Data, now: number) {
    const scheduled = args.scheduled;
    if (typeof scheduled !== "string" || !/^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(scheduled)) throw new Error("请检查计划时间。");
    const [day, time] = scheduled.split(" ");
    const plan = data.plans.find(p => p.id === objectId && matches(p, day, time));
    const entry = data.history.find(e => e.id === objectId && e.scheduled === scheduled);
    if (!Number.isFinite(clock(day, time)) || day > localDay(now) || (!entry && !plan) || /\s/.test(objectId))
      throw new Error("请核对计划和日期，不能记录未来日期。");
    if (args.revision !== (entry ?? plan)!.revision || args.updated !== entry?.updated || args.status !== entry?.state.status)
      throw new Error("这次记录已变化，请核对后再操作。");
    if (action === "skip") {
      if (entry) {
        if (["跳过", "已服用", "已取消"].includes(entry.state.status)) throw new Error("这次已处理。");
        if ("job" in entry.state) (entry.priorJobs ??= []).push(entry.state.job);
        entry.state = { status: "跳过" };
        entry.updated = now;
      } else if (plan) {
        if (plan.paused || day < plan.next) throw new Error("这次不在提醒计划中。");
        const { id, revision, name, dose, tablets, notes } = plan;
        data.history.push({ id, revision, name, dose, tablets, notes, scheduled, updated: now, state: { status: "跳过" } });
      }
      save(data);
      return `已跳过 ${scheduled}，计为漏服。`;
    }
    const op = action === "correct" ? "edit" : action;
    const actual = op === "edit" || op === "backfill";
    if (actual && (typeof args.actual !== "string" || !/^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(args.actual)))
      throw new Error("请填写实际服药日期和时间。");
    if (op === "log" && (day !== localDay(now) || entry?.state.status === "未确认")) throw new Error("请补记实际服药时间。");
    const result = command(`${op} ${objectId} ${scheduled}${actual ? " " + args.actual : ""}`)!;
    if (!/^已(记录|修改|补记|撤销)/.test(result)) throw new Error(result.split("\n")[0]);
    return result;
  }

  let last: { token: string; before: string; after: string; label: string } | undefined;
  function act(input: WebAction) {
    const { action, objectId } = input;
    const before = raw();
    if (action === "revert") {
      if (!last || last.token !== objectId || last.after !== before) throw new Error("数据已更新，不能撤销上一步。");
      api.put("meds", last.before);
      last = undefined;
      return "已撤销上一步。";
    }
    const isRecord = ["log", "backfill", "correct", "skip", "undo"].includes(action);
    const result = isRecord ? record(input, load(), Date.now()) : changePlan(input);
    last = { token: randomUUID(), before, after: raw(), label: isRecord ? "记录操作" : "计划操作" };
    return result;
  }

  function changePlan({ action, objectId, args }: WebAction) {
    const data = load(), now = Date.now();
    let plan: Plan | undefined;
    if (action === "add") {
      plan = { ...fields(args, 1), id: randomUUID(), revision: 1, paused: false, next: "" };
      plan.next = first(plan, now);
      data.plans.push(plan);
    } else {
      plan = data.plans.find(p => p.id === objectId);
      if (!plan) throw new Error("计划不存在，请刷新。");
      switch (action) {
        case "edit": Object.assign(plan, fields(args, plan.tablets)); break;
        case "pause": plan.paused = true; break;
        case "resume": plan.paused = false; break;
        case "delete": data.plans = data.plans.filter(p => p !== plan); break;
        default: throw new Error("未知操作。");
      }
      plan.revision++;
      plan.next = first(plan, now);
      for (const entry of data.history) {
        if (entry.id === plan.id && entry.state.status === "稍后提醒") {
          entry.state = { status: "已取消" };
          entry.updated = now;
        }
      }
    }
    save(data);
    if ((action === "add" || action === "edit" || action === "resume") && plan.end && plan.next > plan.end) {
      return `「${plan.name}」的用药计划已保存，但没有后续提醒。下次提醒日期晚于结束日期，请检查服用时间、重复间隔和结束日期。`;
    }
    return "用药计划已更新。";
  }

  return {
    poll,
    command,
    checkBrief(): readonly string[] {
      const data = load();
      const now = Date.now();
      const d = new Date(now);
      d.setHours(12, 0, 0, 0);
      d.setDate(d.getDate() - 1);
      const yesterday = localDay(d.getTime());
      let unconfirmed = 0;
      let missed = 0;
      for (const entry of data.history) {
        if (!entry.scheduled.startsWith(yesterday + " ")) continue;
        const status = currentStatus(entry, now);
        if (status === "未确认" || status === "已过期，未确认") unconfirmed++;
        else if (status === "错过") missed++;
      }
      const lines: string[] = [];
      if (unconfirmed > 0) lines.push(`昨天有 ${unconfirmed} 次没有确认`);
      if (missed > 0) lines.push(`昨天有 ${missed} 次错过`);
      return lines;
    },
    usage: actions.map(([name, , args]) => `${name} ${args}`),
    mail: {
      card({ job_id, body }) {
        // 终端忙时，已提交的提醒可能在记录服药后才打开。
        const resolved = job_id != null && load().history.find(({ state, priorJobs }) => {
          if (priorJobs?.includes(job_id)) return true;
          if (state.status !== "已服用") return false;
          const { previous } = state;
          return typeof previous === "object" && "job" in previous && previous.job === job_id;
        });
        const text = resolved ? `${resolved.name} · ${resolved.scheduled} · ${describe(resolved, Date.now())}` : body;
        return { title: `吃药提醒 · 任务 #${job_id}`, rows: [{ text: clean(text) }] };
      },
    },
    summary: () => `用药计划 ${load().plans.length} 项 · /aoa:meds open · /aoa:meds history · /aoa:meds summary 7`,
    web: {
      page, act,
      snapshot() {
        const stored = raw(), now = Date.now(), today = localDay(now);
        const data: Data = JSON.parse(stored);
        const history = data.history.sort((a,b) => b.scheduled.localeCompare(a.scheduled)).map(e => ({
          ...e, late: late(e), status: currentStatus(e, now),
          actual: e.state.status === "已服用" && e.state.takenAt != null
            ? localDay(e.state.takenAt) + " " + new Date(e.state.takenAt).toTimeString().slice(0, 8) : undefined,
        }));
        return {
          today, time: new Date(now).toTimeString().slice(0, 5), plans: data.plans, history,
          summaries: [7, 21].map(days => ({ days, ...medicationStats(data, now, days) })),
          revert: last && last.after === stored ? { token: last.token, label: last.label } : undefined,
        };
      },
    },
    // 只由接收器发带按钮的消息。清单保留 telegram 能力，但不启用同名渠道的纯文本推送。
    telegram: {
      app: "meds",
      actions: [{
        id: "meds.today", app: "meds", slash: "/meds", scope: "manager", risk: "read",
        description: queryDescription, menuCommand: { command: "meds", description: queryDescription },
      }, ...actions.map(([name, description]) => ({
        id: `meds.${name}`, app: "meds", slash: `/meds ${name}`, aliases: [`/meds_${name}`], scope: "manager" as const,
        risk: name === "history" || name === "summary" ? "read" as const : "write" as const,
        confirmOnNL: name !== "history" && name !== "summary", description,
      }))],
      accept({ manager, text }) {
        if (!manager) return;
        if (text === "/meds")
          return { managed: true, kind: "today", job: null, body: `${dailyReport(load(), Date.now())}\n\n${more}` };
        // 以前的消息里还有 /meds_log 这样的写法，继续认。
        const body = /^\/meds[ _]/.test(text) ? command(text.slice(6), "/meds ") : undefined;
        if (body) return { managed: true, kind: "reply", job: null, body };
      },
      finished: () => false,
      scheduled() {
        const data = load(), now = Date.now(), jobs: number[] = [];
        let changed = false;
        for (const entry of data.history) {
          if (expire(entry, now)) {
            changed = true;
            continue;
          }
          const { state } = entry;
          if ((state.status !== "待确认" && state.status !== "未确认") || state.queued) continue;
          if (state.status === "待确认" && (entry.repeats ?? 0) < 2 && recovering(now) && overdue(entry, now)) continue;
          changed = true;
          jobs.push(state.job);
          state.queued = true;
        }
        if (changed) save(data);
        return jobs;
      },
      message({ manager, kind, job, body }) {
        if (!manager) return false;
        if (kind === "reply") return { text: body };
        if (kind === "today") return { text: body, reply_markup: { inline_keyboard: [
          [{ text: "记录吃药", callback_data: "meds:log" }],
          [
            { text: "7 天总结", callback_data: "meds:summary 7" },
            { text: "21 天总结", callback_data: "meds:summary 21" },
            { text: "历史", callback_data: "meds:history" },
          ],
        ] } };
        // callback_data 最多 64 字节，所以日期时间只留数字。
        if (kind === "pick") return { text: body, reply_markup: { inline_keyboard: unrecorded(load(), Date.now()).map(
          ({ id, name, dose, scheduled }) => [{
            text: `${scheduled.slice(11)} ${name} · ${dose}`,
            callback_data: `meds:log:${id}:${scheduled.replace(/\D/g, "")}`,
          }],
        ) } };
        const entry = load().history.find(e => "job" in e.state && e.state.job === job);
        if (!entry || kind !== "done") return false;
        if (entry.state.status === "未确认") return {
          text: inquiryText(entry),
          reply_markup: { inline_keyboard: [[
            { text: "已服用", callback_data: `meds:${job}:taken` },
            { text: "跳过", callback_data: `meds:${job}:skip` },
          ]] },
        };
        if (entry.state.status !== "待确认") return false;
        const now = Date.now();
        if (now > entry.state.expires || ((entry.repeats ?? 0) < 2 && recovering(now) && overdue(entry, now))) return false;
        return {
          text: reminderText(entry, entry.state.title ?? "吃药提醒"),
          reply_markup: { inline_keyboard: [[
            { text: "已服用", callback_data: `meds:${job}:taken` },
            { text: "稍后提醒", callback_data: `meds:${job}:later` },
            { text: "跳过", callback_data: `meds:${job}:skip` },
          ]] },
        };
      },
      acceptCallback({ manager, data: input }) {
        if (!manager) return;
        const reply = (body: string, toast?: string) => ({ managed: true, job: null, kind: "reply", body, toast });
        if (/^meds:(summary (7|21)|history)$/.test(input)) return reply(command(input.slice(5), "/meds ")!);
        if (input === "meds:log")
          return unrecorded(load(), Date.now()).length
            ? { ...reply("现在吃了哪一次？点一下就按当前时间记录。早些时候吃的，用 /meds backfill 填实际时间。"), kind: "pick" }
            : reply("今天没有还没记录的服药。");
        const slot = /^meds:log:(.+):(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)$/.exec(input);
        if (slot) {
          const [, id, year, month, date, hour, minutes] = slot;
          const day = `${year}-${month}-${date}`, scheduled = `${day} ${hour}:${minutes}`;
          if (day !== localDay(Date.now())) return reply("这是之前的按钮，不能按现在的时间记录。请用 /meds backfill 补记。");
          const entry = load().history.find(e => e.id === id && e.scheduled === scheduled);
          if (entry?.state.status === "未确认") return reply(backfillHint(entry));
          const body = command(`log ${id} ${scheduled}`, "/meds ")!;
          return reply(body, body.split("\n")[0].slice(0, 190));
        }
        const match = /^meds:(\d+):(taken|later|skip)$/.exec(input);
        if (!match) return;
        const data = load(), now = Date.now();
        const entry = data.history.find(e => "job" in e.state && e.state.job === Number(match[1]));
        let body = "这次提醒已处理或失效。";
        if (entry) {
          const current = data.plans.some(p => p.id === entry.id && p.revision === entry.revision && !p.paused);
          if (match[2] === "later" && expire(entry, now)) save(data);
          if (match[2] === "taken" && entry.state.status === "未确认") {
            body = backfillHint(entry);
          } else if (match[2] === "later" && (entry.state.status === "已过期，未确认" || entry.state.status === "未确认")) {
            body = `${entry.scheduled} ${entry.name} · 已过期，未确认，不能稍后提醒。`;
          } else if (match[2] === "later" && !current) {
            body = "计划已更改、暂停或删除，不能稍后提醒。";
          } else {
            if (match[2] === "taken") take(entry, now, now);
            else {
              (entry.priorJobs ??= []).push(Number(match[1]));
              entry.state = match[2] === "later" ? { status: "稍后提醒", until: now + 10 * minute } : { status: "跳过" };
              entry.updated = now;
            }
            save(data);
            body = `${entry.scheduled} ${entry.name} · ${entry.state.status === "稍后提醒" ? "10 分钟后提醒" : describe(entry, now)}`;
          }
        }
        return { managed: true, job: null, kind: "reply", body, toast: body };
      },
    },
  };
}
