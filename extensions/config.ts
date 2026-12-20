import { existsSync, readFileSync, readdirSync } from "node:fs";

export const agentName = "青鸟";
export const workerName = "豆芽";

function fillNames(text: string) {
  return text.replaceAll("{智能体名字}", agentName).replaceAll("{教练名字}", workerName);
}

export function mainPrompt(text: string, student?: string) {
  return fillNames(text).replaceAll("{学生名字}", () => student ?? "这位同学");
}

export function workerPrompt(text: string) {
  return fillNames(text);
}

export function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (cause) {
    throw new Error(`${path} 第 1 行：打不开文件，请检查文件名和读权限。`, { cause });
  }
}

export function content(line: string): string {
  return line
    .trimEnd()
    .replace(/(^|\s)#.*$/, "")
    .trim();
}

export function readModel(role: "main-agent" | "worker-subagent"): string {
  const path = `models/${role}.md`;
  const lines = readText(path).split(/\r?\n/).map(content);
  const i = lines.findIndex(Boolean);
  if (i === -1) throw new Error(`${path} 第 1 行：请填入一个模型。`);
  if (!/^[\w.-]+\/[\w./-]+:(off|minimal|low|medium|high|xhigh|max)$/.test(lines[i])) {
    throw new Error(
      `${path} 第 ${i + 1} 行：请按 服务商/模型名:思考级别 填写，如 openai-codex/gpt-6.3-astra:low。`,
    );
  }
  return lines[i];
}

type Permission = "allow" | "ask" | "deny";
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
    ...readTools("tools/builtin.md", builtin, true),
    ...readTools("tools/custom.md", custom, false),
  };
}

export function allowedTools(): string[] {
  return Object.entries(permissions())
    .filter(([, rule]) => rule !== "deny")
    .map(([name]) => name);
}

export function skillPaths(): string[] {
  if (!existsSync("skills")) return [];
  return readdirSync("skills", { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(`skills/${entry.name}/SKILL.md`))
    .map((entry) => `skills/${entry.name}`)
    .sort();
}
