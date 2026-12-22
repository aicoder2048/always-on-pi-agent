import {
  finishTrial,
  closeFailedGrades,
  endTrial,
  trialActive,
  location,
  claim,
  enqueue,
  expireSmalltalk,
  mail,
  transaction,
  dueWords,
  startCall,
} from "./database/access.ts";
import { queries } from "./database/queries.ts";
import type { Words as DB } from "./database/access.ts";
import { wordsEnabled } from "../../core/config.ts";

import { bindReview, checkReview, instruction, stillAllowed } from "./review-trial.ts";
import { type Job } from "../../runtime/db.ts";
import { type Review, type Unit } from "./database/memory.ts";
import { preparePrompt, type Task, type QuizSource } from "./prompts.ts";
import { chatBlocker, chatSettings, type ChatActivity } from "./smalltalk.ts";

import { executeDelete, type DeleteTask } from "./database/word-delete.ts";
import { runWorker } from "./worker-runner.ts";

function nextCheck(unit: Unit, now: number, previous = now) {
  if (unit === "minute") return previous + (Math.floor((now - previous) / 60_000) + 1) * 60_000;
  const date = new Date(now);
  date.setHours(19, 0, 0, 0);
  if (date.getTime() <= now) date.setDate(date.getDate() + 1);
  return date.getTime();
}

function hold(db: DB, id: number, reason: string) {
  queries.hold(db, reason, Date.now(), id);
}

export function initialize(db: DB, unit: Unit) {
  if (!wordsEnabled()) return;
  transaction(db, () => {
    closeFailedGrades(db);
    const plans = queries.hasPlans(db);
    for (const row of queries.running(db)) {
      const id = Number(row.id);
      if (plans && row.kind === "quiz" && finishTrial(db, id, "unknown"))
        hold(db, id, "试验结果未知，请用 /aoa:goals 核对。");
      if (row.kind === "word_delete") {
        queries.failChat(db, "删除结果待核对，请查看词表后重新请求。", Date.now(), id);
        mail(db, id, "info", "删除结果待核对，请查看词表后重新请求。");
      }
      if (row.kind === "chat_task")
        hold(db, id, "操作结果未知，请核对词表后用 /aoa:inbox resolve " + id + " confirm 结束。");
    }
    queries.recover(db, Date.now());
  });
  const now = Date.now();
  queries.initChat(db, unit);
  const { interval, firstDelay } = chatSettings(db, unit);
  const reviewInterval = unit === "minute" ? 60_000 : 86_400_000;
  const switched = queries.switched(db, reviewInterval);
  expireSmalltalk(db);

  queries.initTimers(
    db,
    nextCheck(unit, now),
    reviewInterval,
    now + firstDelay,
    interval,
    now,
    Number(!!switched),
  );
}

export function queueQuiz(db: DB, source: QuizSource = "command") {
  if (!wordsEnabled()) return;
  const existing = queries.quizPending(db);
  if (existing) return;
  const words = dueWords(db);
  if (words.length) return enqueue(db, { kind: "quiz", words, source });
}

type TickOptions = ChatActivity & {
  onTrial?(id: number, abort: AbortController): void;
  chatSignal?: AbortSignal;
  timeoutMs?: number;
};

export function checkTimers(db: DB, unit: Unit, activity: ChatActivity) {
  const now = Date.now();
  const timers = queries.dueTimers(db, now);
  if (!timers.length) return;
  transaction(db, () => {
    const review = timers.find((timer) => timer.id === "review");
    if (review) {
      if (!activity.answering) queueQuiz(db, "timer");
      queries.advanceReview(db, nextCheck(unit, now, Number(review.due)));
    }
    if (!timers.some((timer) => timer.id === "smalltalk")) return;
    queries.advanceChat(db, now);
    if (!chatBlocker(db, unit, activity)) enqueue(db, { kind: "smalltalk", source: "timer" });
  });
}

function finishGrade(db: DB, job: Job, words: Review[], text: string, unit: Unit) {
  const marks = queries.gradeMarks(db, job.id);
  const marked = new Map(marks.map((row) => [row.word, row]));
  const missing: string[] = [];
  const next: string[] = [];
  for (const { word, stage } of words) {
    const row = marked.get(word.toLowerCase());
    if (!row) {
      missing.push(word);
      continue;
    }
    const ms = Number(row.due) - Number(row.updated);
    const when = unit === "minute" ? `${ms / 60_000} 分钟后` : `${ms / 86_400_000} 天后`;
    next.push(`${word} ${row.mastered ? "已掌握" : when} · ${stage} → ${row.stage} 轮`);
  }
  if (missing.length && !job.missed) {
    queries.retryMissed(db, Date.now(), job.id);
    return;
  }
  if (missing.length) {
    mail(db, job.id, "info", `教练没批到 ${missing.join("、")}，这些词的进度没有变化。`);
    text =
      marks.map((row) => `${row.correct ? "✅" : "❌"} ${row.word}`).join("\n") || "本轮没有记录到判题结果。";
  }
  const correct = marks.filter((row) => row.correct).length;
  const score = `答对 ${correct} / ${words.length}` + (missing.length ? ` · 漏判 ${missing.length}` : "");
  const detail = next.length ? `\n\n下一轮：\n${next.join("\n")}` : "";
  mail(db, job.id, "feedback", score + "\n" + text + detail);
  return true;
}

