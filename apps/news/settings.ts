import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isObject, parseTts, readNewsConfig, type Tts } from "./config.ts";
import { parseRetrieval, type Retrieval } from "./retrieval.ts";

type Settings = Retrieval & Pick<Tts, "enabled" | "voice" | "newOnly"> & {
  revision: string;
  overrides: string[];
};

function currentSettings() {
  const snapshot = readNewsConfig();
  const { tts, ...retrieval } = snapshot.config;
  const { enabled, voice, newOnly } = parseTts(tts, snapshot.path);
  const overrides = ["AOA_NEWS_SOURCE", "AOA_NEWS_TTS", "AOA_NEWS_VOICE", "AOA_NEWS_TTS_BACKFILL"].filter(
    (key) => key === "AOA_NEWS_VOICE" ? !!process.env[key] : process.env[key] !== undefined,
  );
  const settings: Settings = {
    revision: snapshot.revision,
    ...parseRetrieval(retrieval),
    enabled,
    voice,
    newOnly,
    overrides,
  };
  return { snapshot, settings };
}

export function readSettings(): { error: string } | Settings {
  try {
    return currentSettings().settings;
  } catch (error) {
    return { error: error instanceof Error ? error.message : "News 配置无效，请检查 config.json。" };
  }
}

export function saveSettings(args: Record<string, unknown>): string {
  const keys = ["revision", "engine", "sources", "agentReach", "enabled", "voice"];
  if (!isObject(args) || Object.keys(args).length !== keys.length || !keys.every((key) => Object.hasOwn(args, key)))
    throw new Error("News 设置参数无效，请刷新后重新填写。");
  const { snapshot, settings } = currentSettings();
  const stale = "News 配置已变更，请刷新后重新填写。";
  if (args.revision !== settings.revision) throw new Error(stale);
  const retrieval = parseRetrieval({ engine: args.engine, sources: args.sources, agentReach: args.agentReach });
  const { enabled, voice } = parseTts(
    { enabled: args.enabled, engine: "edge-tts", voice: args.voice, newOnly: settings.newOnly },
    snapshot.local,
  );
  const overlay = { ...snapshot.overlay };
  for (const key of ["engine", "sources", "agentReach"] as const) {
    if (JSON.stringify(retrieval[key]) !== JSON.stringify(settings[key])) overlay[key] = retrieval[key];
  }
  const tts = isObject(overlay.tts) ? { ...overlay.tts } : {};
  if (enabled !== settings.enabled) tts.enabled = enabled;
  if (voice !== settings.voice) tts.voice = voice;
  if (Object.keys(tts).length) overlay.tts = tts;

  if (JSON.stringify(overlay) !== JSON.stringify(snapshot.overlay)) {
    const tmp = snapshot.local + "." + randomUUID() + ".tmp";
    mkdirSync(dirname(snapshot.local), { recursive: true, mode: 0o700 });
    try {
      writeFileSync(tmp, JSON.stringify(overlay, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      if (readNewsConfig().revision !== snapshot.revision) throw new Error(stale);
      renameSync(tmp, snapshot.local);
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  return "News 设置已保存，重启后生效。" + (
    settings.overrides.length ? `环境变量 ${settings.overrides.join("、")} 仍会覆盖对应的设置。` : ""
  );
}
