import { enabled } from "../runtime/registry.ts";
import { readFileSync } from "node:fs";

type Profile = { name: string; version: string; document: string; agentId: string };
let profile: Profile | undefined;
export let agentName = "青鸟";

export function configureIdentity(identity: Profile | undefined) {
  profile = identity;
  agentName = identity?.name ?? "青鸟";
}

export function newsEnabled() {
  const on = enabled("news");
  if (on && process.env.AOA_SESSIONS !== "on")
    throw new Error("News 需要多会话。请用 AOA_SESSIONS=on AOA_NEWS=on just aoa。");
  return on;
}
export function wordsEnabled() {
  const on = enabled("words");
  if (!on && process.env.AOA_SESSIONS === "off")
    throw new Error("停用 Words 需要多会话。请用 AOA_SESSIONS=on AOA_WORDS=off just aoa。");
  return on;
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
  const base = text.trim();
  const prompt = wordsEnabled()
    ? [base, base.includes("<!-- Words -->") && readText("apps/words/prompts/words.system.md").trim()]
        .filter(Boolean)
        .join("\n")
    : [
        base,
        "Words 已停用。当前只可直接聊天，没有可调用的工具。收到单词练习或改词请求时，说明功能已停用。不要声称已派单。",
      ].join("\n");
  const system = fillTemplate(prompt, systemPlaceholder, values, "core/prompts/main-agent.system.md");
  return profile
    ? `${system}\n\n身份 ${profile.agentId} · 版本 ${profile.version}\n${profile.document}`
    : system;
}

export function workerPrompt(text: string) {
  return fillTemplate(text, systemPlaceholder, names(), "apps/words/prompts/worker-subagent.system.md");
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
  const path = role === "main-agent" ? "core/models/main-agent.md" : "apps/words/models/worker-subagent.md";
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
