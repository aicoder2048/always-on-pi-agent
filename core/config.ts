import { readFileSync } from "node:fs";

type Profile = { name: string; version: string; document: string; agentId: string };
let profile: Profile | undefined;
export let agentName = "青鸟";

export function configureIdentity(identity: Profile | undefined) {
  profile = identity;
  agentName = identity?.name ?? "青鸟";
}

/** 单会话已退役。静默忽略旧设置会让人误以为仍在旧模式里，所以直接报错。 */
export function checkRetired(env: NodeJS.ProcessEnv = process.env) {
  if (env.AOA_SESSIONS && env.AOA_SESSIONS !== "on")
    throw new Error(`单会话模式已退役，请去掉 AOA_SESSIONS=${env.AOA_SESSIONS} 再启动。原有数据会由多会话接管。`);
}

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

// 系统提示词的占位符：花括号里全是汉字，如 {智能体名字}。JSON、{name}、{{now}} 都不受影响。
export const systemPlaceholder = /\{(\p{Script=Han}+)\}/gu;

const mainPromptPath = "core/prompts/main-agent.system.md";
const appSlot = "<!-- Apps -->";
const noTools =
  "当前没有可调用的工具，只能直接聊天。对方要你执行任务时，说明没有启用能处理它的应用。不要声称已派单。";

/** 应用片段由应用填好占位符，放进模板标出的位置，不再展开。 */
export function mainPrompt(text: string, student?: string, apps: { prompts?: string[]; tools?: boolean } = {}) {
  const values = { 智能体名字: agentName, 学生名字: student ?? "这位同学" };
  const base = fillTemplate(text.trim(), systemPlaceholder, values, mainPromptPath);
  const notice = apps.tools ? [] : [noTools];
  const system = base.includes(appSlot)
    ? base.replace(appSlot, () => [...(apps.prompts ?? []), ...notice].join("\n")).trim()
    : [base, ...notice].join("\n");
  return profile
    ? `${system}\n\n身份 ${profile.agentId} · 版本 ${profile.version}\n${profile.document}`
    : system;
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

export function readModel(path = "core/models/main-agent.md"): string {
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
