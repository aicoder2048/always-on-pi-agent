import { synthesize } from "../../../services/tts/index.ts";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, lstatSync } from "node:fs";
import { join } from "node:path";
import type { Block, Cue } from "./report-page.ts";
export interface SrtCue {
  start: number;
  end: number;
  text: string;
}

function seconds(stamp: string): number {
  const m = /(\d+):(\d+):(\d+)[,.](\d+)/.exec(stamp);
  return m ? Math.round((+m[1] * 3600 + +m[2] * 60 + +m[3]) * 1000 + +m[4]) / 1000 : NaN;
}

export function parseSrt(srt: string): SrtCue[] {
  const cues: SrtCue[] = [];
  for (const chunk of srt.replace(/\r/g, "").split(/\n\s*\n/)) {
    const lines = chunk
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const i = lines.findIndex((l) => l.includes("-->"));
    if (i < 0) continue;
    const [a, b] = lines[i].split("-->");
    const start = seconds(a);
    const end = seconds(b);
    if (Number.isNaN(start) || Number.isNaN(end)) continue;
    cues.push({ start, end, text: lines.slice(i + 1).join("") });
  }
  return cues;
}

function norm(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

export function mapCues(blocks: Block[], cues: SrtCue[]): Cue[] {
  const texts = blocks.map((b) => norm(b.text));
  let bi = 0;
  let off = 0;
  return cues.map((cue) => {
    const n = norm(cue.text);
    for (let j = bi; n && j < Math.min(texts.length, bi + 4); j++) {
      const at = texts[j].indexOf(n, j === bi ? off : 0);
      if (at >= 0) {
        bi = j;
        off = at + n.length;
        break;
      }
    }
    return { start: cue.start, end: cue.end, k: blocks[bi]?.k ?? 0 };
  });
}

export function speechText(blocks: Block[]): string {
  return blocks.map((b) => b.text).join("\n") + "\n";
}

export function audioFor(dir: string, id: number, blocks: Block[]) {
  const base = join(dir, "audio", String(id));
  try {
    const media = lstatSync(base + ".mp3", { throwIfNoEntry: false });
    if (!media?.isFile() || media.size < 1000 || !lstatSync(base + ".srt").isFile()) return;
    const cues = parseSrt(readFileSync(base + ".srt", "utf8"));
    if (cues.length) return { src: `audio/${id}.mp3`, cues: mapCues(blocks, cues) };
  } catch {
    return undefined;
  }
}

export async function narrate(
  dir: string,
  id: number,
  voice: string,
  signal: AbortSignal,
  blocks: Block[],
): Promise<void> {
  signal.throwIfAborted();
  const text = speechText(blocks);
  if (!text.trim()) throw new Error("Report has no speakable text");
  const root = join(dir, "audio");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const base = join(root, String(id));
  const tmp = mkdtempSync(join(root, `.${id}-`));
  try {
    const { mp3, srt } = await synthesize(text, voice, signal, tmp);
    if (lstatSync(mp3).size < 1000 || !parseSrt(readFileSync(srt, "utf8")).length) {
      throw new Error("Incomplete Edge TTS recording");
    }
    chmodSync(mp3, 0o600);
    chmodSync(srt, 0o600);
    renameSync(srt, base + ".srt");
    renameSync(mp3, base + ".mp3");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
