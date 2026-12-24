import { existsSync, readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { AppManifest, AppModule } from "./app-api.ts";

const requireModule = createRequire(import.meta.url);
type Installed = { id: string; enabled: boolean; allow: string[] };

export const appFlag = (id: string) => "AOA_" + id.toUpperCase();

export function configured(entry: Installed) {
  const flag = appFlag(entry.id);
  const mode = process.env[flag] || (entry.enabled ? "on" : "off");
  if (!["on", "off"].includes(mode)) throw new Error(flag + " 只能设置为 on 或 off。");
  return mode === "on";
}

/** 每次重新读清单，运行中装上的应用也在里面。 */
export function installed() {
  const installations: Installed[] = JSON.parse(
    readFileSync(new URL("../apps/installed.json", import.meta.url), "utf8"),
  );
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
  const found = approved(id);
  return found && verified(found.manifest, adopted.get(id) ?? requireModule(found.path));
}

/** 运行中换上的代码。Pi 执行 /reload 会重新挂载宿主，但 `require` 只给最初那一版，所以记下来。 */
const adopted = new Map<string, Record<string, unknown>>();
export function adoptApp(id: string, code: AppModule | undefined) {
  if (code) adopted.set(id, sources.get(code) ?? code);
  else adopted.delete(id);
}

function approved(id: string) {
  const entry = installed().find((entry) => entry.id === id && entry.active);
  if (!entry) return;
  const manifest = readManifest(id);
  for (const capability of manifest.capabilities)
    if (!entry.allow.includes(capability)) throw new Error(id + " 未获准使用 " + capability);
  return { path: entry.path, manifest };
}

function verified(manifest: AppManifest, code: Record<string, unknown>): AppModule {
  for (const [key, value] of Object.entries(manifest))
    if (key in code && !isDeepStrictEqual(code[key], value))
      throw new Error(`${manifest.id} 代码里的 ${key} 与 app.json 不符`);
  const app = { ...code, ...manifest };
  sources.set(app, code);
  return app;
}
/** 合并清单之前的应用代码。清单以后可能改，记住的代码不能带着旧清单。 */
const sources = new WeakMap<object, Record<string, unknown>>();

const appsRoot = new URL("../apps/", import.meta.url).href;
/** 运行中重新加载过的应用，值是第几次。 */
const generations = new Map<string, number>();
let hooked = false;

/**
 * 运行中重新加载应用代码。Node 不会重读加载过的模块，所以给这个应用目录里的模块加上版本号。
 * 路径不变，宿主的模块仍是同一份。只对 `import()` 有效，`require` 会丢掉版本号。
 */
export async function reloadApp(id: string): Promise<AppModule | undefined> {
  const found = approved(id);
  if (!found) return;
  if (!hooked) {
    hooked = true;
    registerHooks({
      resolve(specifier, context, next) {
        const result = next(specifier, context);
        if (!result.url.startsWith(appsRoot)) return result;
        const generation = generations.get(result.url.slice(appsRoot.length).split("/", 1)[0]);
        return generation ? { ...result, url: result.url.split("?", 1)[0] + "?v=" + generation } : result;
      },
    });
  }
  generations.set(id, (generations.get(id) ?? 0) + 1);
  return verified(found.manifest, await import(pathToFileURL(found.path).href));
}
