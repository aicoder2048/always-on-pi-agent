import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { absolutePath } from "../../env.ts";
import { parseHeat } from "../../heat.ts";
import { StopError, type Hit } from "../../sources.ts";

const run = promisify(execFile);
const fields = "%(.{id,title,description,timestamp,like_count,comment_count})j";

/** 和原版 last30days 一样用 yt-dlp 搜索，不登录，不读浏览器，不下载视频。每个视频要单独取一次日期，约十几秒。 */
export async function youtube(term: string, end: number, signal: AbortSignal, days = 30): Promise<Hit[]> {
  signal.throwIfAborted();
  const dir = await mkdtemp(join(await realpath(tmpdir()), "news-youtube-"));
  let stdout = "";
  try {
    const args = ["--ignore-config", "--no-cookies-from-browser", "--no-cache-dir", "--no-warnings", "--skip-download"];
    ({ stdout } = await run(
      "yt-dlp",
      [...args, "--ignore-no-formats-error", "--print", fields, "ytsearch8:" + term],
      {
        cwd: dir,
        signal,
        timeout: 45_000,
        killSignal: "SIGKILL",
        maxBuffer: 512 * 1024,
        env: { PATH: absolutePath(), HOME: dir, TMPDIR: dir, PYTHONUTF8: "1" },
      },
    ));
  } catch (error) {
    signal.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw new StopError("没有安装 yt-dlp，请运行 brew install yt-dlp。");
    // 个别视频看不了时，yt-dlp 也算失败，已经查到的照用。
    stdout = String((error as { stdout?: unknown }).stdout ?? "");
    if (!stdout.trim()) throw new StopError("YouTube 检索失败，可能是限流或超时。");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  return stdout.split("\n").flatMap((line) => {
    let item;
    try {
      item = JSON.parse(line);
    } catch {
      return [];
    }
    const at = item?.timestamp;
    if (!/^[\w-]{6,20}$/.test(item?.id) || !Number.isSafeInteger(at) || at < end - days * 86_400 || at > end) return [];
    return [
      {
        title: item.title,
        text: item.description,
        url: "https://www.youtube.com/watch?v=" + item.id,
        at,
        heat: parseHeat({ likes: item.like_count, comments: item.comment_count }),
      },
    ];
  });
}
