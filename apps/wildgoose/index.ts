import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { clean, type AppApi, type AppHost, type AppQueue, type AppRuntime } from "../../runtime/app-api.ts";
import { analyze, parseDay, parseTicker, pythonRunner, type Request, type Runner } from "./analysis.ts";
import { jobs } from "./database/jobs.ts";
import { caution, reportText, watchLine } from "./report.ts";
import { add, closedDay, load, record, remove, update } from "./state.ts";
import { receiver } from "./telegram.ts";

let run: Runner = pythonRunner;

async function look(request: Request, signal: AbortSignal) {
  const result = await analyze(request, run, signal);
  if (!request.asof) record(request.ticker, result);
  return result;
}

/** 把自选股看一遍，三只一起做。一只没看成不影响其他。全都没看成才算失败。 */
async function scan(day: string, signal: AbortSignal) {
  const { watchlist } = load();
  const lines = new Map<string, string>();
  const problems: string[] = [];
  let latest = "";
  let compared = false;
  const waiting = [...watchlist];
  async function work() {
    for (let ticker = waiting.shift(); ticker; ticker = waiting.shift()) {
      try {
        const result = await analyze({ ticker }, run, signal);
        if (result.date > latest) latest = result.date;
        const seen = record(ticker, result);
        compared ||= !!seen?.previous;
        lines.set(ticker, watchLine(ticker, seen));
      } catch (error) {
        signal.throwIfAborted();
        problems.push((error as Error).message);
        lines.set(ticker, `❌ ${ticker} 没看成：${(error as Error).message}`);
      }
    }
  }
  await Promise.all([work(), work(), work()]);
  if (watchlist.length && problems.length === watchlist.length) throw new Error(problems[0]);
  const ordered = watchlist.map((ticker) => lines.get(ticker)!);
  const changed = ordered.filter((line) => line.startsWith("🔔")).length;
  return [
    `🪿 自选股 · 数据到 ${latest || "未知"}`,
    day && latest < day ? "今天没有新的收盘数据，可能休市。" : "",
    changed ? `${changed} 只的判断和上一个交易日不同` : compared ? "判断都没变" : "第一次看，下个交易日起会标出变化",
    "",
    ...ordered,
    "",
    caution,
  ].filter((line, i) => line || i > 2).join("\n");
}

export const tasks = {
  analyze: async (text: string, signal: AbortSignal) => reportText(await look(JSON.parse(text), signal)),
  scan,
  daily: scan,
};
export const jobLabels = { analyze: "归雁 → 看一只股票", scan: "归雁 → 看自选股", daily: "定时器 → 归雁收盘播报" };
/** 只读行情，重做没有坏处。 */
export const queue: AppQueue = {
  resume: ["analyze", "scan", "daily"],
  limit: 3,
  lane: (kind, text) => (kind === "analyze" ? text : "自选股"),
};
export const tools = { wildgoose_analyze: "用归雁的双均线规则看一只股票的趋势、打法和关键价位。" };

