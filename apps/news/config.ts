import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { appPath } from "../../runtime/capabilities.ts";

export type Tts = { enabled: boolean; engine: "edge-tts"; voice: string; newOnly: boolean };

type Config = Record<string, unknown>;
const keys = ["engine", "sources", "agentReach", "tts"];
export const isObject = (value: unknown): value is Config =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function read(path: string) {
  try {
    const raw = readFileSync(path);
    const value: unknown = JSON.parse(raw.toString("utf8"));
    if (!isObject(value) || Object.keys(value).some((key) => !keys.includes(key))) throw new Error();
    return { config: value, hash: createHash("sha256").update(raw).digest("hex") };
  } catch {
    throw new Error(`请检查 ${path}，News 配置文件无效。`);
  }
}

export function readNewsConfig() {
  const defaults = "apps/news/config.json";
  const local = appPath("news", "config.json");
  const base = read(defaults);
  const file = existsSync(local) ? read(local) : undefined;
  const overlay = file?.config ?? {};
  const config = { ...base.config, ...overlay };
  if (isObject(base.config.tts) && isObject(overlay.tts)) config.tts = { ...base.config.tts, ...overlay.tts };
  const revision = createHash("sha256").update(base.hash + ":" + (file?.hash ?? "")).digest("hex");
  return { config, path: file ? local : defaults, local, overlay, revision };
}

export function parseTts(value: unknown, path: string, env: NodeJS.ProcessEnv = {}): Tts {
  if (
    !isObject(value) ||
    Object.keys(value).some((key) => !["enabled", "engine", "voice", "newOnly"].includes(key))
  )
    throw new Error(`请检查 ${path}，News 的 tts 配置无效。`);
  const enabled = env.AOA_NEWS_TTS === undefined ? value.enabled : env.AOA_NEWS_TTS === "on";
  const voice = env.AOA_NEWS_VOICE || value.voice;
  const newOnly =
    env.AOA_NEWS_TTS_BACKFILL === undefined ? value.newOnly : env.AOA_NEWS_TTS_BACKFILL !== "on";
  if (
    typeof enabled !== "boolean" ||
    value.engine !== "edge-tts" ||
    typeof voice !== "string" ||
    voice.length > 100 ||
    !/^[a-z]{2,3}-[A-Z]{2}-(?:[a-z]+-)?[A-Z][A-Za-z0-9]*Neural$/.test(voice) ||
    typeof newOnly !== "boolean"
  )
    throw new Error(
      `请检查 ${path} 的 tts 设置及语音环境变量。enabled 和 newOnly 填布尔值，engine 选 edge-tts，voice 填 Edge Neural 音色名。`,
    );
  return { enabled, engine: "edge-tts", voice, newOnly };
}

export function loadTts(env: NodeJS.ProcessEnv): Tts {
  const { config, path } = readNewsConfig();
  return parseTts(config.tts, path, env);
}
