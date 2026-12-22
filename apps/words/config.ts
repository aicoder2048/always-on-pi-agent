import { agentName, fillTemplate, readModel, readText, systemPlaceholder } from "../../core/config.ts";
import { enabled } from "../../runtime/registry.ts";

export const workerName = "豆芽";
export const wordsEnabled = () => enabled("words");
export const modelPath = "apps/words/models/worker-subagent.md";
export const workerModel = () => readModel(modelPath);

const names = () => ({ 智能体名字: agentName, 教练名字: workerName });

export function workerPrompt(text: string) {
  return fillTemplate(text, systemPlaceholder, names(), "apps/words/prompts/worker-subagent.system.md");
}

/** 主智能体系统提示词里关于单词练习的片段。 */
export function mainFragment(student = "这位同学") {
  const path = "apps/words/prompts/words.system.md";
  return fillTemplate(readText(path).trim(), systemPlaceholder, { ...names(), 学生名字: student }, path);
}
