import type { Report } from "./reports.ts";
import { clip, escapeHtml, fmtDateTime, hue, metadata, sourceLabel } from "./html-util.ts";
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

  say(title);
  const intro = section("概览", "overview", articleTitle ? "概览" : "简报");
  intro.html += paragraph(summary);
  if (previous) intro.html += `<p class="prev-link"><a href="${previous}.html">上份报告 R${previous}</a></p>`;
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
      support.html += `<details><summary><span ${articleTitle ? "" : say(s.title)}>[${escapeHtml(s.id)}] ${escapeHtml(s.title)}</span></summary>
        <p>${escapeHtml(s.published || "日期未知")} · ${link(s.url, "查看讨论")}${origin}</p>
        ${articleTitle ? "<p>" + escapeHtml(s.excerpt) + "</p>" : paragraph(s.excerpt)}</details>`;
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
html { scroll-padding-top: 84px; }
body { overflow-wrap: anywhere; margin: 0; font-size: 16.5px; line-height: 1.78; -webkit-font-smoothing: antialiased; }
a { color: var(--accent); text-decoration: none; border-bottom: 1px solid transparent; transition: border-color .15s; }
a:hover { border-bottom-color: var(--accent); }
.read-progress { position: fixed; top: 0; left: 0; height: 3px; width: 0%; background: linear-gradient(90deg, var(--accent), var(--tc)); z-index: 30; transition: width .08s linear; pointer-events: none; }
.bar { position: sticky; top: 0; z-index: 20; backdrop-filter: blur(14px); -webkit-backdrop-filter: blur(14px);
  background: color-mix(in srgb, var(--bg) 86%, transparent); border-bottom: 1px solid var(--line); }
.bar-in { flex-wrap: wrap; max-width: 1200px; margin: 0 auto; padding: 11px 24px; display: flex; align-items: center; gap: 8px; min-height: 62px; }
.btn { display: inline-flex; align-items: center; gap: 6px; padding: 7px 13px; border-radius: 999px; border: 1px solid var(--line);
  background: var(--card); color: var(--fg); font: 500 13px/1 var(--font-body); cursor: pointer; white-space: nowrap; transition: border-color .15s, background-color .15s; }
a.btn:hover, .btn:hover { border-color: var(--accent); background: var(--card2); }
.btn.off { opacity: .35; pointer-events: none; }
.btn.primary { background: var(--accent); color: var(--accent-fg); border-color: var(--accent); }
.btn.primary:hover { filter: brightness(1.06); background: var(--accent); }
.bar-title { flex: 1; min-width: 0; margin: 0 8px; font-weight: 600; font-size: 14px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  opacity: 0; transition: opacity .2s; }
.scrolled .bar-title { opacity: 1; }
.wrap { max-width: 1200px; margin: 0 auto; padding: 0 24px 148px; }
body { --tc: hsl(var(--h, 172) var(--s) var(--l)); --tsoft: hsl(var(--h, 172) var(--s) var(--soft)); }
.hero { position: relative; overflow: hidden; display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between; gap: 28px;
  margin: 28px 0 36px; padding: 36px 38px 32px; border-radius: 20px; border: 1px solid var(--line); border-left: 5px solid var(--accent);
  background: linear-gradient(135deg, var(--accent-soft), var(--card) 58%); box-shadow: var(--shadow); }
.hero::after { content: ""; position: absolute; right: -70px; top: -110px; width: 320px; height: 320px; border-radius: 50%;
  background: radial-gradient(closest-side, hsl(var(--h, 172) var(--s) var(--l) / .14), transparent); pointer-events: none; }
