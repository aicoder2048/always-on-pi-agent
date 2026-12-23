import { queries } from "./database/queries.ts";
import type { Words as DB } from "./database/access.ts";
import type { Unit } from "./database/memory.ts";

export type ChatActivity = { answering?: boolean; busy?: boolean };

export function chatSettings(db: DB, unit: Unit) {
  const row = queries.chatSettings(db, unit)!;
  const policy: "strict" | "relaxed" = row.policy === "relaxed" ? "relaxed" : "strict";
  const custom = row.interval_ms !== null;
  const interval = custom ? Number(row.interval_ms) : unit === "minute" ? 120_000 : 7_200_000;
  const firstDelay = !custom && unit === "minute" ? 30_000 : interval;
  return { policy, interval, firstDelay, custom };
}

export function chatBlocker(db: DB, unit: Unit, activity: ChatActivity, deliveringId = 0) {
  if (!queries.chatActive(db)) return "闲聊已暂停。输入 /aoa:words open → 设置 恢复。";
  if (activity.answering) return "正在答题或批改，请稍后再试。";
  if (activity.busy) return "前台正忙，请稍后再试。";
  const job = queries.busy(db);
  if (job)
    return job.status === "waiting"
      ? "有待审批任务，请用 /aoa:alwayson inbox 查看。"
      : "有任务排队或执行中，请稍后再试。";
  const { policy } = chatSettings(db, unit);
  const unread = queries.unreadBlocker(db, deliveringId, policy);
  if (unread?.kind === "quiz") return "有未读练习。/aoa:alwayson inbox 查看，/aoa:words open → 设置 放宽。";
  if (unread) return "还有未读输出，请先用 /aoa:alwayson inbox 查看。";
}
