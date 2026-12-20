import type { Card, Row } from "./cards.ts";
import { workerName } from "./config.ts";
import { dueReview, intervals, type Review, type StudyPlan, type Unit } from "./memory.ts";

export const pageSize = 6;

export function summary(words: Review[], now: number) {
  const total = words.length;
  const learned = words.filter((w) => w.mastered).length;
  const fresh = words.filter((w) => w.fresh).length;
  const due = words.filter((w) => dueReview(w, now)).length;
  const steps = words.reduce((sum, word) => sum + word.stage, 0);
  const goal = total * intervals.length;
  const ratio = goal ? (100 * steps) / goal : 0;
  const percent = ratio < 1 ? Number(ratio.toFixed(2)) : Math.floor(ratio);
  return { total, learned, fresh, active: total - fresh - learned, due, percent, steps, goal };
}

export function ladder(unit: Unit) {
  return `第 0–4 轮分别等 ${intervals.join(" / ")} ${unit === "day" ? "天" : "分钟"}，第 5 轮掌握`;
}

function dueLabel(due: number, now: number) {
  if (due <= now) return "已到期";
  const date = new Date(due);
  const clock = date.toTimeString().slice(0, 8);
  if (date.toDateString() === new Date(now).toDateString()) return clock;
  return `${date.getMonth() + 1}/${date.getDate()} ${clock}`;
}

export function notebook(
  plan: StudyPlan,
  unit: Unit,
  view: "words" | "progress",
  args: string,
  now = Date.now(),
): Card {
  const { words, used, limit, available } = plan;
  const page = Number(args || 1);
  const pages = Math.max(1, Math.ceil(words.length / pageSize));
  if (!Number.isInteger(page) || page < 1 || page > pages) {
    throw new Error(`页码范围 1–${pages}，例如 /${view} 1`);
  }
  const { total, learned, percent, fresh, active, due, steps, goal } = summary(words, now);
  const progress = view === "progress";
  const rows: Row[] = [
    {
      label: "轮次进度",
      text: `${steps}/${goal} · ${percent}%   掌握 ${learned}/${total}   学习中 ${active}   未学 ${fresh}`,
    },
    {
      label: "今日计划",
      text: `到期复习 ${due}   全库新词已学 ${used}/${limit}   本册还可学 ${available} 个新词`,
    },
  ];
  if (progress) rows.push({ label: "间隔", text: ladder(unit), tone: "muted" });
  const today = new Set(words.filter((word) => word.fresh).slice(0, available));
  for (const item of words.slice((page - 1) * pageSize, page * pageSize)) {
    const { word, stage, mastered, last_mistake } = item;
    const track = "●".repeat(stage) + "○".repeat(5 - stage);
    const next = mastered
      ? "已掌握"
      : item.fresh
        ? today.has(item)
          ? "新词 · 今天可学"
          : "新词 · 待安排"
        : "复习 " + dueLabel(item.due, now);
    rows.push({
      label: word,
      text: progress ? `${track}  ${stage}/5   ${next}` : item.meanings.join("、"),
      detail: progress && last_mistake ? `上次 · ${last_mistake}` : undefined,
      tone: mastered ? "success" : undefined,
    });
  }
  const nav = [];
  if (page > 1) nav.push(`上一页 /${view} ${page - 1}`);
  if (page < pages) nav.push(`下一页 /${view} ${page + 1}`);
  nav.push(progress ? "答对升一轮，答错回第 0 轮" : "/add 加词  /progress 看轮次");
  return {
    title: progress ? `${plan.bookTitle} · 复习进度 · 艾宾浩斯简化版` : plan.bookTitle,
    badge: `第 ${page} / ${pages} 页`,
    rows,
    hint: total ? nav.join("    ") : "单词本是空的。试试 /add apple: 苹果",
  };
}

export function quizCard(quiz: string, count: number): Card {
  const rows = quiz
    .trim()
    .split(/\r?\n/)
    .filter((s) => s.trim())
    .map((line): Row => {
      const parts = line.split(/[|｜]/).map((s) => s.trim());
      if (parts.length === 4 && /^\d+[.、]?$/u.test(parts[0])) {
        const [number, kind, question, hint] = parts;
        return {
          label: `${parseInt(number, 10).toString().padStart(2, "0")}  ${kind}`,
          text: question,
          detail: "提示 · " + hint.replace(/^提示[：: ]*/, ""),
        };
      }
      return { text: line };
    });
  return {
    title: `本轮练习 · ${count} 题`,
    badge: `${workerName}出题`,
    rows,
    hint: count === 1 ? "输入答案，按回车提交" : "按顺序一次提交，用 | 分隔答案，词组内保留空格。",
  };
}

export function feedbackCard(body: string): Card {
  const divider = "\n\n下一轮：";
  const at = body.lastIndexOf(divider);
  const review = at < 0 ? body : body.slice(0, at);
  const schedule = at < 0 ? "" : body.slice(at + divider.length);
  const lines = review.trim().split(/\r?\n/).filter(Boolean);
  const score = lines[0]?.startsWith("答对 ") ? lines.shift() : undefined;
  const rows = lines.map((line): Row => {
    const match = line.match(/^\s*(✅|❌)\s*(.*)/);
    if (!match) return { text: line };
    const correct = match[1] === "✅";
    return { label: correct ? "✓ 正确" : "× 订正", text: match[2], tone: correct ? "success" : "error" };
  });
  if (schedule) {
    schedule
      .trim()
      .split("\n")
      .forEach((text, i) => rows.push({ label: i ? " " : "下一轮", text, tone: "muted" }));
  }
  return {
    title: `${workerName} · 批改结果`,
    badge: score,
    rows,
    hint: "进度已更新    /progress 看复习计划    /status 看判题任务",
  };
}
