import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { installed } from "../runtime/registry.ts";

// 本机的应用选择，如 { "words": false }。没写到的应用沿用 apps/installed.json 的默认值。
const path = "context/apps.json";
const flag = (id: string) => "AOA_" + id.toUpperCase();

function readChoices(): Record<string, boolean> {
  if (!existsSync(path)) return {};
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch (cause) {
    throw new Error(`${path} 不是有效的 JSON，请修正或删除该文件。`, { cause });
  }
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.values(value).some((on) => typeof on !== "boolean")
  )
    throw new Error(`${path} 应为 {"应用标识": true 或 false}，请修正或删除该文件。`);
  return value as Record<string, boolean>;
}

function saveChoices(choices: Record<string, boolean>) {
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(choices, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

try {
  const [action, ...ids] = process.argv.slice(2);
  const entries = installed();
  const choices = readChoices();
  const chosen = (entry: { id: string; enabled: boolean }) => choices[entry.id] ?? entry.enabled;

  if (action === "ids") {
    console.log(entries.map((entry) => entry.id).join("\n"));
  } else if (action === "env") {
    // 供 just aoa 使用。只输出与默认值不同的选择，已设置的环境变量优先。
    for (const entry of entries)
      if (chosen(entry) !== entry.enabled && !process.env[flag(entry.id)])
        console.log(`export ${flag(entry.id)}=${chosen(entry) ? "on" : "off"}`);
  } else {
    const changing = action !== undefined && (action !== "list" || ids.length > 0);
    if (changing) {
      if ((action !== "add" && action !== "remove") || !ids.length)
        throw new Error("用法 just apps [list] 或 just apps <add | remove> <应用...>，如 just apps add news words。");
      for (const id of ids) {
        const entry = entries.find((entry) => entry.id === id);
        if (!entry)
          throw new Error(`没有登记应用 ${id}。可选 ${entries.map((entry) => entry.id).join("、")}。`);
        if (action === "add" && !entry.available) throw new Error(`应用 ${id} 没有安装，缺少 apps/${id}/index.ts。`);
        choices[id] = action === "add";
      }
      saveChoices(choices);
    }
    for (const entry of entries) {
      const override = process.env[flag(entry.id)];
      console.log(
        entry.id.padEnd(8) +
          (entry.available ? (chosen(entry) ? "启用" : "停用") : "未安装") +
          (override ? `（当前终端的 ${flag(entry.id)}=${override} 优先）` : ""),
      );
    }
    if (changing) console.log("下次运行 just aoa 生效，应用数据保留。");
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
