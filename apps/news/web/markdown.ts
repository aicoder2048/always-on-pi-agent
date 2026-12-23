import { heatLabel } from "../heat.ts";
import type { Source } from "../types.ts";
import { fmtDay, siteName } from "./html-util.ts";

/** 标题来自外部网站，不能变成链接、标签或排版。 */
const literal = (text: string) => text.replace(/[\\`*_[\]<>~]/g, "\\$&");

function link(text: string, raw: string) {
  const url = URL.parse(raw);
  return url && ["https:", "http:"].includes(url.protocol) ? `[${text}](<${url.href}>)` : text;
}

function sourceLine(s: Source) {
  const day = s.published ? fmtDay(new Date(s.published)) : "日期未知";
  const place = siteName(s.url) + (s.origin === s.url ? "" : " 讨论");
  return `- ${link(literal(s.title), s.origin)}（${link(place, s.url)} · ${day} · ${heatLabel(s.heat)}）`;
}

/** 把入库的简报排成可以直接读的 Markdown。调研报告不是这个结构，返回空。 */
export function briefMarkdown(body: string, citations: Source[]) {
  const parts = body.split("\n\n");
  const starting = (label: string) =>
    parts.filter((part) => part.startsWith(label + " · ")).map((part) => part.slice(label.length + 3).split("\n"));
  const topics = starting("主题");
  const flashes = starting("快讯");
  if (!topics.length && !flashes.length) return;
  const cite = (refs = "") => {
    const ids = new Set(refs.split(" "));
    return citations.filter((s) => ids.has(`[${s.id}]`)).map(sourceLine).join("\n");
  };
  const field = (line: string) => {
    const [label, ...text] = line.split(" · ");
    return `**${label}**　${literal(text.join(" · "))}`;
  };
  return (
    [
      ...starting("标题").map(([title]) => "# " + literal(title)),
      ...starting("简报").map(([summary]) => literal(summary)),
      ...topics.flatMap(([title, ...lines]) => [
        "## " + literal(title),
        ...lines.slice(0, -1).map(field),
        cite(lines.at(-1)),
      ]),
      flashes.length && "## 快讯",
      ...flashes.flatMap(([title, text, refs]) => [`**${literal(title)}**　${literal(text)}`, cite(refs)]),
      ...starting("讨论范围").map(([text]) => "> 讨论范围：" + literal(text)),
    ]
      .filter(Boolean)
      .join("\n\n") + "\n"
  );
}
