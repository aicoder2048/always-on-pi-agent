import { existsSync, readFileSync, readdirSync } from "node:fs";

type Profile = { name: string; version: string; document: string; agentId: string };
let profile: Profile | undefined;
export let agentName = "青鸟";

export function configureIdentity(identity: Profile | undefined) {
  profile = identity;
  agentName = identity?.name ?? "青鸟";
}

export function wordsEnabled() {
  const mode = process.env.AOA_WORDS || "on";
  if (mode !== "on" && mode !== "off") throw new Error("AOA_WORDS 只能设置为 on 或 off。");
  if (mode === "off" && process.env.AOA_SESSIONS === "off")
    throw new Error("停用 Words 需要多会话。请用 AOA_SESSIONS=on AOA_WORDS=off just aoa。");
  return mode === "on";
}

export const workerName = "豆芽";

/**
 * 按 pattern 找占位符，只扫描一遍。变量不存在或为空时报错，指出文件和行号。
 * 系统提示词用 {汉字}，用户模板用 {{名字}}，两边共用这一个实现。
 */
export function fillTemplate(
  template: string,
  pattern: RegExp,
  values: Record<string, string>,
  path: string,
): string {
  return template.replace(pattern, (_, key: string, offset: number) => {
    const name = key.trim();
    if (!Object.hasOwn(values, name) || !values[name]?.trim()) {
      const line = template.slice(0, offset).split("\n").length;
      throw new Error(`${path} 第 ${line} 行：变量「${name}」没有值，请检查拼写和内容。`);
    }
    return values[name];
  });
}

// 系统提示词的占位符：花括号里全是汉字，如 {教练名字}。JSON、{name}、{{now}} 都不受影响。
const systemPlaceholder = /\{(\p{Script=Han}+)\}/gu;
const names = () => ({ 智能体名字: agentName, 教练名字: workerName });

export function mainPrompt(text: string, student?: string) {
  const values = { ...names(), 学生名字: student ?? "这位同学" };
  const [base, words] = text.trim().split(/\r?\n<!-- Words -->\r?\n/);
  const prompt = wordsEnabled()
    ? [base, words].filter(Boolean).join("\n")
    : [
        words ? base : "你叫「{智能体名字}」，是常驻智能体，按本地身份文档中的约定用中文交流。",
        "Words 已停用。当前只可直接聊天，没有可调用的工具。收到单词练习或改词请求时，说明功能已停用。不要声称已派单。",
      ].join("\n");
  const system = fillTemplate(prompt, systemPlaceholder, values, "prompts/main-agent.system.md");
  return profile
    ? `${system}\n\n身份 ${profile.agentId} · 版本 ${profile.version}\n${profile.document}`
    : system;
}

export function workerPrompt(text: string) {
  return fillTemplate(text, systemPlaceholder, names(), "prompts/worker-subagent.system.md");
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

export const modelPattern = /^([\w.-]+)\/[\w./-]+:(off|minimal|low|medium|high|xhigh|max)$/;

export function readModel(role: "main-agent" | "worker-subagent"): string {
  const path = `models/${role}.md`;
  const lines = readText(path).split(/\r?\n/).map(content);
  const i = lines.findIndex(Boolean);
  if (i === -1) throw new Error(`${path} 第 1 行：请填入一个模型。`);
  if (!modelPattern.test(lines[i])) {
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
