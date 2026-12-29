import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { StopError } from "../../sources.ts";

type Hit = { title: string; text: string; url: string; origin?: string; at: number | null };
const run = promisify(execFile);

function publicUrl(value: string | null | undefined) {
  if (!value || value.length > 1024 || !/^https?:\/\/[^\s\\]+$/i.test(value)) return;
  if (!URL.canParse(value)) return;
  const link = new URL(value);
  const host = link.hostname.replace(/\.$/, "");
  if (
    link.username ||
    link.password ||
    link.port ||
    isIP(host) ||
    !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*$/i.test(host) ||
    /\.(?:localhost|local|localdomain|internal|intranet|private|lan|corp|home|arpa|onion|test|invalid|example)$/i.test(
      host,
    )
  )
    return;
  link.hostname = host;
  link.hash = "";
  return link.href;
}

function row(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
  return value as Record<string, unknown>;
}

function field(value: unknown) {
  if (value !== undefined && value !== null && typeof value !== "string") throw new Error();
  return value as string | null | undefined;
}

function publication(value: ReturnType<typeof field>) {
  if (value == null || !value.trim() || value === "N/A") return null;
  const stamp = value.trim();
  if (!/^\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?)?$/i.test(stamp))
    throw new Error();
  const utc = stamp.length === 10 || /(?:Z|[+-]\d\d:\d\d)$/i.test(stamp) ? stamp : stamp + "Z";
  const at = Math.floor(Date.parse(utc.replace(" ", "T")) / 1000);
  if (!Number.isSafeInteger(at)) throw new Error();
  return at;
}

function limited(body: unknown) {
  if (typeof body !== "string") return false;
  try {
    const data = JSON.parse(body);
    return data?.ok === false && data.error?.code === "RATE_LIMITED";
  } catch {
    return false;
  }
}

function results(body: string, end: number): Hit[] {
  if (limited(body)) throw new StopError("Exa 暂时限流，请稍后再试。");
  try {
    const data = row(JSON.parse(body));
    if (data.ok !== true || !Array.isArray(data.items)) throw new Error();
    const hits: Hit[] = [];
    for (const value of data.items.slice(0, 8)) {
      const item = row(value);
      const url = publicUrl(field(item.url));
      const title = field(item.title)?.trim().slice(0, 1000);
      const text = field(item.text)?.trim().slice(0, 6400) ?? "";
      const at = publication(field(item.published_at));
      if (!url || (at !== null && (at < end - 30 * 86400 || at > end))) continue;
      hits.push({ title: title || url, text, url, at });
    }
    return hits;
  } catch {
    throw new Error("Agent Reach 返回格式错误。");
  }
}

export async function agentReach(term: string, end: number, signal: AbortSignal): Promise<Hit[]> {
  signal.throwIfAborted();
  term = term.trim();
  if (!term || term.length > 300 || /[\p{Cc}\p{Cf}]/u.test(term) || !Number.isSafeInteger(end))
    throw new Error("Agent Reach 检索参数无效。");
  const dir = await mkdtemp(join(await realpath(tmpdir()), "news-agent-reach-"));
  try {
    signal.throwIfAborted();
    const { stdout } = await run(
      "agent-reach",
      ["web", "search", "--backend", "exa", "--limit", "8", "--timeout", "12", "--", term],
      {
        cwd: dir,
        signal,
        timeout: 15_000,
        killSignal: "SIGKILL",
        maxBuffer: 512 * 1024,
        env: {
          PATH: (process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin")
            .split(delimiter)
            .filter(isAbsolute)
            .join(delimiter),
          HOME: dir,
          TMPDIR: dir,
          XDG_CONFIG_HOME: dir,
          XDG_CACHE_HOME: dir,
          XDG_DATA_HOME: dir,
          PYTHONNOUSERSITE: "1",
          PYTHONDONTWRITEBYTECODE: "1",
          PYTHONUTF8: "1",
          CI: "1",
        },
      },
    ).catch((error) => {
      signal.throwIfAborted();
      if (limited(error.stdout)) throw new StopError("Exa 暂时限流，请稍后再试。");
      throw new Error("Agent Reach 检索失败，请检查本地 CLI 和公开网页搜索服务。");
    });
    signal.throwIfAborted();
    return results(stdout, end);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
