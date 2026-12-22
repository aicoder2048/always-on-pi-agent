import { existsSync, readdirSync } from "node:fs";
import { content, readText } from "../../core/config.ts";
import type { Permission } from "../../runtime/permissions.ts";
const builtin = ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"];
const custom = ["add_word", "mark_word", "delete_word"];

function readTools(path: string, names: string[], required: boolean) {
  const rules: Record<string, Permission> = {};
  const lines = readText(path).split(/\r?\n/);
  lines.forEach((line, i) => {
    const text = content(line);
    if (!text) return;
    const [name, rule, ...extra] = text.split(":").map((s) => s.trim());
    const where = `${path} 第 ${i + 1} 行`;
    if (!names.includes(name)) throw new Error(`${where}：找不到工具「${name}」。`);
    if (name in rules) throw new Error(`${where}：「${name}」已经写过了。`);
    if (extra.length || (rule !== "allow" && rule !== "ask" && rule !== "deny")) {
      throw new Error(`${where}：请写「${name}: 权限」，权限只能是 allow、ask 或 deny。`);
    }
    rules[name] = rule;
  });
  const missing = names.filter((name) => !(name in rules));
  if (required && missing.length) {
    throw new Error(`${path} 第 ${lines.length} 行：还缺工具 ${missing.join("、")} 的权限。`);
  }
  for (const name of missing) rules[name] = "deny";
  return rules;
}

export function permissions(): Record<string, Permission> {
  return {
    ...readTools("apps/words/tools/builtin.md", builtin, true),
    ...readTools("apps/words/tools/custom.md", custom, false),
  };
}

export function allowedTools(): string[] {
  return Object.entries(permissions())
    .filter(([, rule]) => rule !== "deny")
    .map(([name]) => name);
}

export function skillPaths(): string[] {
  if (!existsSync("apps/words/skills")) return [];
  return readdirSync("apps/words/skills", { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(`apps/words/skills/${entry.name}/SKILL.md`))
    .map((entry) => `apps/words/skills/${entry.name}`)
    .sort();
}
