import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { App } from "./capabilities.ts";

const requireModule = createRequire(import.meta.url);
type Installed = { id: string; enabled: boolean; requiresSessions?: boolean; allow: string[] };
const installations: Installed[] = JSON.parse(
  readFileSync(new URL("../apps/installed.json", import.meta.url), "utf8"),
);

export function configured(entry: Installed) {
  const flag = "AOA_" + entry.id.toUpperCase();
  const byDefault = entry.enabled && (!entry.requiresSessions || process.env.AOA_SESSIONS === "on");
  const mode = process.env[flag] || (byDefault ? "on" : "off");
  if (!["on", "off"].includes(mode)) throw new Error(flag + " 只能设置为 on 或 off。");
  return mode === "on";
}

export function installed() {
  const ids = new Set<string>();
  return installations.map((entry) => {
    if (!/^[a-z][a-z0-9_]*$/.test(entry.id) || ids.has(entry.id))
      throw new Error("应用标识无效或重复 " + entry.id);
    ids.add(entry.id);
    const path = fileURLToPath(new URL(`../apps/${entry.id}/index.ts`, import.meta.url));
    const available = existsSync(path);
    return { ...entry, path, available, active: configured(entry) && available };
  });
}

export function enabled(id: string) {
  return installed().some((entry) => entry.id === id && entry.active);
}

export function loadApp(id: "words"): typeof import("../apps/words/index.ts") | undefined;
export function loadApp(id: "news"): typeof import("../apps/news/index.ts") | undefined;
export function loadApp(id: string): App | undefined;
export function loadApp(id: string): unknown {
  const entry = installed().find((entry) => entry.id === id && entry.active);
  if (!entry) return;
  const app = requireModule(entry.path) as App;
  if (app.id !== id || !Number.isSafeInteger(app.version) || app.version < 1)
    throw new Error("应用标识或数据版本不匹配 " + id);
  for (const capability of app.capabilities)
    if (!entry.allow.includes(capability)) throw new Error(id + " 未获准使用 " + capability);
  return app;
}
