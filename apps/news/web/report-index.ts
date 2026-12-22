/// <reference lib="es2024.collection" />
import { escapeHtml, fmtDate, fmtDateTime, hue, metadata, sourceLabel } from "./html-util.ts";
import type { Report } from "./reports.ts";
import type { ParsedReport } from "./report-page.ts";
import { themeHead, themeToggle } from "./theme.ts";

export type ReportEntry = Report &
  Pick<ParsedReport, "title" | "headline" | "excerpt" | "sinceLast" | "links"> & { audio?: string };

export function renderIndex(reports: ReportEntry[]) {
  const now = new Date();
  const today = fmtDate(now);
  const byTopic = Map.groupBy(reports, (r) => r.topic.toLowerCase());
  const byDay = Map.groupBy(reports.slice(1), (r) => fmtDate(r.at));
  const nth = new Map<number, number>();
  for (const group of byTopic.values()) group.forEach((r, i) => nth.set(r.id, group.length - i));
  const card = (r: ReportEntry, big = false) => {
    const n = nth.get(r.id)!;
    const when = new Date(r.at);
    const source = sourceLabel(r.source);
    const q = escapeHtml(
      [`简报 ${r.id}`, r.topic, source, r.source, fmtDateTime(when), r.title, r.body, r.headline, r.excerpt]
        .join(" ")
        .toLowerCase(),
    );
    const tags = [
      `<span class="tag">简报 ${r.id}</span>`,
      `<span class="tag">${escapeHtml(source)}</span>`,
      r.links && `<span class="tag">🔗 ${r.links}</span>`,
      n > 1 && `<span class="tag">第 ${n} 期</span>`,
      r.sinceLast && '<span class="tag new">🔄 有更新</span>',
    ]
      .filter(Boolean)
      .join("");
    return `<article class="card${big ? " big" : ""}" data-topic="${escapeHtml(r.topic.toLowerCase())}" data-search="${q}" style="--h:${hue(r.topic)}">
  <a class="stretch" href="${r.id}.html" aria-label="${escapeHtml(r.title)} · 简报 ${r.id}"></a>
  <div class="top"><span class="topic">${escapeHtml(r.title)}</span><span class="right">${r.audio ? `<button class="play" type="button" data-audio="${escapeHtml(r.audio)}" title="播放或暂停简报" aria-label="播放或暂停简报 ${r.id}">▶</button>` : ""}<time datetime="${when.toISOString()}">${big ? fmtDateTime(when) : when.toTimeString().slice(0, 5)}</time></span></div>
  ${r.headline ? `<h3>${escapeHtml(r.headline)}</h3>` : ""}
  ${r.excerpt ? `<p>${escapeHtml(r.excerpt)}</p>` : ""}
  ${r.sinceLast ? `<p class="since">🔄 ${escapeHtml(r.sinceLast)}</p>` : ""}
  <div class="tags">${tags}</div>
</article>`;
  };
  const sections = [...byDay.entries()]
    .map(([day, items]) => {
      const label =
        day === today
          ? "今天"
          : `${day} ${new Date(items[0].at).toLocaleDateString("zh-CN", { weekday: "short" })}`;
      return `<section><h2>${label} <small>${items.length}</small></h2><div class="grid">${items.map((r) => card(r)).join("\n")}</div></section>`;
    })
    .join("\n");
  const chips = [...byTopic.entries()]
    .sort((a, b) => b[1].length - a[1].length)
    .map(
      ([key, items]) =>
        `<button class="chip" data-topic="${escapeHtml(key)}" style="--h:${hue(key)}">${escapeHtml(items[0].topic)} <b>${items.length}</b></button>`,
    )
    .join("");
  const todayCount = reports.filter((r) => fmtDate(r.at) === today).length;
  const latest = reports[0];
  const stat = (num: number, label: string) => `<div class="stat"><b>${num}</b><span>${label}</span></div>`;
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
${metadata}
<title>主题简报 · Always-on Agent</title>
${themeHead()}
<style>
  * { box-sizing:border-box; }
  body { overflow-wrap:anywhere; margin:0; font-size:15px; line-height:1.55; }
  [data-theme="ink"] h1 { font-family:var(--font-head); }
  main { max-width:1080px; margin:0 auto; padding:40px 20px 80px; }
  header { display:flex; flex-wrap:wrap; align-items:flex-end; justify-content:space-between; gap:20px; margin-bottom:24px; }
  h1 { margin:0; font-size:32px; letter-spacing:-.01em; }
  .sub { margin:6px 0 0; color:var(--muted); font-size:13px; }
  .pulse { display:inline-block; width:8px; height:8px; border-radius:50%; background:#34c759; margin-right:6px; vertical-align:middle; animation:pulse 2s infinite; }
  @keyframes pulse { 0%{box-shadow:0 0 0 0 rgba(52,199,89,.6)} 70%{box-shadow:0 0 0 8px rgba(52,199,89,0)} 100%{box-shadow:0 0 0 0 rgba(52,199,89,0)} }
  .stats { display:flex; gap:8px; flex-wrap:wrap; }
  .stat { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:8px 14px; min-width:78px; text-align:center; }
  .stat b { display:block; font-size:22px; font-variant-numeric:tabular-nums; }
  .stat span { color:var(--muted); font-size:12px; }
  .bar { display:flex; flex-wrap:wrap; gap:8px; align-items:center; margin:0 0 28px; }
  input { min-width:0; flex:1 1 220px; padding:9px 14px; border:1px solid var(--line); border-radius:999px; background:var(--card); color:var(--fg); font-size:14px; }
  .chip { max-width:100%; border:1px solid hsl(var(--h) var(--s) var(--l) / .35); background:hsl(var(--h) var(--s) var(--soft)); color:hsl(var(--h) var(--s) var(--l)); border-radius:999px; padding:6px 12px; font-size:13px; cursor:pointer; }
  .chip b { font-weight:600; opacity:.7; margin-left:2px; }
  .chip.on { background:hsl(var(--h) var(--s) var(--l)); color:var(--card); }
  .chip.all { --h:220; --s:0%; }
  h2 { font-size:13px; letter-spacing:.06em; color:var(--muted); margin:32px 0 10px; font-weight:600; }
  h2 small { font-weight:400; opacity:.7; margin-left:4px; }
  .grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(min(300px,100%),1fr)); gap:14px; }
  .side { display:flex; flex-direction:column; align-items:flex-end; gap:12px; }
  .tools { display:flex; gap:8px; align-items:center; }
  .tbtn { border:1px solid var(--line); background:var(--card); color:var(--fg); border-radius:999px; padding:6px 12px; font:500 13px/1 var(--font-body); cursor:pointer; }
  .tbtn:hover { border-color:var(--accent); }
  [hidden] { display:none !important; }
  .card { position:relative; display:flex; flex-direction:column; gap:8px; padding:16px 18px; background:var(--card); border:1px solid var(--line); border-left:4px solid hsl(var(--h) var(--s) var(--l)); border-radius:14px; color:inherit; text-decoration:none; transition:transform .15s, box-shadow .15s; }
  .card:hover { transform:translateY(-2px); box-shadow:var(--shadow); }
  .card .top { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:12px; font-size:12px; }
  .stretch { position:absolute; inset:0; z-index:1; border-radius:inherit; }
  .right { display:inline-flex; align-items:center; gap:8px; }
  .play { position:relative; z-index:2; width:26px; height:26px; border-radius:50%; border:1px solid hsl(var(--h) var(--s) var(--l) / .5); background:var(--card); color:hsl(var(--h) var(--s) var(--l)); cursor:pointer; font-size:11px; line-height:1; }
  .play:hover, .card.playing .play { background:hsl(var(--h) var(--s) var(--l)); color:var(--card); }
  .card.playing { box-shadow:0 0 0 3px hsl(var(--h) var(--s) var(--l) / .35); }
  .topic { color:hsl(var(--h) var(--s) var(--l)); font-weight:600; letter-spacing:.02em; }
  time { color:var(--muted); font-variant-numeric:tabular-nums; white-space:nowrap; }
  .card h3 { margin:0; font-size:16px; line-height:1.4; }
  .card p { margin:0; color:var(--muted); font-size:13.5px; }
  .tags { display:flex; flex-wrap:wrap; gap:6px; }
  .tags { margin-top:auto; }
  .tag { font-size:11.5px; color:var(--muted); border:1px solid var(--line); border-radius:6px; padding:1px 7px; }
  .card .since { color:var(--fg); font-size:13px; background:hsl(var(--h) var(--s) var(--soft)); border-radius:8px; padding:6px 10px; }
  .tag.new { color:hsl(var(--h) var(--s) var(--l)); border-color:hsl(var(--h) var(--s) var(--l) / .5); }
  .card.big { padding:24px 26px; border-left-width:6px; background:linear-gradient(135deg, hsl(var(--h) var(--s) var(--soft)), var(--card) 60%); }
  .card.big h3 { font-size:22px; }
  .card.big p { font-size:15px; }
  .label { font-size:12px; color:var(--muted); letter-spacing:.06em; margin:0 0 10px; }
  .empty { color:var(--muted); text-align:center; padding:60px 0; font-size:16px; }
  footer { margin-top:48px; color:var(--muted); font-size:12px; text-align:center; }
  kbd { font:11px ui-monospace,monospace; border:1px solid var(--line); border-radius:4px; padding:1px 5px; }
