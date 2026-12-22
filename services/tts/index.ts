import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export function synthesize(text: string, voice: string, signal: AbortSignal): Promise<Buffer>;
export function synthesize(
  text: string,
  voice: string,
  signal: AbortSignal,
  subtitlesDir: string,
): Promise<{ mp3: string; srt: string }>;
export async function synthesize(
  text: string,
  voice: string,
  signal: AbortSignal,
  subtitlesDir?: string,
): Promise<Buffer | { mp3: string; srt: string }> {
  signal.throwIfAborted();
  const env = { ...process.env, TELEGRAM_BOT_TOKEN: undefined };
  const args = ["--voice", voice];
  if (!subtitlesDir) {
    const { stdout } = await run("edge-tts", [...args, `--text=${text}`], {
      encoding: "buffer",
      signal,
      timeout: 15_000,
      killSignal: "SIGKILL",
      env,
    });
    if (!stdout.length) throw new Error("没有收到音频");
    return stdout;
  }
  const file = join(subtitlesDir, "speech.txt");
  const mp3 = join(subtitlesDir, "speech.mp3");
  const srt = join(subtitlesDir, "speech.srt");
  await writeFile(file, text, { mode: 0o600, signal });
  await run("uvx", ["edge-tts", ...args, "--file", file, "--write-media", mp3, "--write-subtitles", srt], {
    signal,
    timeout: 300_000,
    env,
  });
  signal.throwIfAborted();
  return { mp3, srt };
}
