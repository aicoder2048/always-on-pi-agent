import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { AppManifest, AppModule } from "./app-api.ts";

const requireModule = createRequire(import.meta.url);
type Installed = { id: string; enabled: boolean; allow: string[] };
const installations: Installed[] = JSON.parse(
  readFileSync(new URL("../apps/installed.json", import.meta.url), "utf8"),
);

export function configured(entry: Installed) {
  const flag = "AOA_" + entry.id.toUpperCase();
  const mode = process.env[flag] || (entry.enabled ? "on" : "off");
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

/** 应用的静态信息。停用时也能读，不执行应用代码。 */
export function readManifest(id: string): AppManifest {
  const path = `apps/${id}/app.json`;
  const url = new URL("../" + path, import.meta.url);
  if (!existsSync(url)) throw new Error("缺少 " + path);
  let value: Partial<AppManifest> | null;
  try {
    value = JSON.parse(readFileSync(url, "utf8"));
  } catch (cause) {
    throw new Error(path + " 不是有效的 JSON", { cause });
  }
  const { name, version, capabilities, channels, remoteTools } = value ?? {};
  const strings = (list: unknown) => Array.isArray(list) && list.every((item) => typeof item === "string");
  const wrong = [
    value?.id !== id && `id 应为 ${id}`,
    (typeof name !== "string" || !name.trim()) && "name 应为显示名称",
    !(Number.isSafeInteger(version) && version! >= 1) && "version 应为正整数",
    !strings(capabilities) && "capabilities 应为字符串数组",
    !strings(channels) && "channels 应为字符串数组",
    remoteTools !== undefined && !strings(remoteTools) && "remoteTools 应为字符串数组",
  ].filter(Boolean);
  if (wrong.length) throw new Error(`${path} 有误，${wrong.join("，")}`);
  return { id, name: name!, version: version!, capabilities: capabilities!, channels: channels!, ...(remoteTools && { remoteTools }) };
}

/** 应用的显示名称。清单读不出来时用标识。 */
export function appName(id: string) {
  try {
    return readManifest(id).name;
  } catch {
    return id[0].toUpperCase() + id.slice(1);
  }
}

/** 先核对清单和准许的能力，再执行应用代码。停用或未安装时返回空。 */
export function loadApp(id: string): AppModule | undefined {
  const entry = installed().find((entry) => entry.id === id && entry.active);
  if (!entry) return;
  const manifest = readManifest(id);
  for (const capability of manifest.capabilities)
    if (!entry.allow.includes(capability)) throw new Error(id + " 未获准使用 " + capability);
  const code = requireModule(entry.path);
  for (const [key, value] of Object.entries(manifest))
    if (key in code && !isDeepStrictEqual(code[key], value))
      throw new Error(`${id} 代码里的 ${key} 与 app.json 不符`);
  return { ...code, ...manifest };
}