export function preflight() {
  const found = (process.env.PATH ?? "").split(delimiter).some((dir) => {
    try {
      accessSync(join(dir, "uv"), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
  if (!found) throw new Error("缺少命令 uv。安装见 https://docs.astral.sh/uv/");
}

function submitOnce(api: AppApi, kind: "analyze" | "scan", text: string, what: string) {
  const same = api.queue().find((job) => job.kind === kind && job.text === text);
  if (same) return { body: `${what} 已经在看了，任务 #${same.id}。` };
  const job = api.submit(kind, text);
  return { job, body: `⏳ 正在看 ${what}，任务 #${job}` };
}

export function start({ api, db, double }: AppHost<"wildgoose">): AppRuntime {
  run = (double as Runner | undefined) ?? pythonRunner;
  let next = 0;

  function overview() {
    const { watchlist, seen, daily } = load();
    return [
      `🪿 归雁 · 自选股 ${watchlist.length} 只`,
      ...watchlist.map((ticker) => watchLine(ticker, seen[ticker])),
      "",
      `收盘播报　${daily ? "已开启，每个交易日美东 16:30 后" : "已关闭"}`,
      "看其他股票，在命令后面写代码，例如 wildgoose AMD。",
    ].join("\n");
  }

  /** 终端和 Telegram 共用。 */
  function command(input: string, prefix: string): { body: string; job?: number } | undefined {
    const [word, value, ...rest] = input.trim().split(/\s+/);
    if (!word || rest.length) return;
    // 全大写的 ALL、ADD 是股票代码。手机键盘会把首字母变大写，所以 All 仍算命令。
    const verb = word.length > 1 && word === word.toUpperCase() ? "" : word.toLowerCase();
    try {
      if (verb === "all") {
        if (value) return;
        return load().watchlist.length ? submitOnce(api, "scan", "", "自选股") : { body: `自选股是空的，用 ${prefix} add NVDA 加一只。` };
      }
      if (verb === "add" || verb === "remove") {
        if (!value) return { body: `用法 ${prefix} ${verb} NVDA` };
        return { body: (verb === "add" ? add : remove)(parseTicker(value)) };
      }
      if (verb === "daily") {
        if (value !== "on" && value !== "off") return { body: `用法 ${prefix} daily on 或 ${prefix} daily off` };
        // 从下一次收盘开始播，不补开启之前的。
        update((state) => Object.assign(state, { daily: value === "on", lastDaily: closedDay(Date.now()) }));
        return { body: value === "on" ? "已开启收盘播报，从下一次收盘开始。" : "已关闭收盘播报。" };
      }
      const request: Request = { ticker: parseTicker(word), ...(value && { asof: parseDay(value) }) };
      return submitOnce(api, "analyze", JSON.stringify(request), [request.ticker, request.asof].filter(Boolean).join(" "));
    } catch (error) {
      return { body: (error as Error).message };
    }
  }

  return {
    poll() {
      const now = Date.now();
      if (now < next) return;
      next = now + 30_000;
      const { daily, lastDaily, watchlist } = load();
      const day = closedDay(now);
      if (!daily || lastDaily === day || !watchlist.length) return;
      update((state) => void (state.lastDaily = day));
      api.submit("daily", day);
    },
    prompt: () =>
      `对方问某只美股或 ETF 的趋势、均线、能不能买卖时，用 wildgoose_analyze 查，不要凭记忆回答行情。只转述工具给出的判断和价位，不自己编数字，也不替对方决定买卖，并说明这不是投资建议。对方的自选股　${load().watchlist.join("、") || "无"}。改自选股请对方用 wildgoose 命令。`,
    tools: () => [
      defineTool({
        name: "wildgoose_analyze",
        label: "双均线分析",
        description: "取一只股票或 ETF 的日线，按双均线规则给出趋势、打法、进出场价位。只读，约十秒。",
        parameters: Type.Object(
          {
            ticker: Type.String({ description: "股票代码，如 NVDA" }),
            asof: Type.Optional(Type.String({ description: "回放过去某天，YYYY-MM-DD。看最新的不填" })),
          },
          { additionalProperties: false },
        ),
        async execute(_, { ticker, asof }, signal) {
          const request: Request = { ticker: parseTicker(ticker), ...(asof && { asof: parseDay(asof) }) };
          const result = await look(request, signal ?? new AbortController().signal);
          return { content: [{ type: "text", text: reportText(result) }], details: {} };
        },
      }),
    ],
    stats: overview,
    summary() {
      const { watchlist, daily } = load();
      return {
        text: `自选股 ${watchlist.length} 只 · 收盘播报${daily ? "已开启" : "已关闭"}`,
        shortcuts: ["/aoa:wildgoose", "/aoa:wildgoose all"],
        timers: { active: Number(daily), paused: 0 },
      };
    },
    timers: () => [{ label: "归雁 · 收盘播报", text: load().daily ? "每个交易日美东 16:30 后" : "已关闭" }],
    permissions: () => [
      { label: "行情", text: "只读。先用 Polygon，没有 key 或失败时用 yfinance" },
      { label: "交易", text: "不能下单，只给分析" },
    ],
    usage: ["NVDA", "NVDA 2024-04-19", "all", "add NVDA", "remove NVDA", "daily on", "daily off"],
    command: (args) => command(args, "/aoa:wildgoose")?.body,
    mail: {
      describe: ({ body }) => ({ text: clean(body).split("\n")[0], tone: "accent" }),
      card: ({ job_id, body }) => ({ title: `归雁 · 任务 #${job_id}`, rows: [{ text: clean(body) }] }),
    },
    telegram: receiver({ jobs: jobs(db), overview, command }),
  };
}
