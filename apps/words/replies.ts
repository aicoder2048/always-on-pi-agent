import type { Card } from "../../channels/tui/cards.ts";
import { workerName } from "../../core/config.ts";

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
