import { clean, type Card } from "../../channels/tui/cards.ts";
import type { Row } from "../../runtime/app-api.ts";

/** 未读简报只给摘要，全文在网页看。 */
export function outboxCard(title: string, body: string, hasWeb: boolean): Card {
  const text = clean(body);
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const preview = lines.slice(0, 4).join("\n") || text;
  const rows: Row[] = [{ label: "简报摘要", text: preview }];
  if (lines.length > 4) {
    rows.push({
      label: "完整阅读",
      text: hasWeb
        ? "完整正文、来源引用与语音朗读请在 News 网页查看。"
        : "完整简报请启用本机网页或归档站查看。",
      tone: "muted",
    });
  }
  return {
    title,
    badge: "Outbox 通知",
    badgeTone: "brand",
    collapsible: true,
    rows,
    hint: hasWeb ? "/aoa:news open 打开 News 网页阅读与收听" : "/aoa:news 查看调研统计",
  };
}
