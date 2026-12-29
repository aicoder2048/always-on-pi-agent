import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { absolutePath } from "../../env.ts";
import { parseHeat } from "../../heat.ts";
import { StopError, type Hit, type SiteName } from "../../sources.ts";

const run = promisify(execFile);
/** Agent Reach 里的渠道名。 */
const channels = { reddit: "reddit", x: "twitter", xiaohongshu: "xiaohongshu" } as const;

type Item = { title?: unknown; text?: unknown; url?: unknown; published_at?: unknown; raw?: Record<string, unknown> };

/** `1.2万`、`3k` 这类写法换成数字。 */
export function count(value: unknown) {
  if (typeof value === "number") return value;
  const [, n, unit = ""] = /^([\d,.]+)\s*(万|k|m)?\+?$/i.exec(String(value ?? "").trim()) ?? [];
  if (!n) return undefined;
  const scale = { "": 1, 万: 1e4, k: 1e3, m: 1e6 }[unit.toLowerCase()]!;
  return Math.round(Number(n.replaceAll(",", "")) * scale);
}

/** 小红书只给日期，而且是东八区的。其余写明时区。 */
function time(source: SiteName, value: unknown) {
  if (typeof value !== "string" || !value.trim()) return null;
  const day = /^\d{4}-\d\d-\d\d$/.test(value);
  const at = Math.floor(Date.parse(day && source === "xiaohongshu" ? value + "T00:00:00+08:00" : value) / 1000);
  return Number.isSafeInteger(at) ? at : null;
}

const heats = {
  reddit: (raw) => ({ points: count(raw.score), comments: count(raw.comments) }),
  x: (raw) => ({ likes: count(raw.likes), replies: count(raw.replies) }),
  xiaohongshu: (raw) => ({ likes: count(raw.likes) }),
} satisfies Record<SiteName, (raw: Record<string, unknown>) => object>;

type Failure = { code?: string; message?: string };
function failure(source: SiteName, { code, message = "" }: Failure = {}) {
  const name = channels[source];
  // 没装渠道时，浏览器起不来，Agent Reach 只说缺少浏览器会话。
  if (code === "NEED_SETUP" || /browser session/i.test(message)) return `还没装好，请在终端运行 agent-reach add ${name}，再运行 agent-reach login ${name}。`;
  if (/network security/i.test(message)) return "网站拦截了来自本机网络的请求，和登录无关，请过一阵再试。";
  if (code === "NEED_LOGIN") return `还没登录，请在终端运行 agent-reach login ${name}。`;
  if (code === "RATE_LIMITED") return "暂时限流，请稍后再试。";
  if (code === "PLATFORM_BLOCKED") return `网站要求验证，请在终端运行 agent-reach login ${name} 处理。`;
}

type Reply = { ok?: boolean; items?: Item[]; error?: Failure; result?: Record<string, unknown>; data?: Record<string, unknown> };

/** 登录状态存在主目录，所以保留 HOME，其余环境变量不传。命令失败时也会在标准输出写明原因。 */
async function call(command: string, args: string[], signal: AbortSignal, timeout: number, env = {}): Promise<Reply> {
  let body: unknown;
  try {
    ({ stdout: body } = await run(command, args, {
      signal,
      timeout,
      killSignal: "SIGKILL",
      maxBuffer: 2 * 1024 * 1024,
      env: { PATH: absolutePath(), HOME: homedir(), PYTHONUTF8: "1", CI: "1", ...env },
    }));
  } catch (error) {
    signal.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new StopError(`没有安装 ${command}。`);
    body = (error as { stdout?: unknown }).stdout;
  }
  signal.throwIfAborted();
  try {
    return JSON.parse(String(body)) ?? {};
  } catch {
    return {};
  }
}

/**
 * X 的结果里夹着提示卡片时，opencli 会把整页推文都丢掉（jackwener/opencli#3142）。
 * 这时直接向它要已经读到的推文。它修好后不会再走到这里，可以删掉。
 */
async function partialTweets(term: string, signal: AbortSignal): Promise<Item[]> {
  const { result } = await call("agent-reach", ["browser", "status"], signal, 15_000);
  const profile = result?.opencli_context;
  if (typeof profile !== "string" || !profile) return [];
  const args = ["twitter", "search", "--limit", "8", "--coverage", "true", "-f", "json", "--", term];
  const { ok, data } = await call("opencli", args, signal, 45_000, { OPENCLI_PROFILE: profile, OPENCLI_WINDOW: "background" });
  if (ok !== true || !Array.isArray(data?.posts)) return [];
  return data.posts.map((post) => ({ text: post.text, url: post.url, published_at: post.created_at, raw: post }));
}

/** 几个网站共用一个浏览器，排队使用。 */
let turn: Promise<unknown> = Promise.resolve();

/** 用你在 Agent Reach 专用浏览器里的登录搜索，只读。 */
export function siteSearch(source: SiteName, term: string, end: number, signal: AbortSignal, days = 30): Promise<Hit[]> {
  const mine = turn.then(() => search(source, term, end, signal, days));
  turn = mine.catch(() => {});
  return mine;
}

async function search(source: SiteName, term: string, end: number, signal: AbortSignal, days: number): Promise<Hit[]> {
  signal.throwIfAborted();
  // 浏览器冷启动要四十多秒。
  const args = [channels[source], "search", "--backend", "opencli", "--limit", "8", "--timeout", "90", "--", term];
  let { ok, items, error } = await call("agent-reach", args, signal, 100_000);
  if (source === "x" && ok !== true && /incomplete or unrecognized timeline/i.test(error?.message ?? "")) {
    items = await partialTweets(term, signal);
    ok = items.length > 0;
  }
  if (ok !== true || !Array.isArray(items)) throw new StopError(failure(source, error) ?? "检索失败。");
  return items.flatMap(({ title, text, url, published_at, raw = {} }) => {
    if (typeof url !== "string" || !url) return [];
    const at = time(source, published_at);
    if (at !== null && (at < end - days * 86_400 || at > end)) return [];
    const words = text || raw.selftext || "";
    return [{ title: title || String(words).slice(0, 80), text: words, url, at, heat: parseHeat(heats[source](raw)) }];
  });
}
