import type { Report } from "./reports.ts";
import { heatLabel } from "../heat.ts";
import { clip, escapeHtml, fmtDateTime, fmtDay, hue, metadata, siteName, sourceLabel } from "./html-util.ts";
import { themeHead, themeToggle } from "./theme.ts";

export interface Block {
  k: number;
  text: string;
}

export interface Cue {
  start: number;
  end: number;
  k: number;
}

interface Finding {
  id: string;
  lead: string;
}

interface Section {
  id: string;
  heading: string;
  kind: string;
  html: string;
  findings: Finding[];
}

export interface ParsedReport {
  readingMinutes: number;
  title: string;
  lang: "zh" | "en";
  sections: Section[];
  findings: Finding[];
  blocks: Block[];
  headline: string;
  excerpt: string;
  sinceLast: string;
  links: number;
}

function speakable(text: string) {
  return text
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{FE0F}\u{200D}\u{20E3}]/gu, "")
    .replace(/\s+/g, " ")
    .replace(/\s+([，。！？；：、,.!?;:）)」』”])/g, "$1")
    .trim();
}

// Plain-text report snapshots contain historical conclusions and follow-up conditions.
// Only citation rows from this task can supply external links, never text from the model.
export function parseReport(report: Report): ParsedReport {
  const { body, summary, citations, previous } = report;
  const parts = body.split(/\r?\n\r?\n/);
  const articleTitle = parts[1]?.match(/^标题 · (.+)$/)?.[1];
  const title = articleTitle || report.question || report.topic;
  const blocks: Block[] = [];
  const sections: Section[] = [];
  const findings: Finding[] = [];
  const links = new Set<string>();
  const say = (line: string) => {
    const text = speakable(line);
    const k = blocks.length;
    if (text) blocks.push({ k, text });
    return text ? `class="say" data-say="${k}"` : "";
  };
  function section(heading: string, kind = "", spoken = heading) {
    const id = `s-${sections.length + 1}`;
    const html = `<h2 id="${id}" ${say(spoken)}>${escapeHtml(heading)}</h2>`;
    const part: Section = { id, heading, kind, html, findings: [] };
    sections.push(part);
    return part;
  }
  function paragraph(text: string) {
    return `<p ${say(text)}>${escapeHtml(text).replaceAll("\n", "<br>")}</p>`;
  }
  function link(raw: string, label: string) {
    const url = URL.parse(raw);
    if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password)
      return escapeHtml(label);
    links.add(url.href);
    return `<a href="${escapeHtml(url.href)}" rel="noopener noreferrer">${escapeHtml(label)}</a>`;
  }
  function point(part: Section, lead: string, text: string, refs = "") {
    const id = "f-" + (findings.length + 1);
    const finding = { id, lead: clip(lead, 60) };
    findings.push(finding);
    part.findings.push(finding);
    const spoken = lead + (/[。！？.!?]$/.test(lead) ? " " : "。") + text;
    const number = String(findings.length).padStart(2, "0");
    part.html += `<article class="finding" id="${id}"><span class="num">${number}</span>
      <div ${articleTitle ? say(spoken) : ""}><h3 ${articleTitle ? "" : say(lead)}>${escapeHtml(lead)}</h3><p ${articleTitle ? "" : say(text)}>${escapeHtml(text)}${refs}</p></div></article>`;
  }

  /** 简报的一个主题。热度和日期取自材料，不朗读。 */
  function topic(part: Section, lead: string, lines: string[][], cited: Report["citations"]) {
    const id = "f-" + (findings.length + 1);
    const finding = { id, lead: clip(lead, 60) };
    findings.push(finding);
    part.findings.push(finding);
    const heading = say(lead);
    const text = lines
      .map(([label, value]) => `<p ${say(value)}><b>${escapeHtml(label)}</b>　${escapeHtml(value)}</p>`)
      .join("");
    part.html += `<article class="finding" id="${id}"><span class="num">${String(findings.length).padStart(2, "0")}</span>
      <div><h3 ${heading}>${escapeHtml(lead)}</h3>${text}${sourceList(cited)}</div></article>`;
  }

  function sourceList(cited: Report["citations"]) {
    const from = cited
      .map((s) => {
        const day = s.published ? fmtDay(new Date(s.published)) : "日期未知";
        const place = siteName(s.url) + (s.origin === s.url ? "" : " 讨论");
        return `<li>${link(s.origin, `[${s.id}] ${s.title}`)}<br><small>${link(s.url, place)} · ${day} · ${heatLabel(s.heat)}</small></li>`;
      })
      .join("");
    return `<ul class="heat">${from}</ul>`;
  }

  say(title);
  const intro = section("概览", "overview", articleTitle ? "概览" : "简报");
  intro.html += paragraph(summary);
  if (previous) intro.html += `<p class="prev-link"><a href="${previous}.html">上份报告</a></p>`;
  const content = parts.filter(
    (part) =>
      part &&
      !part.startsWith("任务 #") &&
      !part.startsWith("上份报告 R") &&
      part !== "简报 · " + summary &&
      !citations.some((s) => part.startsWith(`[${s.id}] `)),
  );
  const later = content.findIndex((part) => part.startsWith("后续建议 · "));
  const follow =
    later < 0
      ? ""
      : content
          .splice(later)
          .join("\n")
          .replace(/^后续建议 · /, "");
  const changes =
    content.find((part) => part.startsWith("新证据与变化 · "))?.slice("新证据与变化 · ".length) ?? "";
  let excerpt = "";
  if (articleTitle) {
    if (previous && changes) {
      intro.html += `<div class="callout"><div ${say("自上次以来。" + changes)}><b>🔄 自上次以来</b>${escapeHtml(changes)}</div></div>`;
    }
    const groups = [
      ["热点", "🔥 热点", "hot"],
      ["观点与争议", "💬 观点与争议", "voices"],
      ["新进展", "🆕 新进展", "new"],
      ["值得关注", "👀 值得关注", "watch"],
    ];
    for (const [key, heading, kind] of groups) {
      const items = content.filter((p) => p.startsWith(key + " · "));
      if (!items.length) continue;
      const group = section(heading, kind);
      for (const item of items) {
        const [lead, text, ids] = item.slice((key + " · ").length).split(/\r?\n/);
        if (!text || !ids) continue;
        const cited = new Set(ids.split(" "));
        const refs = citations
          .filter((s) => cited.has(`[${s.id}]`))
          .map((s) => link(s.url, `[${s.id}]`))
          .join(" ");
        point(group, lead, text, refs ? ` <sup>${refs}</sup>` : "");
        excerpt ||= text;
      }
    }
    const topics = content.filter((p) => p.startsWith("主题 · "));
    if (topics.length) {
      const group = section("本期主题", "hot");
      for (const item of topics) {
        const lines = item.split(/\r?\n/);
        const ids = new Set(lines.pop()!.split(" "));
        const [lead, ...rest] = lines.map((text) => text.slice(text.indexOf(" · ") + 3));
        topic(group, lead, lines.slice(1).map((text, i) => [text.split(" · ")[0], rest[i]]), citations.filter((s) => ids.has(`[${s.id}]`)));
        excerpt ||= rest[0];
      }
    }
    const flashes = content.filter((p) => p.startsWith("快讯 · "));
    if (flashes.length) {
      const group = section("快讯", "flash");
      for (const item of flashes) {
        const [lead, text, refs] = item.slice("快讯 · ".length).split(/\r?\n/);
        const ids = new Set(refs.split(" "));
        group.html += `<p ${say(lead + "。" + text)}><b>${escapeHtml(lead)}</b>　${escapeHtml(text)}</p>`;
        group.html += sourceList(citations.filter((s) => ids.has(`[${s.id}]`)));
        excerpt ||= text;
      }
    }
    const coverage = content.find((part) => part.startsWith("讨论范围 · "));
    if (coverage) section("讨论范围", "coverage").html += paragraph(coverage.slice("讨论范围 · ".length));
    const background = content.filter((part) => /^(此前判断|需要核实) · /.test(part));
    if (report.question) background.unshift(report.question);
    if (!previous && changes) background.push("新证据与变化 · " + changes);
    if (background.length)
      sections.at(-1)!.html +=
        `<details><summary>调研记录</summary><p>${background.map(escapeHtml).join("<br>")}</p></details>`;
  } else {
    // Old recordings have separate cues for headings and text, including the quoted material.
    let group: Section | undefined;
    for (const part of content) {
      const match = /^(此前判断|需要核实|新证据与变化) · ([^]*)$/.exec(part);
      group ??= section("本期发现", "hot", "");
      point(group, match?.[1] ?? "正文", match?.[2] ?? part);
    }
  }
  if (citations.length) {
    const support = section("引用材料", "references", articleTitle ? "" : "引用材料");
    for (const s of citations) {
      const origin = s.origin === s.url ? "" : " · " + link(s.origin, "原始出处");
      const comments = s.comments
        ? `<p>原帖评论</p><ul>${s.comments.map((text) => `<li>${escapeHtml(text)}</li>`).join("")}</ul>`
        : "";
      support.html += `<details><summary><span ${articleTitle ? "" : say(s.title)}>[${escapeHtml(s.id)}] ${escapeHtml(s.title)}</span></summary>
        <p>${escapeHtml(s.published || "日期未知")} · ${link(s.url, "查看讨论")}${origin}</p>
        ${articleTitle ? "<p>" + escapeHtml(s.excerpt) + "</p>" : paragraph(s.excerpt)}${comments}</details>`;
    }
  }
  if (follow) section("后续建议", "follow").html += paragraph(follow);
  const prose = blocks.map((b) => b.text).join(" ");
  const cjk = (prose.match(/[\u3400-\u9fff]/g) ?? []).length;
  const words = (prose.match(/[A-Za-z]+/g) ?? []).length;
  return {
    title,
    lang: cjk > 0.3 * (cjk + words) ? "zh" : "en",
    readingMinutes: Math.max(1, Math.ceil(cjk / 400 + words / 200)),
    sections,
    findings,
    blocks,
    headline: articleTitle ? findings[0]?.lead || clip(summary, 120) : clip(summary, 120),
    excerpt: clip(excerpt || (previous ? "" : changes), 120),
    sinceLast: previous ? clip(changes, 120) : "",
    links: links.size,
  };
}

