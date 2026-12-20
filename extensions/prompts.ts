import { writeFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { agentName, fillTemplate, readText, skillPaths } from "./config.ts";
import { notes, studyPlan, type Review } from "./memory.ts";
import { summary } from "./learning.ts";

export type QuizSource = "timer" | "command" | "chat";

export type Task =
  | { kind: "quiz"; words: Review[]; source?: QuizSource }
  | { kind: "grade"; words: Review[]; quiz: string; answer: string }
  | { kind: "smalltalk"; source: "timer" }
  | { kind: "chat_task"; request: string };

export function render(template: string, values: Record<string, string>, path = "提示词"): string {
  return fillTemplate(template, /{{([^{}]*)}}/g, values, path);
}

function definition(item: Review) {
  return `${item.word}: ${item.meanings.join(", ")}`;
}

function progress(item: Review) {
  return `${definition(item)} | ${item.fresh ? "新词" : `第 ${item.stage} 轮`} | ${item.last_mistake ?? "暂无错误"}`;
}

function relevantWords(words: Review[], request: string) {
  if (words.length <= 40) return words;
  const text = request.toLowerCase();
  const terms = new Set(text.match(/[\p{Script=Latin}\d]+(?:['.-][\p{Script=Latin}\d]+)*\.?/gu));
  const matches = words.filter(({ word }) => {
    const key = word.toLowerCase();
    return terms.has(key) || terms.has(key + ".") || (key.includes(" ") && text.includes(key));
  });
  const meanings = words.filter(({ meanings }) => meanings.some((s) => text.includes(s)));
  const active = words.filter((w) => !w.fresh && !w.mastered).sort((a, b) => a.due - b.due);
  return Array.from(new Set([...matches, ...meanings, ...active, ...words.slice(0, 40)])).slice(0, 40);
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
  if (task.kind === "smalltalk") {
    const path = "prompts/worker-subagent.smalltalk.user.md";
    const recent = db
      .prepare("SELECT body FROM outbox WHERE kind='smalltalk' AND status='read' ORDER BY id DESC LIMIT 3")
      .all()
      .map((row) => String(row.body).slice(0, 160))
      .join("\n");
    prompt = render(
      readText(path),
      {
        agent: agentName,
        now,
        name,
        likes: traits.likes || "未填写",
        recent: recent || "暂无",
      },
      path,
    );
  } else if (task.kind === "chat_task") {
    const path = "prompts/worker-subagent.chat_task.user.md";
    const plan = studyPlan(db);
    const book = summary(plan.words, Date.now());
    const words = relevantWords(plan.words, task.request).map((item) => {
      const next = item.fresh
        ? "尚未学习"
        : item.mastered
          ? "已掌握"
          : new Date(item.due).toLocaleString("zh-CN");
      return `${progress(item)} | ${next}`;
    });
    const numbers = {
      total: book.total,
      learned: book.learned,
      active: book.active,
      fresh: book.fresh,
      percent: book.percent,
      due: plan.due,
      used: plan.used,
      limit: plan.limit,
      available: plan.available,
    };
    prompt = render(
      readText(path),
      {
        ...common,
        ...Object.fromEntries(Object.entries(numbers).map(([key, value]) => [key, String(value)])),
        scope:
          book.total > words.length
            ? "下方仅为相关词条，不能据此断定其他词不存在。完整词表用 /words 查看。"
            : "以下是完整词表。",
        words: words.join("\n") || "词表为空",
        request: task.request,
      },
      path,
    );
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
