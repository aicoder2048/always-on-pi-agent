import { appPath } from "../../runtime/capabilities.ts";
import { synthesize } from "../../services/tts/index.ts";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
const voice = "en-US-JennyNeural";

export async function pronounce(word: string, signal: AbortSignal, onPlaying: () => void): Promise<void> {
  signal.throwIfAborted();
  const key = createHash("sha256")
    .update(voice + "\0" + word)
    .digest("hex");
  const directory = appPath("words", "audio");
  const file = appPath("words", `audio/${key}.mp3`);
  const options = { signal, timeout: 15_000, killSignal: "SIGKILL" as const };
  let temp: string | undefined;
  let stage: "synthesize" | "cache" | "play" = "cache";
  try {
    const cached = await stat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!cached?.size) {
      stage = "synthesize";
      const stdout = await synthesize(word, voice, signal);
      signal.throwIfAborted();
      stage = "cache";
      await mkdir(directory, { recursive: true, mode: 0o700 });
      temp = `${directory}/${randomUUID()}.mp3`;
      await writeFile(temp, stdout, { mode: 0o600, signal });
    }
    signal.throwIfAborted();
    stage = "play";
    onPlaying();
    await run("afplay", [temp ?? file], options);
    stage = "cache";
    if (temp) await rename(temp, file);
  } catch (error) {
    signal.throwIfAborted();
    const { code, path } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" && path === "edge-tts") throw new Error("请安装语音工具：uv tool install edge-tts");
    if (code === "ENOENT" && path === "afplay") throw new Error("找不到 macOS 播放器 afplay");
    if (stage === "cache") throw new Error("请检查 context/apps/words/audio 的读写权限");
    if (stage === "play") throw new Error("播放失败，请检查音频输出");
    throw new Error("Edge TTS 朗读失败，请检查网络后重试");
  } finally {
    if (temp) await rm(temp, { force: true });
  }
}
