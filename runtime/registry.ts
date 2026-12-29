import { cpSync, existsSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { AppManifest, AppModule } from "./app-api.ts";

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
  const { name, version, capabilities, channels, remoteTools, privateResults } = value ?? {};
  const strings = (list: unknown) => Array.isArray(list) && list.every((item) => typeof item === "string");
  const wrong = [
    value?.id !== id && `id 应为 ${id}`,
    (typeof name !== "string" || !name.trim()) && "name 应为显示名称",
    !(Number.isSafeInteger(version) && version! >= 1) && "version 应为正整数",
    !strings(capabilities) && "capabilities 应为字符串数组",
    !strings(channels) && "channels 应为字符串数组",
    remoteTools !== undefined && !strings(remoteTools) && "remoteTools 应为字符串数组",
    privateResults !== undefined && typeof privateResults !== "boolean" && "privateResults 应为 true 或 false",
  ].filter(Boolean);
  if (wrong.length) throw new Error(`${path} 有误，${wrong.join("，")}`);
  return { id, name: name!, version: version!, capabilities: capabilities!, channels: channels!, ...(remoteTools && { remoteTools }), ...(privateResults && { privateResults }) };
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
export async function loadApp(id: string): Promise<AppModule | undefined> {
  const found = approved(id);
  if (!found) return;
  // 这个进程里换过代码的，重新读磁盘上现在的。
  if (generations.has(id)) return reloadApp(id);
  return verified(found.manifest, await import(pathToFileURL(found.path).href));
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
  return { ...code, ...manifest };
}

/** 运行中重新加载过的应用，值是第几次。 */
const generations = new Map<string, number>();
const copies = new Set<string>();

/**
 * 运行中重新加载应用代码。加载器按文件路径记住模块，不会重读，所以复制一份到 `apps/.标识@次数`，从那里加载。
 * 副本和原目录同级，引用的宿主模块仍是同一份。应用以后还会读自己目录里的文件，所以副本留到进程退出。
 */
export async function reloadApp(id: string): Promise<AppModule | undefined> {
  const found = approved(id);
  if (!found) return;
  const generation = (generations.get(id) ?? 0) + 1;
  generations.set(id, generation);
  const source = dirname(found.path);
  const copy = join(dirname(source), `.${id}@${generation}`);
  if (!copies.size) process.once("exit", () => copies.forEach(remove));
  copies.add(copy);
  remove(copy); // 上次被强行关掉时可能留下
  cpSync(source, copy, { recursive: true, filter: (path) => basename(path) !== "node_modules" });
  return verified(found.manifest, await import(pathToFileURL(join(copy, "index.ts")).href));
}
const remove = (path: string) => rmSync(path, { recursive: true, force: true });