</style>
</head>
<body>
<main>
  <header>
    <div>
      <h1>📰 主题简报</h1>
      <p class="sub"><span class="pulse"></span>Always-on Agent · 更新于 ${escapeHtml(fmtDateTime(now))}</p>
    </div>
    <div class="side">
      <div class="tools">${reports.some((r) => r.audio) ? `<button id="playall" class="tbtn" type="button" title="依次播放当前列表中的简报音频，再次点击停止">▶ 连播</button>` : ""}${themeToggle()}</div>
      <div class="stats">${stat(reports.length, "简报总数")}${stat(byTopic.size, "主题数")}${stat(todayCount, "今日新增")}</div>
    </div>
  </header>
${
  latest
    ? `  <div class="bar"><input id="q" type="search" aria-label="搜索简报" placeholder="搜索主题或正文（按 / 聚焦）"><button class="chip all on" data-topic="">全部 <b>${reports.length}</b></button>${chips}</div>
  <section id="latest"><p class="label">✨ 最新简报</p>${card(latest, true)}</section>
${sections}`
    : '  <p class="empty">暂无简报。</p>'
}
  <p class="empty" role="status" hidden>没有找到匹配的简报。</p>
  <footer>在简报页按 <kbd>Esc</kbd> 返回列表，按 <kbd>←</kbd> 或 <kbd>→</kbd> 翻页。本页每 5 分钟自动刷新。</footer>
