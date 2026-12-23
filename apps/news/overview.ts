import type { Notices } from "./database/notices.ts";

const oneLine = (text: unknown) =>
  String(text)
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu, " ")
    .trim();

/** 最近简报和兴趣清单。终端和 Telegram 看到的一样。 */
export function overview(store: Notices, reports = store.latestReports()) {
  const interests = store.interests().map(oneLine);
  return [
    reports.length ? "📰 最近简报" : "📰 暂无简报",
    ...reports.map((r) => `• #${r.job_id} · ${oneLine(r.topic)}（${new Date(r.updated).toLocaleString("zh-CN")}）`),
    `⭐ 兴趣：${interests.join("、") || "暂无，用 news add 机器人 添加"}`,
  ].join("\n");
}

export function unreadPreview(store: Notices, unread: number) {
  if (!unread) return "";
  const lines = store.unreadTitles(3).map((title) => `• ${oneLine(title)}`);
  if (unread > 3) lines.push(`还有 ${unread - 3} 份未读`);
  return lines.join("\n");
}