const PAGE_CSS = `
* { box-sizing: border-box; }
html { scroll-padding-top: calc(76px + env(safe-area-inset-top)); scroll-behavior: smooth; }
body {
  overflow-wrap: anywhere; overflow-x: clip; margin: 0;
  font-size: 16.5px; line-height: 1.8; -webkit-font-smoothing: antialiased;
  --tc: hsl(var(--h, 172) var(--s) var(--l));
  --tsoft: hsl(var(--h, 172) var(--s) var(--soft));
}
a { color: var(--accent); text-decoration: none; border-bottom: 1px solid transparent; transition: border-color .15s; }
.read-progress {
  position: fixed; top: 0; left: 0; height: 2.5px; width: 0%;
  background: linear-gradient(90deg, var(--accent), var(--tc));
  z-index: 40; transition: width .08s linear; pointer-events: none;
}

.bar {
  position: sticky; top: 0; z-index: 20;
  padding-top: env(safe-area-inset-top);
  backdrop-filter: blur(14px); -webkit-backdrop-filter: blur(14px);
  background: var(--bar-bg); border-bottom: 1px solid var(--line);
}
.bar-in {
  max-width: 1360px; margin: 0 auto; padding: 10px 28px;
  display: flex; align-items: center; gap: 8px; min-height: 58px; flex-wrap: nowrap;
}
.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  padding: 7px 13px; border-radius: 999px; border: 1px solid var(--line);
  background: var(--card); color: var(--fg); font: 500 13px/1 var(--font-body);
  cursor: pointer; white-space: nowrap; flex: none;
  transition: border-color .15s, background-color .15s, color .15s;
  -webkit-tap-highlight-color: transparent;
}
.btn.off { opacity: .35; pointer-events: none; }
.btn.primary { background: var(--accent); color: var(--accent-fg); border-color: var(--accent); }
.bar-title {
  flex: 1; min-width: 0; margin: 0 8px; font-weight: 600; font-size: 14px;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  opacity: 0; transition: opacity .2s;
}
.scrolled .bar-title { opacity: 1; }
.bar-spacer { display: none; flex: 1; min-width: 0; }
.drawer-trigger { display: none; }
.d-lbl-short { display: none; }
.say-short { display: none; }

.wrap {
  max-width: 1360px; margin: 0 auto;
  padding: 28px 28px calc(156px + env(safe-area-inset-bottom));
}
.layout {
  display: grid;
  grid-template-columns: 230px minmax(0, 1fr) 250px;
  gap: 36px; align-items: start;
}

.rail-left, .rail-right {
  position: sticky; top: calc(78px + env(safe-area-inset-top));
  max-height: calc(100dvh - 98px); overflow-y: auto;
  display: flex; flex-direction: column; gap: 14px; font-size: 13.5px; min-width: 0;
}
.panel {
  background: var(--card); border: 1px solid var(--line); border-radius: 15px; padding: 15px 16px;
  box-shadow: var(--shadow);
}
.panel h4 {
  margin: 0 0 10px; font-size: 11px; color: var(--muted);
  letter-spacing: .1em; text-transform: uppercase; font-weight: 700;
}
.rail-back {
  display: flex; align-items: center; gap: 7px; padding: 10px 14px;
  background: var(--card); border: 1px solid var(--line); border-radius: 12px;
  color: var(--fg); font-size: 13px; font-weight: 500; box-shadow: var(--shadow);
}
.toc a {
  display: block; color: var(--muted); padding: 4px 0 4px 10px;
  border-left: 2px solid transparent; line-height: 1.45; font-size: 13px;
}
.toc a.sub { padding-left: 20px; font-size: 12px; }
.toc a.on { color: var(--fg); border-left-color: var(--accent); font-weight: 500; }

.rail-neighbors { display: flex; flex-direction: column; gap: 8px; }
.nb-link {
  display: flex; flex-direction: column; gap: 2px; padding: 9px 11px;
  border: 1px solid var(--line-soft); border-radius: 10px; background: var(--card2);
  color: var(--fg); font-size: 12.5px; line-height: 1.38;
}
.nb-link small { font-size: 11px; color: var(--muted); }
.nb-link span { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }

.stat-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin-bottom: 12px; }
.stat-box {
  background: var(--card2); border: 1px solid var(--line-soft); border-radius: 11px;
  padding: 10px 8px; text-align: center;
}
.stat-box b { display: block; font-size: 19px; line-height: 1.2; color: var(--accent); font-variant-numeric: tabular-nums; }
.stat-box span { font-size: 11px; color: var(--muted); }
.meta-list { display: flex; flex-direction: column; gap: 8px; border-top: 1px solid var(--line-soft); padding-top: 11px; font-size: 12.5px; }
.meta-row { display: flex; justify-content: space-between; align-items: baseline; gap: 10px; }
.meta-row span { color: var(--muted); flex: none; }
.meta-row strong, .meta-row a { color: var(--fg); font-weight: 500; text-align: right; min-width: 0; font-variant-numeric: tabular-nums; }
.meta-row a { color: var(--accent); }
.kbd-hints { font-size: 12px; color: var(--muted); line-height: 1.85; }
.kbd-hints div { display: flex; justify-content: space-between; gap: 8px; }
kbd { font: 11px ui-monospace, SFMono-Regular, Menlo, monospace; border: 1px solid var(--line); border-radius: 4px; padding: 1px 5px; background: var(--card2); color: var(--fg); }

.content {
  width: 100%; max-width: 72ch; justify-self: center; min-width: 0; overflow-wrap: anywhere;
}
.brief-head {
  padding: 4px 0 22px; margin: 0 0 24px; border-bottom: 1px solid var(--line);
}
.kicker-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 10px; }
.kicker {
  display: inline-flex; align-items: center; gap: 6px;
  color: var(--accent); font-size: 12px; font-weight: 700; letter-spacing: .07em; text-transform: uppercase;
}
.topic-badge {
  display: inline-flex; align-items: center; padding: 2px 10px; border-radius: 999px;
  font-size: 12px; font-weight: 600; color: var(--tc); background: var(--accent-soft);
}
h1 {
  font-family: var(--font-head); font-size: clamp(26px, 3.4vw, 38px); line-height: 1.24;
  margin: 0 0 14px; letter-spacing: -.02em; font-weight: 600;
}
.brief-meta {
  display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px;
  color: var(--muted); font-size: 13px; font-variant-numeric: tabular-nums;
}
.brief-meta .dot { opacity: .45; }
.brief-meta .mob-only { display: none; }

.tldr {
  background: var(--card); border: 1px solid var(--line); border-top: 3px solid var(--accent);
  border-radius: 15px; padding: 18px 22px; margin: 0 0 28px; box-shadow: var(--shadow);
}
.tldr h2 {
  margin: 0 0 10px !important; font-size: 12px !important; color: var(--muted);
  letter-spacing: .09em; font-family: var(--font-body) !important; text-transform: uppercase; font-weight: 700;
}
.tldr h2::before { display: none !important; }
.tldr ol { margin: 0; padding: 0; list-style: none; counter-reset: t; display: grid; gap: 9px; }
.tldr li { counter-increment: t; display: flex; gap: 10px; align-items: baseline; font-size: 15px; line-height: 1.55; }
.tldr li::before {
  content: counter(t); flex: none; width: 22px; height: 22px; border-radius: 50%;
  display: inline-grid; place-items: center; background: var(--accent-soft); color: var(--accent);
  font: 700 11.5px/1 var(--font-body); transform: translateY(-1px);
}
.tldr a { color: var(--fg); }

.content h2 {
  font-family: var(--font-head); font-size: 22px; margin: 36px 0 14px;
  display: flex; align-items: center; gap: 10px; line-height: 1.35;
}
.content h2::before {
  content: ""; width: 4px; height: 20px; border-radius: 3px;
  background: linear-gradient(var(--accent), var(--tc)); flex: none;
}
.finding {
  position: relative; background: var(--card); border: 1px solid var(--line);
  border-left: 3.5px solid var(--accent); border-radius: 14px;
  padding: 19px 22px 17px 64px; margin: 0 0 14px; box-shadow: var(--shadow);
  transition: transform .15s, box-shadow .15s;
}
.finding:first-of-type { background: linear-gradient(145deg, var(--accent-soft), var(--card) 52%); }
.finding .num {
  position: absolute; left: 18px; top: 20px; width: 32px; height: 32px; border-radius: 9px;
  display: grid; place-items: center; background: var(--accent); color: var(--accent-fg);
  font: 700 12.5px/1 var(--font-body); font-variant-numeric: tabular-nums;
}
[data-theme="ink"] .finding .num {
  background: transparent; color: var(--accent); border: 1.5px solid var(--accent);
  border-radius: 4px; font-family: var(--font-head);
}
.finding h3 { font-family: var(--font-head); font-size: 18px; line-height: 1.45; margin: 1px 0 6px; font-weight: 600; }
.finding p { margin: 0; color: var(--muted); }
.finding p + p { margin-top: 8px; }
.heat { margin: 10px 0 0; padding: 0; list-style: none; font-size: .86em; color: var(--muted); }
.heat li + li { margin-top: 6px; }
.finding sup { font-size: .78em; white-space: normal; }
.finding sup a { display: inline-block; padding: 1px 5px; border-radius: 5px; font-weight: 600; }

.callout {
  background: var(--accent-soft); border-left: 3.5px solid var(--accent);
  border-radius: 12px; padding: 14px 17px; margin: 14px 0 6px;
}
.callout b { display: block; color: var(--accent); font-size: 13px; margin-bottom: 4px; }
.prev-link { margin-top: 8px; font-size: 14px; }
.content details { margin: .65em 0; font-size: 14.5px; color: var(--muted); }
.content summary { cursor: pointer; color: var(--accent); font-weight: 500; padding: 4px 0; }
.sec-flash, .sec-coverage, .sec-references, .sec-follow { font-size: 14.5px; }
.content .sec-flash h2, .content .sec-coverage h2, .content .sec-references h2, .content .sec-follow h2 { font-size: 18px; margin-top: 28px; }
.sec-references details { border-bottom: 1px solid var(--line-soft); padding: 8px 0 11px; }
.content > section > p { color: var(--muted); }
.sec-overview strong { color: var(--fg); margin-right: .3em; }
.sec-overview {
  background: linear-gradient(145deg, var(--accent-soft), var(--card) 72%);
  border: 1px solid var(--line); border-radius: 15px; padding: 6px 22px 16px; margin-bottom: 14px;
}
.sec-overview h2 { margin-top: 14px !important; }
.content > .sec-overview > p { color: var(--fg); font-size: 16.5px; }

.mob-nav { display: none; margin-top: 32px; gap: 10px; }
.foot {
  margin-top: 44px; padding-top: 18px; border-top: 1px solid var(--line);
  color: var(--muted); font-size: 13px; display: flex; justify-content: space-between; flex-wrap: wrap; gap: 8px;
}

.say { transition: background-color .22s, box-shadow .22s; }
.player-open .say { cursor: pointer; }
.say.speaking { background: var(--mark) !important; box-shadow: 0 0 0 4px var(--mark); border-radius: 8px; }
.player {
  position: fixed; left: 50%; bottom: calc(18px + env(safe-area-inset-bottom));
  transform: translateX(-50%); z-index: 30; display: none; flex-direction: column; gap: 8px;
  width: min(720px, calc(100% - 24px)); background: linear-gradient(var(--card), var(--card)), var(--bg); border: 1px solid var(--line);
  border-radius: 18px; padding: 11px 16px; box-shadow: var(--shadow-lg); font-size: 13px;
}
.player.on { display: flex; }
.player-sub {
  font-size: 13px; color: var(--fg); background: var(--card2); border-radius: 10px;
  padding: 7px 12px; line-height: 1.5; max-height: 3.4em; overflow: hidden;
  text-overflow: ellipsis; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
}
.player-sub:empty { display: none; }
.player-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.player input[type=range] { flex: 1 1 140px; min-width: 100px; accent-color: var(--accent); height: 28px; }
.player .t { color: var(--muted); font-variant-numeric: tabular-nums; min-width: 78px; text-align: center; font-size: 12px; }
.player .src { color: var(--muted); font-size: 11.5px; }

/* Mobile slide-up drawer for 目录 & 简报统计 */
.drawer-backdrop {
  position: fixed; inset: 0; z-index: 45; background: rgba(10, 16, 15, .48);
  opacity: 0; pointer-events: none; transition: opacity .2s ease;
}
.drawer-backdrop.open { opacity: 1; pointer-events: auto; }
.drawer {
  position: fixed; left: 0; right: 0; bottom: 0; z-index: 50;
  max-height: 82dvh; background: linear-gradient(var(--card), var(--card)), var(--bg); border-top: 1px solid var(--line);
  border-radius: 20px 20px 0 0; box-shadow: var(--shadow-lg);
  display: flex; flex-direction: column;
  transform: translateY(102%); transition: transform .24s cubic-bezier(.22, 1, .36, 1);
  padding-bottom: env(safe-area-inset-bottom);
}
.drawer.open { transform: translateY(0); }
.drawer-head {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  padding: 14px 16px 12px; border-bottom: 1px solid var(--line-soft); flex: none;
}
.drawer-head h3 { margin: 0; font-size: 15px; font-weight: 600; font-family: var(--font-body); }
.drawer-body { overflow-y: auto; -webkit-overflow-scrolling: touch; padding: 14px 16px 22px; display: flex; flex-direction: column; gap: 18px; }
.drawer-sec h4 { margin: 0 0 10px; font-size: 11.5px; color: var(--muted); letter-spacing: .09em; text-transform: uppercase; font-weight: 700; }
.drawer-toc a {
  display: flex; align-items: center; min-height: 44px; padding: 6px 10px;
  border-radius: 10px; color: var(--fg); font-size: 14.5px; line-height: 1.35;
}
.drawer-toc a.d-sub { padding-left: 24px; color: var(--muted); font-size: 13.5px; }

@media (hover: hover) {
  a:hover { border-bottom-color: var(--accent); }
  a.btn:hover, .btn:hover { border-color: var(--accent); background: var(--card2); border-bottom-color: var(--accent); }
  .btn.primary:hover { filter: brightness(1.06); background: var(--accent); }
  .rail-back:hover { border-color: var(--accent); background: var(--card2); }
  .nb-link:hover { border-color: var(--accent); }
  .toc a:hover { color: var(--fg); border-left-color: var(--accent); border-bottom-color: transparent; }
  .tldr a:hover { color: var(--accent); }
  .finding:hover { transform: translateY(-1px); box-shadow: var(--shadow-lg); }
  .player-open .say:hover { background: color-mix(in srgb, var(--mark) 55%, transparent); border-radius: 8px; }
  .drawer-toc a:hover { background: var(--card2); border-bottom-color: transparent; }
}
@media (hover: none) {
  .kbd-hints, .kbd-hint { display: none !important; }
}

@media (max-width: 1099px) and (min-width: 901px) {
  .wrap { padding: 24px 20px calc(156px + env(safe-area-inset-bottom)); }
  .layout { grid-template-columns: 220px minmax(0, 1fr); gap: 28px; }
  .rail-right { grid-column: 2; position: static; max-height: none; }
  .stat-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); }
}

@media (max-width: 900px) {
  .bar-in { padding: 6px 12px; gap: 6px; min-height: 56px; }
  .bar-nav, .bar-title { display: none !important; }
  .bar-spacer { display: block; }
  .drawer-trigger { display: inline-flex; }
  .btn { min-height: 44px; min-width: 44px; padding: 0 11px; font-size: 13px; }
  .btn .lbl { display: none; }
  .view-btn .lbl { display: inline; }
  .bar .theme-toggle { min-width: 44px; padding: 0 10px; }
  .bar .theme-toggle .t-lbl { display: none; }
  .say-full { display: none; }
  .say-short { display: inline; }

  .wrap { padding: 14px 16px calc(164px + env(safe-area-inset-bottom)); }
  .layout { display: block; }
  .rail-left, .rail-right { display: none; }
  .content { max-width: 100%; }
  .brief-head { padding: 2px 0 16px; margin: 0 0 18px; }
  h1 { font-size: clamp(23px, 6.2vw, 30px); margin: 0 0 10px; }
  .brief-meta { font-size: 12.5px; gap: 4px 8px; }
  .brief-meta .mob-only { display: inline; }

  .tldr { padding: 15px 16px; margin: 0 0 22px; }
  .sec-overview { padding: 4px 16px 14px; }
  .finding { padding: 16px 16px 15px 52px; border-radius: 13px; }
  .finding .num { left: 13px; top: 17px; width: 28px; height: 28px; font-size: 12px; }
  .finding sup {
    display: inline-flex; flex-wrap: wrap; gap: 6px; margin-left: 6px;
    vertical-align: middle; line-height: 1;
  }
  .finding sup a {
    display: inline-flex; align-items: center; justify-content: center;
    min-width: 44px; min-height: 44px; padding: 0 10px; border-radius: 10px;
    background: var(--accent-soft); font-size: 12.5px;
  }
  .mob-nav { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .mob-nav .nb-link { min-height: 44px; justify-content: center; }

  .player {
    width: calc(100% - 16px); bottom: calc(10px + env(safe-area-inset-bottom));
    border-radius: 16px; padding: 10px 12px;
  }
  .player .btn { min-height: 44px; min-width: 44px; padding: 0 10px; }
  .player input[type=range] { order: -2; flex-basis: calc(100% - 100px); }
  .player .t { order: -1; }
  .player .src { flex: 1; text-align: right; }
}
@media (max-width: 420px) {
  .bar-in { padding: 6px 10px; gap: 5px; }
  .btn { padding: 0 9px; font-size: 12.5px; }
  .d-lbl-full { display: none; }
  .d-lbl-short { display: inline; }
}

@media print {
  .bar, .rail-left, .rail-right, .player, .read-progress, .drawer, .drawer-backdrop, .mob-nav { display: none !important; }
  .wrap { padding: 0; max-width: 100%; }
  .layout { display: block; }
  .content { max-width: 100%; }
  .finding, .tldr, .sec-overview { box-shadow: none; break-inside: avoid; }
}

[data-view="article"] .content { max-width: 68ch; }
[data-view="article"] .tldr { display: none; }
[data-view="article"] .sec-overview { background: none; border: 0; padding: 0; }
[data-view="article"] .callout { background: none; border-radius: 0; border-left-width: 3px; }
[data-view="article"] .content > section > p { color: var(--fg); }
[data-view="article"] .finding { background: none; border: 0; box-shadow: none; border-radius: 0; padding: 0; margin: 0 0 1.15em; }
[data-view="article"] .finding:hover { transform: none; box-shadow: none; }
[data-view="article"] .finding .num { display: none; }
[data-view="article"] .finding h3, [data-view="article"] .finding p { display: inline; font-size: inherit; line-height: inherit; }
[data-view="article"] .finding h3 { font-family: inherit; font-weight: 700; margin: 0; }
[data-view="article"] .finding h3::after { content: " — "; font-weight: 400; color: var(--muted); }
[data-view="article"] .finding p { color: var(--fg); }
[data-view="article"] .finding:has(.speaking) { background: var(--mark); border-radius: 6px; padding: 4px 8px; }
`;

