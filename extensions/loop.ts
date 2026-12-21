import type { DatabaseSync as DB } from "node:sqlite";
import { wordsEnabled } from "./config.ts";
import { finishTrial, closeFailedGrades, endTrial, trialActive } from "./goals.ts";
import { bindReview, checkReview, instruction, stillAllowed } from "./review-trial.ts";
import { claim, enqueue, expireSmalltalk, mail, transaction, type Job } from "./db.ts";
import { dueWords, type Review, type Unit } from "./memory.ts";
import { preparePrompt, type Task, type QuizSource } from "./prompts.ts";
import { chatBlocker, chatSettings, type ChatActivity } from "./smalltalk.ts";
import { startCall } from "./calls.ts";
import { runWorker } from "./worker-runner.ts";

function nextCheck(unit: Unit, now: number, previous = now) {
  if (unit === "minute") return previous + (Math.floor((now - previous) / 60_000) + 1) * 60_000;
  const date = new Date(now);
  date.setHours(19, 0, 0, 0);
  if (date.getTime() <= now) date.setDate(date.getDate() + 1);
  return date.getTime();
}

function hold(db: DB, id: number, reason: string) {
  db.prepare("UPDATE inbox SET status='unknown', error=?, updated=? WHERE id=?").run(reason, Date.now(), id);
}

export function initialize(db: DB, unit: Unit) {
  db.exec("UPDATE model_calls SET state='结果未知' WHERE state='调用中'");
  if (!wordsEnabled()) return;
  transaction(db, () => {
    closeFailedGrades(db);
    const plans = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='goal_plans'").get();
    for (const row of db.prepare("SELECT id,kind FROM inbox WHERE status='running'").all()) {
      const id = Number(row.id);
      if (plans && row.kind === "quiz" && finishTrial(db, id, "unknown"))
        hold(db, id, "试验结果未知，请用 /goals 核对。");
      if (row.kind === "chat_task")
        hold(db, id, "操作结果未知，请核对词表后用 /status resolve " + id + " confirm 结束。");
    }
    db.prepare(
      "UPDATE inbox SET status='pending', updated=? WHERE status='running' AND kind IN ('quiz','grade')",
    ).run(Date.now());
  });
  const now = Date.now();
  db.prepare("INSERT OR IGNORE INTO chat_settings(unit) VALUES (?)").run(unit);
  const { interval, firstDelay } = chatSettings(db, unit);
  const reviewInterval = unit === "minute" ? 60_000 : 86_400_000;
  const switched = db.prepare("SELECT 1 FROM timers WHERE id='review' AND every_ms!=?").get(reviewInterval);
  expireSmalltalk(db);

  db.prepare(
    `
    INSERT INTO timers(id, kind, due, every_ms) VALUES
      ('review', 'quiz', ?, ?),
      ('smalltalk', 'smalltalk', ?, ?)
    ON CONFLICT(id) DO UPDATE SET due=excluded.due, every_ms=excluded.every_ms
    WHERE timers.every_ms != excluded.every_ms OR (timers.id='smalltalk' AND (timers.due<=? OR ?))
  `,
  ).run(nextCheck(unit, now), reviewInterval, now + firstDelay, interval, now, Number(!!switched));
}

export function queueQuiz(db: DB, source: QuizSource = "command") {
  if (!wordsEnabled()) return;
  const existing = db
    .prepare(
      `
    SELECT 1 FROM inbox WHERE kind IN ('quiz','grade') AND status IN ('pending','running','waiting','unknown')
    UNION ALL SELECT 1 FROM outbox WHERE kind='quiz' AND status='unread'
  `,
    )
    .get();
  if (existing) return;
  const words = dueWords(db);
  if (words.length) return enqueue(db, { kind: "quiz", words, source });
}

type TickOptions = ChatActivity & {
  onTrial?(id: number, abort: AbortController): void;
  chatSignal?: AbortSignal;
  timeoutMs?: number;
};

function checkTimers(db: DB, unit: Unit, activity: ChatActivity) {
  const now = Date.now();
  const timers = db.prepare("SELECT id, due FROM timers WHERE paused=0 AND due<=?").all(now);
  if (!timers.length) return;
  transaction(db, () => {
    const review = timers.find((timer) => timer.id === "review");
    if (review) {
      if (!activity.answering) queueQuiz(db, "timer");
      db.prepare("UPDATE timers SET due=? WHERE id='review'").run(nextCheck(unit, now, Number(review.due)));
    }
    if (!timers.some((timer) => timer.id === "smalltalk")) return;
    db.prepare("UPDATE timers SET due=?+every_ms WHERE id='smalltalk'").run(now);
    if (!chatBlocker(db, unit, activity)) enqueue(db, { kind: "smalltalk", source: "timer" });
  });
}

