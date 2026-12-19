import { writeFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { readText, skillPaths } from "./config.ts";
import { notes, reviews, type Review } from "./memory.ts";

export type QuizSource = "timer" | "command" | "chat";

export type Task =
  | { kind: "quiz"; words: Review[]; source?: QuizSource }
  | { kind: "grade"; words: Review[]; quiz: string; answer: string }
  | { kind: "chat_task"; request: string };

export function render(template: string, values: Record<string, string>, path = "提示词"): string {
  return template.replace(/{{([^{}]*)}}/g, (_, key: string, offset: number) => {
    const name = key.trim();
    if (!Object.hasOwn(values, name) || !values[name]?.trim()) {
      const line = template.slice(0, offset).split("\n").length;
      throw new Error(`${path} 第 ${line} 行：变量「${name}」没有值，请检查拼写和内容。`);
    }
    return values[name];
  });
}

function definition(item: Review) {
  return `${item.word}: ${item.meanings.join(", ")}`;
}

function progress(item: Review) {
  return `${definition(item)} | 第 ${item.stage} 轮 | ${item.last_mistake ?? "暂无错误"}`;
}

export function buildPrompt(db: DatabaseSync, id: number, task: Task): string {
  const now = new Date().toLocaleString("zh-CN");
  const { name = "同学", ...traits } = notes(db);
  const details =
    Object.entries(traits)
      .map(([k, v]) => `${k}: ${v}`)
      .join("\n") || "暂无记录";
  const common = { now, name, notes: details };
  let prompt: string;
  if (task.kind === "chat_task") {
    const words = reviews(db).map((item) => {
      const next = item.mastered ? "已掌握" : new Date(item.due).toLocaleString("zh-CN");
      return `${progress(item)} | ${next}`;
    });
    prompt = `任务类型 chat_task
当前时间 ${now}，学生 ${name}
学习特点和兴趣
${details}
单词和释义 | 轮次 | 最近错误 | 下次复习
${words.join("\n") || "词表为空"}
学生的请求
${task.request}`;
  } else {
    const path = `prompts/worker-subagent.${task.kind}.user.md`;
    const values =
      task.kind === "quiz"
        ? { ...common, due_words: task.words.map(progress).join("\n") }
        : { ...common, quiz: task.quiz, answer: task.answer, words: task.words.map(definition).join("\n") };
    prompt = render(readText(path), values, path);
    if (task.kind === "quiz") {
      for (const dir of skillPaths()) {
        prompt += `\n\n出题技能\n${readText(`${dir}/SKILL.md`)}`;
      }
    }
  }
  const header = `# 任务编号 ${id} · 任务类型 ${task.kind} · 生成时间 ${now}`;
  writeFileSync("context/last-prompt.md", `${header}\n\n${prompt}`, { mode: 0o600 });
  return prompt;
}