.hero-main { position: relative; z-index: 1; flex: 1 1 460px; min-width: 0; }
.kicker { display: inline-flex; align-items: center; gap: 8px; color: var(--accent); font-size: 12.5px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; }
.tiles { flex-wrap: wrap; position: relative; z-index: 1; display: flex; gap: 10px; }
.tile { min-width: 82px; padding: 12px 15px; text-align: center; border-radius: 14px; border: 1px solid var(--line); background: var(--card); }
.tile b { display: block; font-size: 23px; line-height: 1.15; color: var(--accent); font-variant-numeric: tabular-nums; }
.tile span { font-size: 12px; color: var(--muted); }
h1 { font-family: var(--font-head); font-size: clamp(28px, 4vw, 44px); line-height: 1.22; margin: 12px 0 18px; letter-spacing: -.02em; font-weight: 600; }
.chips { display: flex; flex-wrap: wrap; gap: 8px; }
.chip { font-size: 12.5px; color: var(--muted); border: 1px solid var(--line); background: var(--card); border-radius: 999px; padding: 4px 12px; font-variant-numeric: tabular-nums; }
.layout { display: grid; grid-template-columns: minmax(0, 1fr) 272px; gap: 48px; align-items: start; }
.content { max-width: 780px; min-width: 0; overflow-wrap: anywhere; }
.tldr { background: var(--card); border: 1px solid var(--line); border-top: 3px solid var(--accent); border-radius: 16px; padding: 18px 22px; margin: 0 0 36px; box-shadow: var(--shadow); }
.tldr h2 { margin: 0 0 10px !important; font-size: 13px !important; color: var(--muted); letter-spacing: .08em; font-family: var(--font-body) !important; text-transform: uppercase; }
.tldr h2::before { display: none !important; }
.tldr ol { margin: 0; padding: 0; list-style: none; counter-reset: t; display: grid; gap: 8px; }
.tldr li { counter-increment: t; display: flex; gap: 10px; align-items: baseline; }
.tldr li::before { content: counter(t); flex: none; width: 22px; height: 22px; border-radius: 50%; display: inline-grid; place-items: center;
  background: var(--accent-soft); color: var(--accent); font: 700 12px/1 var(--font-body); transform: translateY(-1px); }
.tldr a { color: var(--fg); }
.tldr a:hover { color: var(--accent); }
.content h2 { font-family: var(--font-head); font-size: 23px; margin: 40px 0 16px; display: flex; align-items: center; gap: 10px; }
.content h2::before { content: ""; width: 5px; height: 21px; border-radius: 3px; background: linear-gradient(var(--accent), var(--tc)); }
.finding { position: relative; background: var(--card); border: 1px solid var(--line); border-left: 4px solid var(--accent); border-radius: 14px;
  padding: 20px 24px 18px 68px; margin: 0 0 16px; box-shadow: var(--shadow); transition: transform .15s, box-shadow .15s; }
.finding:hover { transform: translateY(-1px); box-shadow: 0 10px 26px rgba(20, 54, 51, .11); }
.finding:first-of-type { background: linear-gradient(135deg, var(--accent-soft), var(--card) 52%); }
.finding .num { position: absolute; left: 20px; top: 21px; width: 32px; height: 32px; border-radius: 9px; display: grid; place-items: center;
  background: var(--accent); color: var(--accent-fg); font: 700 13px/1 var(--font-body); font-variant-numeric: tabular-nums; }
[data-theme="ink"] .finding .num { background: transparent; color: var(--accent); border: 1.5px solid var(--accent); border-radius: 4px; font-family: var(--font-head); }
.finding h3 { font-family: var(--font-head); font-size: 18px; line-height: 1.45; margin: 2px 0 6px; }
.finding sup { font-size: .75em; white-space: normal; }
.finding sup a { display: inline-block; padding: 0 3px; border-radius: 4px; font-weight: 600; }
.callout { background: var(--accent-soft); border-left: 4px solid var(--accent); border-radius: 12px; padding: 15px 18px; margin: 14px 0 8px; }
.callout b { display: block; color: var(--accent); font-size: 13px; margin-bottom: 4px; }
.prev-link { margin-top: 8px; font-size: 14px; }
.content details { margin: .65em 0; font-size: 14px; color: var(--muted); }
.content summary { cursor: pointer; color: var(--accent); font-weight: 500; }
.sec-coverage, .sec-references, .sec-follow { font-size: 14.5px; }
.content .sec-coverage h2, .content .sec-references h2, .content .sec-follow h2 { font-size: 18px; margin-top: 30px; }
.sec-references details { border-bottom: 1px solid var(--line); padding: 8px 0 11px; }
.finding p { margin: 0; color: var(--muted); }
.content > section > p { color: var(--muted); }
.sec-overview strong { color: var(--fg); margin-right: .3em; }
.sec-overview { background: linear-gradient(135deg, var(--accent-soft), var(--card) 72%); border: 1px solid var(--line); border-radius: 16px; padding: 6px 24px 16px; margin-bottom: 12px; }
.sec-overview h2 { margin-top: 16px !important; }
.content > .sec-overview > p { color: var(--fg); font-size: 17px; }
.side { max-height: calc(100vh - 100px); overflow-y: auto; position: sticky; top: 82px; display: flex; flex-direction: column; gap: 16px; font-size: 13.5px; }
.panel { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 15px 17px; }
.panel h4 { margin: 0 0 10px; font-size: 11.5px; color: var(--muted); letter-spacing: .1em; text-transform: uppercase; }
.toc a { display: block; color: var(--muted); padding: 4px 0 4px 10px; border-left: 2px solid transparent; line-height: 1.45; }
.toc a.sub { padding-left: 20px; font-size: 12.5px; }
.toc a.on, .toc a:hover { color: var(--fg); border-left-color: var(--accent); border-bottom-color: transparent; }
.foot { margin-top: 56px; padding-top: 20px; border-top: 1px solid var(--line); color: var(--muted); font-size: 13px; display: flex; justify-content: space-between; flex-wrap: wrap; gap: 8px; }