const VIEW_HEAD = `<script>(function(){var v;try{v=localStorage.getItem("news-view")}catch(e){}document.documentElement.setAttribute("data-view",v==="article"?"article":"card")})();</script>`;

function playerScript(p: ParsedReport, cues: Cue[] | undefined): string {
  const texts = JSON.stringify(p.blocks.map((b) => b.text)).replace(/</g, "\\u003c");
  const cueJson = JSON.stringify((cues ?? []).map((c) => [c.start, c.end, c.k]));
  return `<script>(function(){
  var TEXTS=${texts}, CUES=${cueJson}, audio=document.getElementById("au");
  var bar=document.getElementById("player"), play=document.getElementById("pl-play"), seek=document.getElementById("pl-seek"),
      tEl=document.getElementById("pl-time"), spd=document.getElementById("pl-speed"), fol=document.getElementById("pl-follow"),
      src=document.getElementById("pl-src"), sub=document.getElementById("pl-sub"), sayBtn=document.getElementById("say-btn");
  var RATES=[1,1.25,1.5,0.8], ri=0, follow=true, curK=-1, mode=audio?"audio":"speech", idx=0, speaking=false;
  function el(k){return document.querySelector('[data-say="'+k+'"]')}
  function mark(k){if(k===curK)return;var o=el(curK);if(o)o.classList.remove("speaking");curK=k;var n=el(k);
    if(sub)sub.textContent=k>=0&&TEXTS[k]?TEXTS[k]:"";
    if(n){var details=n.closest("details");if(details)details.open=true;n.classList.add("speaking");if(follow)n.scrollIntoView({block:"center",behavior:"smooth"})}}
  function fmt(s){s=Math.max(0,Math.floor(s||0));return Math.floor(s/60)+":"+String(s%60).padStart(2,"0")}
  function icon(on){play.textContent=on?"⏸":"▶"}
  function openBar(){bar.classList.add("on");document.body.classList.add("player-open")}
  function closeBar(){if(audio)audio.pause();window.speechSynthesis?.cancel();speaking=false;icon(false);mark(-1);bar.classList.remove("on");document.body.classList.remove("player-open")}
  function speakFrom(i){speechSynthesis.cancel();idx=i;if(i>=TEXTS.length){speaking=false;icon(false);mark(-1);return}
    var u=new SpeechSynthesisUtterance(TEXTS[i]);u.lang="${p.lang === "zh" ? "zh-CN" : "en"}";u.rate=RATES[ri];
    u.onerror=function(e){if(e.error!=="interrupted"&&e.error!=="canceled"){speaking=false;icon(false);mark(-1);src.textContent="语音暂不可用"}};u.onend=function(){if(speaking&&idx===i)speakFrom(i+1)};mark(i);seek.value=String(Math.round(i/TEXTS.length*1000));tEl.textContent=(i+1)+" / "+TEXTS.length;
    speechSynthesis.speak(u)}
  function playbackError(){src.textContent="录音加载失败，请刷新重试";icon(false)}
  function toggle(){openBar();
    if(mode==="audio"){if(audio.paused){audio.play().catch(playbackError)}else audio.pause();return}
    if(!("speechSynthesis" in window)){src.textContent="语音暂不可用";return}
    if(speaking&&speechSynthesis.speaking&&!speechSynthesis.paused){speechSynthesis.pause();icon(false);return}
    if(speaking&&speechSynthesis.paused){speechSynthesis.resume();icon(true);return}
    speaking=true;icon(true);speakFrom(curK>0?curK:0)}
  sayBtn.addEventListener("click",toggle);play.addEventListener("click",toggle);
  spd.addEventListener("click",function(){ri=(ri+1)%RATES.length;spd.textContent=RATES[ri]+"×";if(audio)audio.playbackRate=RATES[ri];if(mode==="speech"&&speaking)speakFrom(idx)});
  fol.addEventListener("click",function(){follow=!follow;fol.style.opacity=follow?1:.4});
  document.getElementById("pl-close").addEventListener("click",closeBar);
  document.addEventListener("click",function(e){
    if(!bar.classList.contains("on")||e.target.closest("a,button,summary"))return;
    var node=e.target.closest&&e.target.closest("[data-say]");if(!node)return;
    var k=Number(node.getAttribute("data-say"));if(isNaN(k))return;
    if(mode==="audio"){var cue=CUES.find(function(c){return c[2]===k});if(cue){audio.currentTime=cue[0];if(audio.paused)audio.play().catch(playbackError);mark(k)}}
    else if("speechSynthesis" in window){speaking=true;icon(true);speakFrom(k)}
  });
  addEventListener("keydown",function(e){
    if(e.code!=="Space"||!bar.classList.contains("on")||e.metaKey||e.ctrlKey||e.altKey||/INPUT|TEXTAREA|SELECT|BUTTON|A/.test(document.activeElement.tagName))return;
    e.preventDefault();toggle();
  });
  if(audio){
    audio.addEventListener("error",playbackError);
    audio.addEventListener("play",function(){icon(true)});audio.addEventListener("pause",function(){icon(false)});
    audio.addEventListener("timeupdate",function(){var t=audio.currentTime;tEl.textContent=fmt(t)+" / "+fmt(audio.duration);
      if(audio.duration)seek.value=String(Math.round(t/audio.duration*1000));
      for(var i=0;i<CUES.length;i++){if(t>=CUES[i][0]&&t<CUES[i][1]){mark(CUES[i][2]);break}}});
    audio.addEventListener("ended",function(){mark(-1)});
    seek.addEventListener("input",function(){if(audio.duration)audio.currentTime=seek.value/1000*audio.duration})
  }
  seek.addEventListener("change",function(){if(mode==="speech"&&speaking)speakFrom(Math.floor(seek.value/1000*TEXTS.length))})
})();</script>`;
}

