export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export const metadata = `<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; media-src 'self'; base-uri 'none'">`;

export function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : chars.slice(0, max).join("").trimEnd() + "…";
}

export function hue(topic: string): number {
  let h = 0;
  for (const c of topic.toLowerCase()) h = (h * 31 + c.codePointAt(0)!) % 360;
  return h;
}

const sources = new Map([
  ["local", "本地"],
  ["cli", "本地"],
  ["timer", "定时任务"],
  ["email", "邮件"],
  ["telegram", "Telegram"],
  ["github", "GitHub"],
]);

const sites = new Map([
  ["news.ycombinator.com", "Hacker News"],
  ["dev.to", "DEV"],
  ["www.v2ex.com", "V2EX"],
  ["juejin.cn", "掘金"],
  ["www.youtube.com", "YouTube"],
  ["www.reddit.com", "Reddit"],
  ["x.com", "X"],
  ["www.xiaohongshu.com", "小红书"],
]);

export function siteName(url: string): string {
  const host = URL.parse(url)?.hostname ?? "";
  return sites.get(host) ?? (host || "未知来源");
}

export function sourceLabel(value: string): string {
  return sources.get(value) ?? value;
}

export const fmtDate = new Intl.DateTimeFormat("zh-CN", { dateStyle: "long" }).format;

export const fmtDay = new Intl.DateTimeFormat("zh-CN", { month: "long", day: "numeric" }).format;

export function fmtDateTime(d: Date): string {
  return `${fmtDate(d)} ${d.toTimeString().slice(0, 5)}`;
}
