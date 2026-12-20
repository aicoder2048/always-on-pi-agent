import type { DatabaseSync as DB } from "node:sqlite";
import type { Unit } from "./memory.ts";

export type ChatActivity = { answering?: boolean; busy?: boolean };

export function chatSettings(db: DB, unit: Unit) {
  const row = db.prepare("SELECT policy, interval_ms FROM chat_settings WHERE unit=?").get(unit)!;
  const policy: "strict" | "relaxed" = row.policy === "relaxed" ? "relaxed" : "strict";
  const custom = row.interval_ms !== null;
  const interval = custom ? Number(row.interval_ms) : unit === "minute" ? 120_000 : 7_200_000;
  const firstDelay = !custom && unit === "minute" ? 30_000 : interval;
  return { policy, interval, firstDelay, custom };
}

export function chatBlocker(db: DB, unit: Unit, activity: ChatActivity, deliveringId = 0) {
  if (!db.prepare("SELECT 1 FROM timers WHERE id='smalltalk' AND paused=0").get())
    return "闲聊已暂停。输入 /timer chat resume 恢复。";
  if (activity.answering) return "正在答题或批改，请稍后再试。";
  if (activity.busy) return "前台正忙，请稍后再试。";
  const job = db
    .prepare("SELECT status FROM inbox WHERE status IN ('pending','running','waiting') LIMIT 1")
    .get();
  if (job)
    return job.status === "waiting"
      ? "有待审批任务，请用 /approvals 查看。"
      : "有任务排队或执行中，请稍后再试。";
  const { policy } = chatSettings(db, unit);
  const unread = db
    .prepare(
      `
    SELECT kind FROM outbox WHERE status='unread' AND id!=?
    AND (kind!='quiz' OR ?='strict') LIMIT 1
  `,
    )
    .get(deliveringId, policy);
  if (unread?.kind === "quiz") return "有未读练习。/outbox 查看，/timer chat relaxed 放宽。";
  if (unread) return "还有未读输出，请先用 /outbox 查看。";
}
