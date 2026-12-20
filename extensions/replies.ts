import type { DatabaseSync as DB } from "node:sqlite";
import type { Card } from "./cards.ts";
import { workerName } from "./config.ts";
import type { ChatActivity } from "./smalltalk.ts";

/**
 * 下一条可以自动显示的教练回复（Outbox 里 kind='info' 的未读输出）。
 * 学生在答题、批改中或正在打字时先不弹出。只看这两项，不用闲聊的那套条件：
 * 回复是学生自己要的，闲聊暂停、有未读练习或排队任务都不该挡住它。
 * 这里只读，显示成功后由调用方标记已读。
 */
export function nextReply(db: DB, activity: ChatActivity) {
  if (activity.answering || activity.busy) return;
  const row = db
    .prepare("SELECT id, body FROM outbox WHERE kind='info' AND status='unread' ORDER BY id LIMIT 1")
    .get();
  return row && { id: Number(row.id), body: String(row.body) };
}

export function replyCard(body: string): Card {
  return {
    title: `${workerName} · 回复`,
    badge: "Inbox → Worker → Outbox → TUI",
    rows: [{ text: body }],
    hint: "直接输入就能接着问",
  };
}

/** 写进主 Agent 上下文的文本。系统提示词里说明了这个前缀的含义。 */
export function replyMessage(body: string) {
  return `「${workerName}回复」${body}`;
}
