import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

// 由 `just setup` 在 `npm ci` 之后运行。Pi 自带的包不另装，链接到机器上正在用的那份 Pi。
const pi = "@earendil-works/pi-coding-agent";
const bundled = ["@earendil-works/pi-ai", "@earendil-works/pi-agent-core", "@earendil-works/pi-tui", "typebox", "@types/node", "undici-types"];

/** 从 start 往上逐级找，返回第一个有结果的。 */
function upward(start: string, find: (dir: string) => string | undefined): string | undefined {
  const found = find(start);
  if (found || dirname(start) === start) return found;
  return upward(dirname(start), find);
}

function piRoot() {
  let command: string;
  try {
    command = execFileSync("/bin/sh", ["-c", "command -v pi"], { encoding: "utf8" }).trim();
  } catch {
    throw new Error(`找不到 pi 命令。请运行 npm install -g ${pi}`);
  }
  const root = upward(dirname(realpathSync(command)), (dir) => {
    const file = join(dir, "package.json");
    return existsSync(file) && JSON.parse(readFileSync(file, "utf8")).name === pi ? dir : undefined;
  });
  if (!root) throw new Error(`${command} 不是用 npm 安装的 Pi，无法链接它自带的包。`);
  return root;
}

try {
  const root = piRoot();
  const links = [[pi, root]];
  for (const name of bundled) {
    const path = upward(root, (dir) => {
      const candidate = join(dir, "node_modules", name);
      return existsSync(candidate) ? candidate : undefined;
    });
    if (!path) throw new Error(`${root} 里没有 ${name}，这个版本的 Pi 可能不再自带它。`);
    links.push([name, path]);
  }
  for (const [name, target] of links) {
    const link = resolve("node_modules", name);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(target, link);
  }
  console.log(`已链接到 ${root}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
