import { randomUUID } from "node:crypto";
import type { AppApi, AppRuntime, WebAction } from "../../runtime/app-api.ts";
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
type Status =
  | { status: "待确认"; job: number; queued: boolean; expires: number; title?: string }
  | { status: "已过期，未确认"; job: number }
  | { status: "稍后提醒"; until: number }
  | { status: "已服用" | "跳过" | "错过" | "已取消" };
type Entry = Pick<Plan, "id" | "revision" | "name" | "dose" | "tablets" | "notes"> & {
  scheduled: string;
  updated: number;
  state: Status;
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

const queryDescription = "查看今日服药情况和下次提醒时间";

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
  for (const { id, name, scheduled, state } of history) {
    recorded.add(id + ":" + scheduled);
    let label: string = state.status;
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
  const load = (): Data => JSON.parse(api.get("meds") ?? '{"plans":[],"history":[]}');
  const save = (data: Data) => api.put("meds", JSON.stringify(data));

  function reminderText(entry: Omit<Entry, "state">, title: string) {
    const count = entry.tablets == null ? "" : ` · 每次 ${entry.tablets} 片`;
    return [`${title} · ${entry.scheduled}`, `${entry.name} · ${entry.dose}${count}`, entry.notes, caution].filter(Boolean).join("\n");
  }

  function reminder(entry: Omit<Entry, "state">, target: number, now: number, snooze: boolean): Status {
    if (now - target > windowMs) {
      return { status: "错过" };
    }
    const title = now - target >= minute ? "补发提醒" : snooze ? "稍后提醒" : "吃药提醒";
    const body = reminderText(entry, title);
    // 两小时整补发时，给独立轮询的 Telegram 确认卡留出发送时间。
    const expires = Math.max(target + windowMs, now + minute);
    return { status: "待确认", job: api.submit("remind", body), queued: false, expires, title };
  }

  function poll() {
    const data = load(), now = Date.now();
    let changed = false;
    for (const entry of data.history) {
      if (expire(entry, now)) changed = true;
      else if (entry.state.status === "稍后提醒" && entry.state.until <= now) {
        entry.state = reminder(entry, entry.state.until, now, true);
        entry.updated = now;
        changed = true;
      }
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
        data.history.push({ ...entry, state: reminder(entry, target, now, false) });
      }
    }
    if (changed) save(data);
  }

  function act({ action, objectId, args }: WebAction) {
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
    summary: () => `用药计划 ${load().plans.length} 项 · /aoa:meds open`,
    web: {
      page, act,
      snapshot() {
        const { plans, history } = load();
        return { today: localDay(Date.now()), plans, history: history.sort((a,b) => b.scheduled.localeCompare(a.scheduled)) };
      },
    },
    // 只由接收器发带按钮的消息。清单保留 telegram 能力，但不启用同名渠道的纯文本推送。
    telegram: {
      app: "meds",
      actions: [{
        id: "meds.today", app: "meds", slash: "/meds", scope: "manager", risk: "read",
        description: queryDescription, menuCommand: { command: "meds", description: queryDescription },
      }],
      accept({ manager, text }) {
        if (!manager || text !== "/meds") return;
        return { managed: true, kind: "reply", job: null, body: dailyReport(load(), Date.now()) };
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
          if (state.status !== "待确认" || state.queued) continue;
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
        const entry = load().history.find(e => e.state.status === "待确认" && e.state.job === job);
        if (!entry || kind !== "done" || entry.state.status !== "待确认") return false;
        if (Date.now() > entry.state.expires) return false;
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
        const match = /^meds:(\d+):(taken|later|skip)$/.exec(input);
        if (!manager || !match) return;
        const data = load(), now = Date.now();
        const entry = data.history.find(e => "job" in e.state && e.state.job === Number(match[1]));
        let body = "这次提醒已处理或失效。";
        if (entry) {
          const current = data.plans.some(p => p.id === entry.id && p.revision === entry.revision && !p.paused);
          if (match[2] === "later" && expire(entry, now)) save(data);
          if (match[2] === "later" && entry.state.status === "已过期，未确认") {
            body = `${entry.scheduled} ${entry.name} · 已过期，未确认，不能稍后提醒。`;
          } else if (match[2] === "later" && !current) {
            body = "计划已更改、暂停或删除，不能稍后提醒。";
          } else {
            entry.state = match[2] === "later" ? { status: "稍后提醒", until: now + 10 * minute }
              : { status: match[2] === "taken" ? "已服用" : "跳过" };
            entry.updated = now;
            save(data);
            body = `${entry.scheduled} ${entry.name} · ${entry.state.status === "稍后提醒" ? "10 分钟后提醒" : entry.state.status}`;
          }
        }
        return { managed: true, job: null, kind: "reply", body, toast: body };
      },
    },
  };
}
