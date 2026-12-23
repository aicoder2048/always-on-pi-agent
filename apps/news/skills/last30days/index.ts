import { execFile } from "node:child_process";
import { delimiter, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parseHeat, type Heat } from "../../heat.ts";
import type { SourceName } from "../../sources.ts";

type Hit = { title: string; text: string; url: string; origin?: string; at: number; heat: Heat | null };

const run = promisify(execFile);
const directory = fileURLToPath(new URL(".", import.meta.url));
const script = fileURLToPath(new URL("./search.py", import.meta.url));

export async function last30days(
  name: SourceName,
  term: string,
  end: number,
  signal: AbortSignal,
  days = 30,
): Promise<Hit[]> {
  try {
    signal.throwIfAborted();
    if (!Number.isSafeInteger(end)) throw new Error();
    const { stdout } = await run("python3", ["-I", "-S", "-B", script, name, term, String(end), String(days)], {
      cwd: directory,
      env: {
        PATH: (process.env.PATH ?? "/usr/bin:/bin").split(delimiter).filter(isAbsolute).join(delimiter),
      },
      signal,
      timeout: 15_000,
      killSignal: "SIGKILL",
      maxBuffer: 512 * 1024,
      encoding: "utf8",
    });
    const result: unknown = JSON.parse(stdout);
    if (!Array.isArray(result) || result.length > (days === 30 ? 8 : 20)) throw new Error();
    return result.map((hit) => {
      if (
        !hit ||
        typeof hit !== "object" ||
        typeof hit.title !== "string" ||
        typeof hit.text !== "string" ||
        typeof hit.url !== "string" ||
        !Number.isSafeInteger(hit.at) ||
        (hit.origin !== undefined && typeof hit.origin !== "string")
      )
        throw new Error();
      return { title: hit.title, text: hit.text, url: hit.url, at: hit.at, origin: hit.origin, heat: parseHeat(hit.heat) };
    });
  } catch {
    throw new Error("last30days 数据源查询失败");
  }
}
