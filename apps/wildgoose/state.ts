import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { appPath } from "../../runtime/app-api.ts";
import type { Analysis } from "./analysis.ts";

type Reading = { date: string; close: number; name: string; lean: string };
/** `previous` 是上一个交易日的判断，用来说明有没有变。 */
type Seen = Reading & { previous?: Reading };
export type State = {
  watchlist: string[];
  /** 每个交易日收盘后自动看一遍自选股。 */
  daily: boolean;
  /** 已经看过的最近一个交易日。 */
  lastDaily?: string;
  seen: Record<string, Seen>;
};

const limit = 30;
const path = () => appPath("wildgoose", "state.json");

export function load(): State {
  const file = path();
  const initial: State = { watchlist: ["NVDA", "TSLA", "AAPL", "GOOGL"], daily: false, seen: {} };
  if (!existsSync(file)) return initial;
  try {
    const state = { ...initial, ...JSON.parse(readFileSync(file, "utf8")) };
    if (!Array.isArray(state.watchlist)) throw new Error("watchlist 应为数组");
    return state;
  } catch (cause) {
    throw new Error(`${file} 读不出来，请修正或删除它。`, { cause });
  }
}

export function update(change: (state: State) => void) {
  const state = load();
  change(state);
  const file = path();
  const tmp = `${file}.${randomUUID()}.tmp`;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
  return state;
}

export function add(ticker: string) {
  const { watchlist } = load();
  if (watchlist.includes(ticker)) return `${ticker} 已在自选股里。`;
  if (watchlist.length >= limit) return `自选股最多 ${limit} 只，先移出一只。`;
  update((state) => void state.watchlist.push(ticker));
  return `已把 ${ticker} 加入自选股。`;
}

export function remove(ticker: string) {
  if (!load().watchlist.includes(ticker)) return `${ticker} 不在自选股里。`;
  update((state) => {
    state.watchlist = state.watchlist.filter((item) => item !== ticker);
    delete state.seen[ticker];
  });
  return `已把 ${ticker} 移出自选股。`;
}

/** 记下自选股的最新判断。更早的数据不覆盖更新的。 */
export function record(ticker: string, { date, close, regime, lean }: Analysis) {
  const { watchlist, seen } = load();
  const old = seen[ticker];
  if (!watchlist.includes(ticker) || (old && old.date > date)) return old;
  const { previous, ...last } = old ?? {};
  const next: Seen = { date, close, name: regime.name, lean: lean.label, previous: old && old.date < date ? (last as Reading) : previous };
  update((state) => void (state.seen[ticker] = next));
  return next;
}

const newYork = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York", weekday: "short", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

/** 最近一个已经收盘的工作日。按纽约时间 16:30 算，等数据源出齐。不认识节假日。 */
export function closedDay(now: number) {
  for (let back = 0; ; back++) {
    const parts = Object.fromEntries(newYork.formatToParts(now - back * 86_400_000).map(({ type, value }) => [type, value]));
    const closed = back > 0 || `${parts.hour}:${parts.minute}` >= "16:30";
    if (closed && !["Sat", "Sun"].includes(parts.weekday)) return `${parts.year}-${parts.month}-${parts.day}`;
  }
}