.say { transition: background-color .22s, box-shadow .22s; }
.player-open .say { cursor: pointer; }
.player-open .say:hover { background: color-mix(in srgb, var(--mark) 55%, transparent); border-radius: 8px; }
.say.speaking { background: var(--mark) !important; box-shadow: 0 0 0 4px var(--mark); border-radius: 8px; }
.player { position: fixed; left: 50%; bottom: 18px; transform: translateX(-50%); z-index: 30; display: none; flex-direction: column; gap: 8px;
  width: min(720px, calc(100% - 24px)); background: var(--card); border: 1px solid var(--line); border-radius: 18px; padding: 11px 16px; box-shadow: 0 16px 42px rgba(0,0,0,.18); font-size: 13px; }
.player.on { display: flex; }
.player-sub { font-size: 13px; color: var(--fg); background: var(--card2); border-radius: 10px; padding: 7px 12px; line-height: 1.5; max-height: 3.4em; overflow: hidden; text-overflow: ellipsis; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.player-sub:empty { display: none; }
.player-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.player input[type=range] { flex: 1 1 160px; min-width: 110px; accent-color: var(--accent); }
.player .t { color: var(--muted); font-variant-numeric: tabular-nums; min-width: 84px; text-align: center; font-size: 12px; }
.player .src { color: var(--muted); font-size: 11.5px; }
@media (max-width: 980px) {
  .layout { grid-template-columns: minmax(0, 1fr); gap: 24px; }
  .content { max-width: 100%; }
  .side { position: static; max-height: none; }
  .toc-panel { display: none; }
}
@media (max-width: 640px) {
  .player { width: calc(100% - 16px); bottom: 10px; border-radius: 16px; padding: 10px 12px; }
  .btn { padding: 6px 10px; }
  .bar-in { padding: 8px 14px; gap: 6px; min-height: 54px; } .bar-title { display: none; } .wrap { padding: 0 16px 148px; }
  .btn .lbl { display: none; } .finding { padding: 18px 18px 16px 56px; } .finding .num { left: 14px; }
  .hero { padding: 24px 20px 20px; margin: 16px 0 24px; border-radius: 16px; } .tiles { width: 100%; } .tile { flex: 1; min-width: 0; padding: 10px 6px; }
}
@media print {
  .bar, .side, .player, .read-progress { display: none !important; }
  .wrap { padding: 0; max-width: 100%; }
  .layout { display: block; }
  .content { max-width: 100%; }
  .hero, .finding, .tldr, .sec-overview { box-shadow: none; break-inside: avoid; }
}
[data-view="article"] .content { max-width: 720px; }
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
    document.body.classList.toggle("scrolled",scrollY>220);
    if(prog){var max=document.documentElement.scrollHeight-innerHeight;prog.style.width=(max>0?Math.min(100,Math.max(0,scrollY/max*100)):0)+"%"}
  }
  addEventListener("scroll",onScroll,{passive:true});onScroll();
  var vb=document.getElementById("view-toggle"),root=document.documentElement;
  function showView(){var a=root.getAttribute("data-view")==="article";vb.innerHTML=a?'🗂 <span class="lbl">卡片</span>':'📄 <span class="lbl">文章</span>';vb.title=a?"切换到卡片视图":"切换到文章视图"}
  if(vb){showView();vb.addEventListener("click",function(){var v=root.getAttribute("data-view")==="article"?"card":"article";root.setAttribute("data-view",v);try{localStorage.setItem("news-view",v)}catch(e){}showView()})}
  addEventListener("keydown",function(e){if(e.metaKey||e.ctrlKey||e.altKey||/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName))return;
    if(!["Escape","ArrowLeft","ArrowRight"].includes(e.key))return;var a=document.querySelector('[data-key="'+e.key+'"]');if(a&&a.href){e.preventDefault();a.click()}});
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
      ? `<a class="btn" href="${r.id}.html" data-key="${key}" title="${escapeHtml(r.title)}">${label}</a>`
      : `<span class="btn off">${label}</span>`;
  const voice = opts.voice === "zh-CN-XiaoxiaoNeural" ? "晓晓" : opts.voice;
  const label = opts.audio ? (voice ? "Edge · " + escapeHtml(voice) : "录音") : "浏览器朗读";
  const listen = opts.pending
    ? `<a class="btn primary" href="${id}.html" title="录音合成中，点击刷新">⟳ 合成中 · 刷新</a>`
    : `<button id="say-btn" class="btn primary" type="button" title="${label}">🔊 ${label}</button>`;
  const bar = `<div id="read-progress" class="read-progress" aria-hidden="true"></div>
  <header class="bar"><div class="bar-in">
    <a class="btn" href="index.html" data-key="Escape" title="返回简报首页（Esc）">← <span class="lbl">简报首页</span></a>
    ${nav(opts.newer, '‹ <span class="lbl">上一篇</span>', "ArrowLeft")}${nav(opts.older, '<span class="lbl">下一篇</span> ›', "ArrowRight")}
    <span class="bar-title">${escapeHtml(title)}</span>
    <button id="view-toggle" class="btn" type="button" title="文章与卡片视图">📄 <span class="lbl">文章</span></button>
    ${listen}
    ${themeToggle()}
  </div></header>`;
  const tile = (n: string | number, label: string) =>
    `<div class="tile"><b>${n}</b><span>${label}</span></div>`;
  const tiles = [
    tile(p.readingMinutes, "分钟阅读"),
    p.findings.length && tile(p.findings.length, "条要点"),
    p.links && tile(p.links, "个链接"),
  ]
    .filter(Boolean)
    .join("");
  const tldr = p.findings.length
    ? `<nav class="tldr"><h2>要点速览</h2><ol>${p.findings.map((f) => `<li><a href="#${f.id}">${escapeHtml(f.lead)}</a></li>`).join("")}</ol></nav>`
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
  const side = `<aside class="side">
    ${toc ? `<div class="panel toc-panel"><h4>目录</h4><nav class="toc">${toc}</nav></div>` : ""}
  </aside>`;

  const audio = opts.audio
    ? `<audio id="au" preload="none" src="${escapeHtml(opts.audio.src)}"></audio>`
    : "";
  const player = `<div id="player" class="player" role="region" aria-label="朗读">
  <div id="pl-sub" class="player-sub" aria-live="polite"></div>
  <div class="player-row">
    <button id="pl-play" title="播放或暂停（Space）" class="btn" type="button">▶</button>
    <input id="pl-seek" type="range" min="0" max="1000" value="0" aria-label="播放进度">
    <span id="pl-time" class="t">0:00</span>
    <button id="pl-speed" class="btn" type="button" title="语速">1×</button>
    <button id="pl-follow" class="btn" type="button" title="跟随朗读滚动">📍</button>
    <span id="pl-src" class="src">${label}</span>
    <button id="pl-close" class="btn" type="button" title="关闭">✕</button>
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
  <div class="hero">
    <div class="hero-main">
      <div class="kicker">青鸟 · 主题简报${report.question ? " · " + escapeHtml(report.topic) : ""}</div>
      <h1 ${speakable(title) ? 'class="say" data-say="0"' : ""}>${escapeHtml(title)}</h1>
      <div class="chips"><span class="chip">简报 R${id} · 任务 #${report.job}</span>
        <span class="chip">${escapeHtml(sourceLabel(source))}</span>
        <time class="chip" datetime="${new Date(at).toISOString()}">${fmtDateTime(new Date(at))}</time>
      </div>
    </div>
    ${tiles ? `<div class="tiles">${tiles}</div>` : ""}
  </div>
  <div class="layout">
    <article class="content">
      ${tldr}
      ${sections}
      <div class="foot"><span>青鸟 · Always-on Agent · 简报 R${id}</span><span>播放中可点击任意段落跳转朗读</span></div>
    </article>
    ${side}
  </div>
</div>
${chromeScript()}
${opts.pending ? "" : audio + player + playerScript(p, opts.audio?.cues)}
</body>
</html>
`;
}
