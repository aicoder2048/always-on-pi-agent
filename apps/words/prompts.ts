import { skillPaths } from "./tools.ts";
import { appPath } from "../../runtime/capabilities.ts";
import { notes, studyPlan } from "./database/access.ts";
import { queries } from "./database/queries.ts";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import type { Words as WordsStore } from "./database/access.ts";
import { agentName, fillTemplate, readText } from "../../core/config.ts";
import { type Review } from "./database/memory.ts";
import { summary } from "./ui/learning.ts";

export type QuizSource = "timer" | "command" | "chat";

export type Task =
  | { kind: "quiz"; words: Review[]; source?: QuizSource }
  | { kind: "grade"; quizId?: number; words: Review[]; quiz: string; answer: string }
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

export function buildPrompt(db: WordsStore, id: number, task: Task) {
  return preparePrompt(db, id, task).prompt;
}

export function preparePrompt(db: WordsStore, id: number, task: Task, constraint?: string) {
  const path = `apps/words/prompts/worker-subagent.${task.kind}.user.md`;
  const template = readText(path);
  const hash = createHash("sha256").update(template);
  const now = new Date().toLocaleString("zh-CN");
  const { name = "同学", ...traits } = notes(db);
  const details =
    Object.entries(traits)
      .map(([k, v]) => `${k}: ${v}`)
      .join("\n") || "暂无记录";
  const common = { now, name, notes: details };
  let prompt: string;
  if (task.kind === "smalltalk") {
    const recent = queries
      .recentChats(db)
      .map((row) => String(row.body).slice(0, 160))
      .join("\n");
    prompt = render(
      template,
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
      template,
      {
        ...common,
        ...Object.fromEntries(Object.entries(numbers).map(([key, value]) => [key, String(value)])),
        scope:
          book.total > words.length
            ? "下方仅为相关词条，不能据此断定其他词不存在。完整词表用 /aoa:words open 查看。"
            : "以下是完整词表。",
        words: words.join("\n") || "词表为空",
        request: task.request,
      },
      path,
    );
  } else {
    const values =
      task.kind === "quiz"
        ? { ...common, due_words: task.words.map(progress).join("\n") }
        : { ...common, quiz: task.quiz, answer: task.answer, words: task.words.map(definition).join("\n") };
    prompt = render(template, values, path);
    if (task.kind === "quiz") {
      for (const dir of skillPaths()) {
        const skill = readText(`${dir}/SKILL.md`);
        hash.update(skill);
        prompt += `\n\n出题技能\n${skill}`;
      }
    }
  }
  if (constraint) prompt += "\n\n" + constraint;
  const header = `# 任务编号 ${id} · 任务类型 ${task.kind} · 生成时间 ${now}`;
  writeFileSync(appPath("words", "last-prompt.md"), `${header}\n\n${prompt}`, { mode: 0o600 });
  return { prompt, templateVersion: hash.digest("hex").slice(0, 16) };
}
