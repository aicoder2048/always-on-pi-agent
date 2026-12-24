import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { appPath } from "../../runtime/app-api.ts";

type Stop = { price: number | null; reason: string; rule: string };
export type TradePlan = {
  entry: { price: number | null; condition: string; rule: string; far?: unknown } | null;
  stop: Stop | null;
  targets: { price: number; kind: string }[];
  rr: number | null;
  rr_verdict: "不做" | "可做" | "理想" | null;
  at_target: string | null;
  notes: string[];
};
/** dma_analyze.py --json 的 analysis，只列用到的字段。 */
export type Analysis = {
  label: string;
  date: string;
  close: number;
  change_pct: number;
  source: string;
  warning: string | null;
  regime: { name: string; clock60: { hour: string }; clock20: { hour: string } };
  lean: {
    label: "明显偏多" | "偏多" | "不明" | "偏空" | "明显偏空";
    flips: { line: string; price: number; toward: "多" | "空"; text: string }[];
    after: { days: number; label: string };
  };
  play: { text: string };
  trade_plan: { flat: TradePlan; holding: TradePlan };
  ma200: { available: false } | { available: true; value: number; distance_pct: number; stance: string; agrees: boolean };
  earnings: { available: false } | { available: true; next: string | null; days_to_next: number | null };
};

export type Request = { ticker: string; asof?: string };
export type Runner = (args: string[], signal: AbortSignal) => Promise<string>;

const script = fileURLToPath(new URL("workbench/.agents/skills/dual-moving-averages/scripts/dma_analyze.py", import.meta.url));

/** 代码会传给子进程，不合法就拒绝。首字符不能是 `-`，免得被当成选项。 */
export function parseTicker(raw: string) {
  const ticker = raw.trim().toUpperCase();
  if (!/^[A-Z0-9^][A-Z0-9.\-^=]{0,14}$/.test(ticker)) throw new Error(`股票代码不对：${raw.slice(0, 20)}`);
  return ticker;
}

export function parseDay(raw: string, now = Date.now()) {
  const time = /^\d{4}-\d\d-\d\d$/.test(raw) ? Date.parse(raw) : NaN;
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== raw || time > now)
    throw new Error(`日期应为过去的某天，写成 YYYY-MM-DD：${raw.slice(0, 20)}`);
  return raw;
}

export const pythonRunner: Runner = async (args, signal) => {
  try {
    const { stdout } = await promisify(execFile)("uv", ["run", "--quiet", "--script", script, ...args], {
      signal,
      encoding: "utf8",
      timeout: 120_000,
      maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, TELEGRAM_BOT_TOKEN: undefined, PYTHONDONTWRITEBYTECODE: "1" },
    });
    return stdout;
  } catch (error) {
    signal.throwIfAborted();
    const { stderr, killed, message } = error as Error & { stderr?: string; killed?: boolean };
    if (killed) throw new Error("分析超时了，稍后再试。");
    throw new Error(stderr?.trim().split("\n").at(-1)?.slice(0, 300) || message.slice(0, 300));
  }
};

export async function analyze({ ticker, asof }: Request, run: Runner, signal: AbortSignal): Promise<Analysis> {
  const env = appPath("wildgoose", ".env");
  // 着色插件是本机的私有文件，不一定有。手机上的结论不用它，换台电脑也一样。
  const args = [ticker, "--json", "--builtin-tones"];
  if (asof) args.push("--asof", asof);
  if (existsSync(env)) args.push("--env-file", resolve(env));
  return JSON.parse(await run(args, signal)).analysis;
}
