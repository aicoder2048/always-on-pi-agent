import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));

/**
 * 上网工具 web_search 和 fetch_content，来自 pi-web-access，由 `just setup` 装好。
 * 它在导入时记住配置目录。只在这一刻指到本项目的 config/pi，免得 git、uv 和子 Pi 也跟着换配置目录。
 */
async function load() {
  if (!existsSync(join(root, "node_modules/pi-web-access"))) throw new Error("上网要先运行 just setup 装上 pi-web-access");
  process.env.PI_WEB_ACCESS_CACHE_ROOT ??= join(root, "context/web-access");
  const names = ["XDG_CONFIG_HOME", "PI_CODING_AGENT_DIR"] as const;
  const before = names.map((name) => process.env[name]);
  process.env.XDG_CONFIG_HOME = join(root, "config");
  // 设了它，pi-web-access 就不看 XDG_CONFIG_HOME。
  delete process.env.PI_CODING_AGENT_DIR;
  try {
    // 它没有类型声明，没装时类型检查也要能过，所以路径不写成字面量。
    const entry: string = "pi-web-access/dist/index.js";
    return (await import(entry)).default as (pi: ExtensionAPI) => void;
  } finally {
    names.forEach((name, i) => {
      if (before[i] === undefined) delete process.env[name];
      else process.env[name] = before[i];
    });
  }
}

export default async function webAccess(pi: ExtensionAPI) {
  (await load())(pi);
}