function finishGrade(db: DB, job: Job, words: Review[], text: string, unit: Unit) {
  const marks = db
    .prepare(
      `
    SELECT word, correct, stage, mastered, due, updated FROM marks JOIN progress USING(word) WHERE job_id=?
  `,
    )
    .all(job.id);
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
    db.prepare("UPDATE inbox SET missed=1, status='pending', updated=? WHERE id=?").run(Date.now(), job.id);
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
  if (
    task.kind === "smalltalk" &&
    !db.prepare("SELECT 1 FROM inbox WHERE id=? AND status='running'").get(job.id)
  )
    return;
  const { blocked, text, stderr } = result;
  if (blocked) {
    const action = JSON.stringify(blocked);
    db.prepare("UPDATE inbox SET status='waiting', pending_action=?, error=?, updated=? WHERE id=?").run(
      action,
      stderr || null,
      Date.now(),
      job.id,
    );
    mail(
      db,
      job.id,
      "approval",
      `✋ 任务 #${job.id} 等你批准：${action}\n/approve ${job.id} 或 /deny ${job.id}`,
    );
    return;
  }
  if (task.kind === "grade") {
    if (!finishGrade(db, job, task.words, text, unit)) return;
    if (task.quizId) endTrial(db, task.quizId, "graded", job.id);
  } else {
    mail(db, job.id, task.kind === "chat_task" ? "info" : task.kind, text);
  }
  db.prepare("UPDATE inbox SET status='done', error=?, updated=? WHERE id=?").run(
    stderr || null,
    Date.now(),
    job.id,
  );
}

function retry(db: DB, job: Job, error: unknown) {
  const now = Date.now();
  const failed = job.failures + 1 >= 3;
  const message = error instanceof Error ? error.message : String(error);
  db.prepare(
    `
    UPDATE inbox SET status=?, failures=failures+1, error=?, updated=?, retry_at=? WHERE id=?
  `,
  ).run(failed ? "failed" : "pending", message, now, now + 1000 * 2 ** job.failures, job.id);
  if (failed) closeFailedGrades(db);
  if (failed) mail(db, job.id, "info", `任务 #${job.id} 试了 3 次仍失败。请用 /status 查看原因。`);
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
  const claimed = transaction(db, () => {
    const job = claim(db);
    if (!job) return;
    const task: Task = JSON.parse(job.payload);
    return { job, task, trial: bindReview(db, job.id, task) };
  });
  if (!claimed) return;
  const { job, task, trial } = claimed;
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
            reference: String(job.id),
            context:
              `任务 #${job.id} · 第 ${job.attempts} 次 · ${task.kind} · 模板 ${templateVersion} · notes` +
              (trial ? ` · P${trial.planId} · 第 ${trial.slot} 题去提示` : "") +
              (task.kind === "grade" && task.quizId ? ` · 题单 #${task.quizId}` : ""),
          },
          request,
        ),
      grants: JSON.parse(job.grants),
      unit,
      signal: interrupt ? AbortSignal.any([signal, interrupt]) : signal,
      onTool,
      dbPath: db.location() ?? undefined,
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
          hold(db, job.id, "试验结果未知，请用 /goals 核对。");
        } else {
          finishTrial(db, job.id, "stopped");
          db.prepare("UPDATE inbox SET status='pending',updated=? WHERE id=?").run(Date.now(), job.id);
        }
      });
      return;
    }
    if (task.kind === "chat_task") {
      hold(db, job.id, "操作结果未知，请核对词表后用 /status resolve " + job.id + " confirm 结束。");
      return;
    }
    if (smalltalk) {
      const message = signal.aborted ? "闲聊已取消" : error instanceof Error ? error.message : String(error);
      db.prepare(
        "UPDATE inbox SET status='failed', failures=1, error=?, updated=? WHERE id=? AND status='running'",
      ).run(message, Date.now(), job.id);
      return;
    }
    if (signal.aborted) {
      db.prepare("UPDATE inbox SET status='pending', updated=? WHERE id=?").run(Date.now(), job.id);
      return;
    }
    transaction(db, () => retry(db, job, error));
  }
}
