import type { Notices } from "../database/notices.ts";
import type { Hooks } from "./commands.ts";

export function completion(
  store: Notices,
  job: number,
  hooks: Hooks,
  site: string | undefined,
  manager: boolean,
  waits = true,
) {
  const row = store.result(job);
  if (!row) return false;
  const topic = String(row.topic)
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu, " ")
    .trim();
  const subject = `📋 主题：${topic} · #${job}`;
  switch (row.outcome) {
    case "quiet":
      return { text: `✅ 调研完成，没有新内容\n${subject}` };
    case "failed":
      return { text: `❌ 调研失败\n${subject}` };
    case "cancelled":
      return { text: `已停止调研\n${subject}` };
    case "report":
      break;
    default:
      return { text: `⚠️ 暂时无法确认调研结果\n${subject}` };
  }
  const report = Number(row.id);
  const at = Number(row.updated);
  const age = Date.now() - at;
  if (waits && !site && age >= 0 && age < 15_000 && hooks.sitePending?.()) return;
  if (waits && site && age >= 0 && age < 300_000 && hooks.audioPending(report)) return;
  const body = String(row.body);
  const minutes = Math.max(
    1,
    Math.ceil(
      (body.match(/\p{Script=Han}/gu)?.length ?? 0) / 400 + (body.match(/[a-z0-9]+/gi)?.length ?? 0) / 200,
    ),
  );
  const title = `${topic} · #${job}`;
  const topics = [...body.matchAll(/(?:^|\n\n)主题 · (.+)/g)].map(([, name]) => "• " + name);
  const flashes = [...body.matchAll(/(?:^|\n\n)快讯 · (.+)/g)].map(([, name]) => name);
  if (flashes.length) topics.push("快讯 · " + flashes.join("、"));
  const lines = [
    `📰 ${title}`,
    "",
    "✅ 调研完成",
    `📅 ${new Date(at).toLocaleString("zh-CN")}`,
    `📖 预计阅读 ${minutes} 分钟`,
  ];
  if (topics.length) lines.push("", ...topics);
  if (!site) {
    lines.push(`📁 全文在本机 · 在 Pi 中使用 /aoa:news open → 简报`);
    if (hooks.siteError?.())
      lines.push("⚠️ 私有网页暂未连接（请检查本机 Tailscale 状态及 443 端口），恢复后即可直接点击查看");
  }
  const keyboard = [[{ text: "📖 阅读完整报告", url: `${site}/${report}.html` }]];
  if (manager) keyboard.push([{ text: "📚 查看历史报告", url: `${site}/index.html` }]);
  return {
    text: lines.join("\n"),
    entities: [{ type: "bold", offset: "📰 ".length, length: title.length }],
    reply_markup: site ? { inline_keyboard: keyboard } : undefined,
  };
}