function finish(db: DB, job: Job, task: Task, result: Awaited<ReturnType<typeof runWorker>>, unit: Unit) {
  if (!queries.current(db, job.id, job.attempts)) return;
  const { blocked, text, stderr } = result;
  if (blocked) {
    const action = JSON.stringify(blocked);
    queries.waitApproval(db, action, stderr || null, Date.now(), job.id);
    mail(
      db,
      job.id,
      "approval",
      `✋ 任务 #${job.id} 等你批准：${action}\n/aoa:approvals approve ${job.id} 或 /aoa:approvals deny ${job.id}`,
    );
    return;
  }
  if (task.kind === "grade") {
    if (!finishGrade(db, job, task.words, text, unit)) return;
    if (task.quizId) endTrial(db, task.quizId, "graded", job.id);
  } else {
    mail(db, job.id, task.kind === "chat_task" ? "info" : task.kind, text);
  }
  queries.finish(db, stderr || null, Date.now(), job.id);
}

function retry(db: DB, job: Job, error: unknown) {
  const now = Date.now();
  const failed = job.failures + 1 >= 3;
  const message = error instanceof Error ? error.message : String(error);
  queries.retry(db, failed ? "failed" : "pending", message, now, now + 1000 * 2 ** job.failures, job.id);
  if (failed) closeFailedGrades(db);
  if (failed) mail(db, job.id, "info", `任务 #${job.id} 试了 3 次仍失败。请用 /aoa:inbox 查看原因。`);
}

export async function tick(
  db: DB,
  unit: Unit,
  signal: AbortSignal,
  onTool: (name: string) => void,
  options: TickOptions = {},
) {
  if (signal.aborted || !wordsEnabled()) return;
  checkTimers(db, unit, options);
  return runWords(db, unit, signal, onTool, options);
}

export async function runWords(
  db: DB,
  unit: Unit,
  signal: AbortSignal,
  onTool: (name: string) => void,
  options: TickOptions,
) {
  if (signal.aborted || !wordsEnabled()) return;
  const claimed = transaction(db, () => {
    const job = claim(db);
    if (!job) return;
    const task: Task | DeleteTask = JSON.parse(job.payload);
    return { job, task, trial: task.kind === "word_delete" ? undefined : bindReview(db, job.id, task) };
  });
  if (!claimed) return;
  const { job, task, trial } = claimed;
  if (task.kind === "word_delete") {
    try {
      executeDelete(db, job, task);
    } catch (error) {
      transaction(db, () => {
        const message = error instanceof Error ? error.message : String(error);
        queries.failChat(db, message, Date.now(), job.id);
        mail(db, job.id, "info", `删除任务 #${job.id} 未完成。${message}`);
      });
    }
    return;
  }
  const smalltalk = task.kind === "smalltalk";
  try {
    if (trial && task.kind === "quiz" && !stillAllowed(db, job.id, task, trial)) {
      transaction(db, () => checkReview(db, job.id, task, trial, ""));
      return;
    }
    const { prompt, templateVersion } = preparePrompt(db, job.id, task, trial && instruction(trial));
    const abort = trial ? new AbortController() : undefined;
    if (abort) options.onTrial?.(job.id, abort);
    const interrupt = smalltalk ? options.chatSignal : abort?.signal;
    const result = await runWorker(prompt, {
      id: job.id,
      kind: task.kind,
      onRequest: (request) =>
        startCall(
          db,
          {
            role: "worker",
            agent: "worker",
            app: "words",
            reference: String(job.id),
            context:
              `任务 #${job.id} · 第 ${job.attempts} 次 · ${task.kind} · 模板 ${templateVersion} · notes` +
              (trial ? ` · P${trial.planId} · 第 ${trial.slot} 题去提示` : "") +
              (task.kind === "grade" && task.quizId ? ` · 题单 #${task.quizId}` : ""),
          },
          request,
        ),
      attempt: job.attempts,
      unit,
      signal: interrupt ? AbortSignal.any([signal, interrupt]) : signal,
      onTool,
      dbPath: location(db) ?? undefined,
      timeoutMs: options.timeoutMs,
    });
    transaction(db, () => {
      if (trial && task.kind === "quiz" && !checkReview(db, job.id, task, trial, result.text)) return;
      finish(db, job, task, result, unit);
    });
  } catch (error) {
    if (trial) {
      transaction(db, () => {
        if (trialActive(db, job.id)) {
          finishTrial(db, job.id, "unknown");
          hold(db, job.id, "试验结果未知，请用 /aoa:goals 核对。");
        } else {
          finishTrial(db, job.id, "stopped");
          queries.requeue(db, Date.now(), job.id);
        }
      });
      return;
    }
    if (task.kind === "chat_task") {
      hold(db, job.id, "操作结果未知，请核对词表后用 /aoa:inbox resolve " + job.id + " confirm 结束。");
      return;
    }
    if (smalltalk) {
      const message = signal.aborted ? "闲聊已取消" : error instanceof Error ? error.message : String(error);
      queries.failChat(db, message, Date.now(), job.id);
      return;
    }
    if (signal.aborted) {
      queries.requeue(db, Date.now(), job.id);
      return;
    }
    transaction(db, () => retry(db, job, error));
  }
}