function chromeScript(): string {
  return `<script>(function(){
  var prog=document.getElementById("read-progress");
  function onScroll(){
    document.body.classList.toggle("scrolled",scrollY>180);
    if(prog){var max=document.documentElement.scrollHeight-innerHeight;prog.style.width=(max>0?Math.min(100,Math.max(0,scrollY/max*100)):0)+"%"}
  }
  addEventListener("scroll",onScroll,{passive:true});onScroll();
  var vb=document.getElementById("view-toggle"),root=document.documentElement;
  function showView(){var a=root.getAttribute("data-view")==="article";vb.innerHTML=a?'🗂 <span class="lbl">卡片</span>':'📄 <span class="lbl">文章</span>';vb.title=a?"切换到卡片视图":"切换到文章视图"}
  if(vb){showView();vb.addEventListener("click",function(){var v=root.getAttribute("data-view")==="article"?"card":"article";root.setAttribute("data-view",v);try{localStorage.setItem("news-view",v)}catch(e){}showView()})}
  var drawer=document.getElementById("mob-drawer"), backdrop=document.getElementById("drawer-backdrop"),
      dBtn=document.getElementById("drawer-btn"), dClose=document.getElementById("drawer-close");
  function setDrawer(open){
    if(!drawer||!backdrop)return;
    drawer.classList.toggle("open",open);backdrop.classList.toggle("open",open);
    drawer.setAttribute("aria-hidden",open?"false":"true");
    if(dBtn)dBtn.setAttribute("aria-expanded",open?"true":"false");
  }
  if(dBtn)dBtn.addEventListener("click",function(){setDrawer(!drawer.classList.contains("open"))});
  if(dClose)dClose.addEventListener("click",function(){setDrawer(false)});
  if(backdrop)backdrop.addEventListener("click",function(){setDrawer(false)});
  if(drawer)drawer.addEventListener("click",function(e){if(e.target.closest("a[href^='#']"))setDrawer(false)});
  addEventListener("keydown",function(e){
    if(e.key==="Escape"&&drawer&&drawer.classList.contains("open")){e.preventDefault();setDrawer(false);return}
    if(e.metaKey||e.ctrlKey||e.altKey||/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName))return;
    if(!["Escape","ArrowLeft","ArrowRight"].includes(e.key))return;
    var a=document.querySelector('[data-key="'+e.key+'"]');if(a&&a.href){e.preventDefault();a.click()}
  });
  var links=[].slice.call(document.querySelectorAll(".toc a"));if(!links.length||!("IntersectionObserver" in window))return;
  var io=new IntersectionObserver(function(es){es.forEach(function(en){if(!en.isIntersecting)return;
    links.forEach(function(l){l.classList.toggle("on",l.getAttribute("href")==="#"+en.target.id)})})},{rootMargin:"-20% 0px -70% 0px"});
  links.forEach(function(l){var t=document.getElementById(l.getAttribute("href").slice(1));if(t)io.observe(t)});
})();</script>`;
}

