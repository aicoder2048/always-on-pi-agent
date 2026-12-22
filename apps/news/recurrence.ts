import { CronExpressionParser } from "cron-parser";

export type Rule = {
  key: string;
  label: string;
  next(after: number): number;
  everyMs?: number;
};

const week = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const daySets = [
  { key: "daily", label: "每天", days: week },
  { key: "weekdays", label: "周一至周五", days: week.slice(0, 5) },
  { key: "weekends", label: "周末", days: week.slice(5) },
];

function parseDays(input: string) {
  const alias = daySets.find((set) => set.key === input);
  if (alias) return alias;
  const names = input.split(",");
  if (!names.every((name) => week.includes(name))) return;
  const days = week.filter((name) => names.includes(name));
  const key = days.join(",");
  const label = days.map((name) => "周" + "一二三四五六日"[week.indexOf(name)]).join("、");
  return daySets.find((set) => set.days.join(",") === key) ?? { key, label, days };
}

function interval(input: string) {
  const match = /^([1-9]\d*)([mh])$/.exec(input);
  if (!match) return;
  const minutes = Number(match[1]) * (match[2] === "h" ? 60 : 1);
  // Date 支持正负一亿天，为基准时刻预留一半范围。
  if (minutes > 50_000_000 * 24 * 60) return;
  const hours = minutes % 60 === 0;
  const amount = hours ? minutes / 60 : minutes;
  const unit = hours ? "小时" : "分钟";
  return {
    minutes,
    key: amount + (hours ? "h" : "m"),
    label: amount === 1 ? "每" + unit : `每隔 ${amount} ${unit}`,
  };
}

function minuteOfDay(input: string) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(input)) return NaN;
  const [hour, minute] = input.split(":").map(Number);
  return hour * 60 + minute;
}

function parseTimes(input: string, step?: string) {
  if (!step) {
    const times = [...new Set(input.split(","))].sort();
    const minutes = times.map(minuteOfDay);
    if (minutes.some(Number.isNaN)) return;
    return { key: times.join(","), label: times.join("、"), minutes };
  }
  const range = input.split("-");
  const [start, end] = range.map(minuteOfDay);
  const period = interval(step);
  if (range.length !== 2 || !(start < end) || !period || period.minutes > end - start) return;
  const minutes = [];
  for (let t = start; t <= end; t += period.minutes) minutes.push(t);
  return { key: input + " " + period.key, label: range.join("–") + " " + period.label, minutes };
}

// Cron 在 UTC 坐标上计算本地钟面，转回本地时跳过不存在的时刻，回拨时只取第一次。
function nextLocal(expression: string, after: number) {
  const now = new Date(after);
  const currentDate = after - now.getTimezoneOffset() * 60_000;
  const cron = CronExpressionParser.parse(expression, { tz: "UTC", currentDate });
  for (;;) {
    const wall = cron.next().toDate();
    const local = new Date(
      wall.getUTCFullYear(),
      wall.getUTCMonth(),
      wall.getUTCDate(),
      wall.getUTCHours(),
      wall.getUTCMinutes(),
    );
    if (local.getTime() > after && local.getTime() - local.getTimezoneOffset() * 60_000 === wall.getTime())
      return local.getTime();
  }
}

export function parseRule(input: string): Rule | undefined {
  const fields = input
    .trim()
    .toLowerCase()
    .replace(/\s*,\s*/g, ",")
    .split(/\s+/);
  if (fields.length < 2 || fields.length > 3) return;
  const [days, time, step] = fields;
  if (days === "every" && !step) {
    const period = interval(time);
    if (!period) return;
    const everyMs = period.minutes * 60_000;
    return { key: "every " + period.key, label: period.label, everyMs, next: (after) => after + everyMs };
  }
  const calendar = parseDays(days);
  const times = parseTimes(time, step);
  if (!calendar || !times) return;
  const hours = Map.groupBy(times.minutes, (minute) => Math.floor(minute / 60));
  const expressions = Array.from(
    hours,
    ([hour, values]) => `${values.map((value) => value % 60)} ${hour} * * ${calendar.days}`,
  );
  return {
    key: calendar.key + " " + times.key,
    label: calendar.label + " " + times.label,
    next: (after) => Math.min(...expressions.map((expression) => nextLocal(expression, after))),
  };
}