</main>
<script>
  const q = document.getElementById("q");
  let topic = "";
  function apply() {
    const s = (q?.value || "").trim().toLowerCase();
    document.querySelectorAll(".card").forEach(c => {
      c.hidden = (topic && c.dataset.topic !== topic) || (s && !c.dataset.search.includes(s));
    });
    document.querySelectorAll("section").forEach(sec => { sec.hidden = ![...sec.querySelectorAll(".card")].some(c => !c.hidden); });
    document.querySelector("[role=status]").hidden = !q || !!document.querySelector(".card:not([hidden])");
  }
  addEventListener("pageshow", apply);
  q?.addEventListener("input", apply);
  document.querySelectorAll(".chip").forEach(b => b.addEventListener("click", () => {
    topic = b.dataset.topic === topic ? "" : b.dataset.topic;
    document.querySelectorAll(".chip").forEach(x => x.classList.toggle("on", x.dataset.topic === topic));
    apply();
  }));
  addEventListener("keydown", e => { if (e.key === "/" && document.activeElement !== q) { e.preventDefault(); q?.focus(); } });
  const au = new Audio();
  let queue = [], playingCard = null;
  function stopAll() { au.pause(); queue = []; setPlaying(null); }
  function setPlaying(card) {
    if (playingCard) { playingCard.classList.remove("playing"); playingCard.querySelector(".play").textContent = "▶"; }
    playingCard = card;
    const control = document.getElementById("playall");
    if (control) control.textContent = card ? "■ 停止" : "▶ 连播";
    if (card) { card.classList.add("playing"); card.querySelector(".play").textContent = "⏸"; card.scrollIntoView({ block: "nearest", behavior: "smooth" }); }
  }
  function playCard(card) { setPlaying(card); au.src = card.querySelector(".play").dataset.audio; au.play().catch(() => setPlaying(null)); }
  au.addEventListener("ended", () => { const next = queue.shift(); next ? playCard(next) : setPlaying(null); });
  document.querySelectorAll(".play").forEach(b => b.addEventListener("click", e => {
    e.preventDefault(); e.stopPropagation();
    const card = b.closest(".card");
    if (playingCard === card) { au.paused ? au.play() : au.pause(); b.textContent = au.paused ? "▶" : "⏸"; return; }
    queue = []; playCard(card);
  }));
  document.getElementById("playall")?.addEventListener("click", () => {
    const cards = [...document.querySelectorAll(".card")].filter(c => !c.hidden && c.querySelector(".play"));
    if (playingCard) return stopAll();
    if (!cards.length) return;
    queue = cards.slice(1); playCard(cards[0]);
  });
  setInterval(() => { if (!q?.value && !topic && !document.hidden && au.paused) location.reload(); }, 300000);
</script>
</body>
</html>
`;
}