type Neighbor = { id: number; title: string };

export function renderReport(
  report: Report,
  p: ParsedReport,
  opts: {
    newer?: Neighbor;
    older?: Neighbor;
    audio?: { src: string; cues: Cue[] };
    voice?: string;
    pending?: boolean;
  },
): string {
  const { at, source, id } = report;
  const { title } = p;
  const nav = (r: Neighbor | undefined, label: string, key: string) =>
    r
      ? `<a class="btn bar-nav" href="${r.id}.html" data-key="${key}" title="${escapeHtml(r.title)}">${label}</a>`
      : `<span class="btn bar-nav off">${label}</span>`;
  const voice = opts.voice === "zh-CN-XiaoxiaoNeural" ? "晓晓" : opts.voice;
  const label = opts.audio ? (voice ? "Edge · " + escapeHtml(voice) : "录音") : "浏览器朗读";
  const listen = opts.pending
    ? `<a class="btn primary" href="${id}.html" title="录音合成中，点击刷新">⟳ <span class="say-full">合成中 · 刷新</span><span class="say-short" aria-hidden="true">合成中</span></a>`
    : `<button id="say-btn" class="btn primary" type="button" title="${label}" aria-label="${label}">🔊 <span class="say-full">${label}</span><span class="say-short" aria-hidden="true">听</span></button>`;

  const bar = `<div id="read-progress" class="read-progress" aria-hidden="true"></div>
  <header class="bar"><div class="bar-in">
    <a class="btn" href="index.html" data-key="Escape" title="返回简报首页" aria-label="返回简报首页">← <span class="lbl">简报首页</span></a>
    ${nav(opts.newer, '‹ <span class="lbl">上一篇</span>', "ArrowLeft")}${nav(opts.older, '<span class="lbl">下一篇</span> ›', "ArrowRight")}
    <span class="bar-title">${escapeHtml(title)}</span>
    <span class="bar-spacer" aria-hidden="true"></span>
    <button id="view-toggle" class="btn view-btn" type="button" title="文章与卡片视图">📄 <span class="lbl">文章</span></button>
    ${listen}
    <button id="drawer-btn" class="btn drawer-trigger" type="button" aria-expanded="false" aria-controls="mob-drawer" title="目录与简报统计">☰ <span class="d-lbl-full">目录/统计</span><span class="d-lbl-short" aria-hidden="true">目录</span></button>
    ${themeToggle()}
  </div></header>`;

  const tldr = p.findings.length
    ? `<nav class="tldr" aria-label="要点速览"><h2>要点速览</h2><ol>${p.findings.map((f) => `<li><a href="#${f.id}">${escapeHtml(f.lead)}</a></li>`).join("")}</ol></nav>`
    : "";
  const sections = p.sections
    .map((s) => `<section${s.kind ? ` class="sec-${s.kind}"` : ""}>${s.html}</section>`)
    .join("\n");

  const toc = p.sections
    .map((s) => {
      const subs = s.findings.map((f) => `<a class="sub" href="#${f.id}">${escapeHtml(f.lead)}</a>`).join("");
      return (s.heading ? `<a href="#${s.id}">${escapeHtml(s.heading)}</a>` : "") + subs;
    })
    .join("");
  const drawerToc = p.sections
    .map((s) => {
      const subs = s.findings.map((f) => `<a class="d-sub" href="#${f.id}">${escapeHtml(f.lead)}</a>`).join("");
      return (s.heading ? `<a href="#${s.id}">${escapeHtml(s.heading)}</a>` : "") + subs;
    })
    .join("");

  const neighborCard = (r: Neighbor | undefined, dir: string) =>
    r
      ? `<a class="nb-link" href="${r.id}.html"><small>${dir}</small><span>${escapeHtml(r.title)}</span></a>`
      : "";
  const neighborsHtml = [neighborCard(opts.newer, "‹ 上一篇"), neighborCard(opts.older, "下一篇 ›")]
    .filter(Boolean)
    .join("");

  const statsGrid = `<div class="stat-grid">
    <div class="stat-box"><b>${p.readingMinutes}</b><span>分钟阅读</span></div>
    <div class="stat-box"><b>${p.findings.length}</b><span>条要点</span></div>
    <div class="stat-box"><b>${p.sections.length}</b><span>个章节</span></div>
    <div class="stat-box"><b>${p.links}</b><span>条引用</span></div>
  </div>`;
  const statsMeta = `<div class="meta-list">
    <div class="meta-row"><span>简报编号</span><strong>#${report.job}</strong></div>
    <div class="meta-row"><span>来源</span><strong>${escapeHtml(sourceLabel(source))}</strong></div>
    <div class="meta-row"><span>生成时间</span><strong>${escapeHtml(fmtDateTime(new Date(at)))}</strong></div>
    <div class="meta-row"><span>语音</span><strong>${opts.pending ? "合成中" : label}</strong></div>
    ${report.previous ? `<div class="meta-row"><span>衔接前文</span><a href="${report.previous}.html">上份报告</a></div>` : ""}
  </div>`;

  const leftRail = `<aside class="rail-left" aria-label="目录与导航">
    <a class="rail-back" href="index.html">← 全部简报</a>
    ${toc ? `<div class="panel toc-panel"><h4>目录</h4><nav class="toc">${toc}</nav></div>` : ""}
    ${neighborsHtml ? `<div class="panel"><h4>相邻简报</h4><div class="rail-neighbors">${neighborsHtml}</div></div>` : ""}
  </aside>`;

  const rightRail = `<aside class="rail-right" aria-label="简报统计">
    <div class="panel">
      <h4>简报统计</h4>
      ${statsGrid}
      ${statsMeta}
    </div>
    <div class="panel kbd-hints">
      <h4>快捷键</h4>
      <div><span>返回列表</span><kbd>Esc</kbd></div>
      <div><span>切换简报</span><span><kbd>←</kbd> <kbd>→</kbd></span></div>
      <div><span>播放/暂停</span><kbd>Space</kbd></div>
    </div>
  </aside>`;

  const mobileDrawer = `<div id="drawer-backdrop" class="drawer-backdrop"></div>
  <aside id="mob-drawer" class="drawer" aria-hidden="true" aria-label="目录与简报统计">
    <div class="drawer-head">
      <h3>目录与简报统计</h3>
      <button id="drawer-close" class="btn" type="button" aria-label="关闭">✕</button>
    </div>
    <div class="drawer-body">
      ${drawerToc ? `<div class="drawer-sec"><h4>目录</h4><nav class="drawer-toc">${drawerToc}</nav></div>` : ""}
      <div class="drawer-sec"><h4>简报统计</h4>${statsGrid}${statsMeta}</div>
      ${neighborsHtml ? `<div class="drawer-sec"><h4>相邻简报</h4><div class="rail-neighbors">${neighborsHtml}</div></div>` : ""}
    </div>
  </aside>`;

  const audio = opts.audio
    ? `<audio id="au" preload="none" src="${escapeHtml(opts.audio.src)}"></audio>`
    : "";
  const player = `<div id="player" class="player" role="region" aria-label="朗读">
  <div id="pl-sub" class="player-sub" aria-live="polite"></div>
  <div class="player-row">
    <button id="pl-play" title="播放或暂停" class="btn" type="button" aria-label="播放或暂停">▶</button>
    <input id="pl-seek" type="range" min="0" max="1000" value="0" aria-label="播放进度">
    <span id="pl-time" class="t">0:00</span>
    <button id="pl-speed" class="btn" type="button" title="语速">1×</button>
    <button id="pl-follow" class="btn" type="button" title="跟随朗读滚动">📍</button>
    <span id="pl-src" class="src">${label}</span>
    <button id="pl-close" class="btn" type="button" title="关闭" aria-label="关闭朗读">✕</button>
  </div>
</div>`;

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
${metadata}
<title>${escapeHtml(title)} · 主题简报</title>
${themeHead()}
${VIEW_HEAD}
<style>${PAGE_CSS}</style>
</head>
<body style="--h:${hue(report.topic)}">
${bar}
<div class="wrap">
  <div class="layout">
    ${leftRail}
    <article class="content">
      <header class="brief-head">
        <div class="kicker-row">
          <span class="kicker">青鸟 · 主题简报</span>
          <span class="topic-badge">${escapeHtml(report.topic)}</span>
        </div>
        <h1 ${speakable(title) ? 'class="say" data-say="0"' : ""}>${escapeHtml(title)}</h1>
        <div class="brief-meta">
          <span>#${report.job}</span>
          <span class="dot">·</span>
          <time datetime="${new Date(at).toISOString()}">${fmtDateTime(new Date(at))}</time>
          <span class="dot">·</span>
          <span>${escapeHtml(sourceLabel(source))}</span>
          <span class="mob-only dot">·</span>
          <span class="mob-only">${p.readingMinutes} 分钟阅读</span>
          ${p.findings.length ? `<span class="mob-only dot">·</span><span class="mob-only">${p.findings.length} 条要点</span>` : ""}
        </div>
      </header>
      ${tldr}
      ${sections}
      ${neighborsHtml ? `<nav class="mob-nav" aria-label="相邻简报">${neighborsHtml}</nav>` : ""}
      <div class="foot"><span>青鸟 · Always-on Agent · 简报 #${report.job}</span><span>播放中可点击任意段落跳转朗读</span></div>
    </article>
    ${rightRail}
  </div>
</div>
${mobileDrawer}
${chromeScript()}
${opts.pending ? "" : audio + player + playerScript(p, opts.audio?.cues)}
</body>
</html>
`;
}
