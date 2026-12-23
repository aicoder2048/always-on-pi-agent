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
  const audioCount = reports.filter((r) => r.audio).length;
  const todayCount = reports.filter((r) => fmtDate(r.at) === today).length;
  const latest = reports[0];

  const card = (r: ReportEntry, big = false) => {
    const n = nth.get(r.id)!;
    const when = new Date(r.at);
    const source = sourceLabel(r.source);
    const q = escapeHtml(
      [`简报 ${r.job}`, `#${r.job}`, r.topic, source, r.source, fmtDateTime(when), r.title, r.body, r.headline, r.excerpt]
        .join(" ")
        .toLowerCase(),
    );
    const tags = [
      `<span class="tag">#${r.job}</span>`,
      `<span class="tag">${escapeHtml(source)}</span>`,
      r.links && `<span class="tag">🔗 ${r.links}</span>`,
      r.audio && `<span class="tag audio">🎧 语音</span>`,
      n > 1 && `<span class="tag">第 ${n} 期</span>`,
      r.sinceLast && '<span class="tag new">🔄 有更新</span>',
    ]
      .filter(Boolean)
      .join("");
    return `<article class="card${big ? " big" : ""}" data-topic="${escapeHtml(r.topic.toLowerCase())}" data-title="${escapeHtml(r.title)}" data-search="${q}" style="--h:${hue(r.topic)}">
  <a class="stretch" href="${r.id}.html" aria-label="${escapeHtml(r.title)} · 简报 ${r.job}"></a>
  <div class="top"><span class="topic">${escapeHtml(r.title)}</span><span class="right">${r.audio ? `<button class="play" type="button" data-audio="${escapeHtml(r.audio)}" title="播放或暂停简报" aria-label="播放或暂停简报 ${r.job}">▶</button>` : ""}<time datetime="${when.toISOString()}">${big ? fmtDateTime(when) : when.toTimeString().slice(0, 5)}</time></span></div>
  ${r.headline ? `<h3>${escapeHtml(r.headline)}</h3>` : ""}
  ${r.excerpt ? `<p class="excerpt">${escapeHtml(r.excerpt)}</p>` : ""}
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
      return `<section class="day-sec"><h2>${label} <small>${items.length}</small></h2><div class="list">${items.map((r) => card(r)).join("\n")}</div></section>`;
    })
    .join("\n");

  const chips = [...byTopic.entries()]
    .sort((a, b) => b[1].length - a[1].length)
    .map(
      ([key, items]) =>
        `<button class="chip" type="button" data-topic="${escapeHtml(key)}" style="--h:${hue(key)}">${escapeHtml(items[0].topic)} <b>${items.length}</b></button>`,
    )
    .join("");

  const statRow = (num: number, label: string) =>
    `<div class="stat"><b>${num}</b><span>${label}</span></div>`;

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
${metadata}
<title>主题简报 · 青鸟 Always-on Agent</title>
${themeHead()}
<style>
  * { box-sizing: border-box; }
  html { scroll-behavior: smooth; }
  body { overflow-wrap: anywhere; overflow-x: clip; margin: 0; font-size: 15px; line-height: 1.62; -webkit-font-smoothing: antialiased; }
  [hidden] { display: none !important; }

  .topbar {
    position: sticky; top: 0; z-index: 20;
    padding-top: env(safe-area-inset-top);
    backdrop-filter: blur(14px); -webkit-backdrop-filter: blur(14px);
    background: var(--bar-bg);
    border-bottom: 1px solid var(--line);
  }
  .topbar-in {
    max-width: 1360px; margin: 0 auto; padding: 12px 28px;
    display: flex; align-items: center; justify-content: space-between; gap: 16px; min-height: 60px;
  }
  .brand { min-width: 0; display: flex; align-items: baseline; gap: 12px; flex-wrap: wrap; }
  .eyebrow {
    display: inline-flex; align-items: center; gap: 7px;
    font-size: 12px; font-weight: 700; letter-spacing: .07em; color: var(--accent); text-transform: uppercase;
  }
  .brand h1 {
    margin: 0; font-family: var(--font-head); font-size: clamp(20px, 2.4vw, 24px);
    letter-spacing: -.015em; font-weight: 600; line-height: 1.2;
  }
  .brand-sub { color: var(--muted); font-size: 12.5px; display: inline-flex; align-items: center; gap: 6px; }
  .pulse {
    display: inline-block; width: 7px; height: 7px; border-radius: 50%; background: var(--accent);
    animation: pulse 2.4s infinite;
  }
  @keyframes pulse {
    0% { box-shadow: 0 0 0 0 rgba(19,107,94,.45); }
    70% { box-shadow: 0 0 0 7px rgba(19,107,94,0); }
    100% { box-shadow: 0 0 0 0 rgba(19,107,94,0); }
  }
  .topbar-tools { display: flex; align-items: center; gap: 8px; flex: none; }

  .shell {
    max-width: 1360px; margin: 0 auto;
    padding: 28px 28px calc(112px + env(safe-area-inset-bottom));
    display: grid; grid-template-columns: 248px minmax(0, 1fr) 252px; gap: 32px; align-items: start;
  }
  .rail-left, .rail-right {
    position: sticky; top: calc(78px + env(safe-area-inset-top));
    max-height: calc(100dvh - 96px); overflow-y: auto;
    display: flex; flex-direction: column; gap: 16px; min-width: 0;
  }
  .panel {
    background: var(--card); border: 1px solid var(--line); border-radius: 16px; padding: 16px;
    box-shadow: var(--shadow);
  }
  .panel-title {
    margin: 0 0 12px; font-size: 11.5px; font-weight: 700; letter-spacing: .09em;
    color: var(--muted); text-transform: uppercase;
  }

  .search-wrap { position: relative; display: flex; align-items: center; }
  input[type="search"] {
    width: 100%; min-width: 0; padding: 10px 34px 10px 14px;
    border: 1px solid var(--line); border-radius: 12px;
    background: var(--card2); color: var(--fg); font-size: 14px; font-family: inherit;
    transition: border-color .15s, background-color .15s;
  }
  input[type="search"]:focus {
    outline: none; border-color: var(--accent); background: var(--card);
    box-shadow: 0 0 0 3px var(--accent-soft);
  }
  .search-kbd {
    position: absolute; right: 10px; pointer-events: none;
    font: 11px ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--muted);
    border: 1px solid var(--line); border-radius: 5px; padding: 1px 6px; background: var(--card);
  }

  .queue-row { margin-top: 10px; display: flex; }
  .tbtn {
    display: inline-flex; align-items: center; justify-content: center; gap: 6px;
    border: 1px solid var(--line); background: var(--card); color: var(--fg);
    border-radius: 999px; padding: 8px 14px; font: 500 13px/1 var(--font-body);
    cursor: pointer; white-space: nowrap; transition: border-color .15s, background-color .15s, color .15s;
    -webkit-tap-highlight-color: transparent;
  }
  .queue-row .tbtn { width: 100%; border-radius: 11px; padding: 9px 14px; }
  .tbtn.active { background: var(--accent); color: var(--accent-fg); border-color: var(--accent); }

  .chips { display: flex; flex-wrap: wrap; gap: 7px; }
  .chip {
    max-width: 100%; display: inline-flex; align-items: center; gap: 5px;
    border: 1px solid var(--line); background: var(--card); color: var(--fg);
    border-radius: 999px; padding: 6px 12px; font: 500 13px/1.2 var(--font-body);
    cursor: pointer; transition: border-color .15s, background-color .15s, color .15s;
    -webkit-tap-highlight-color: transparent;
  }
  .chip b { font-weight: 600; opacity: .72; font-variant-numeric: tabular-nums; font-size: 12px; }
  .chip.on { background: var(--accent); color: var(--accent-fg); border-color: var(--accent); }
  .chip.on b { opacity: .92; }

  .feed { min-width: 0; }
  .label {
    font-size: 11.5px; color: var(--accent); font-weight: 700; letter-spacing: .09em;
    margin: 0 0 12px; text-transform: uppercase;
  }
  .day-sec { margin-top: 28px; }
  .day-sec h2 {
    font-size: 12px; letter-spacing: .08em; color: var(--muted); margin: 0 0 12px;
    font-weight: 700; text-transform: uppercase; display: flex; align-items: center; gap: 8px;
  }
  .day-sec h2::after { content: ""; flex: 1; height: 1px; background: var(--line-soft); }
  .day-sec h2 small { font-weight: 600; opacity: .75; font-variant-numeric: tabular-nums; }
  .list { display: flex; flex-direction: column; gap: 12px; }

  .card {
    position: relative; display: flex; flex-direction: column; gap: 9px;
    padding: 18px 20px; background: var(--card); border: 1px solid var(--line);
    border-left: 3.5px solid hsl(var(--h) var(--s) var(--l));
    border-radius: 15px; color: inherit; text-decoration: none;
    box-shadow: var(--shadow);
    transition: transform .15s, box-shadow .15s, border-color .15s;
  }
  .card.big {
    padding: 24px 26px; border-left-width: 4.5px; border-left-color: var(--accent);
    background: linear-gradient(145deg, var(--accent-soft), var(--card) 56%);
  }
  .card.playing { box-shadow: 0 0 0 2px var(--accent), var(--shadow); }
  .stretch { position: absolute; inset: 0; z-index: 1; border-radius: inherit; }
  .card .top { display: flex; justify-content: space-between; align-items: center; gap: 10px; font-size: 12.5px; }
  .topic { color: hsl(var(--h) var(--s) var(--l)); font-weight: 600; letter-spacing: .01em; min-width: 0; }
  .right { display: inline-flex; align-items: center; gap: 8px; flex: none; }
  .play {
    position: relative; z-index: 2; width: 32px; height: 32px; border-radius: 50%;
    border: 1px solid color-mix(in srgb, var(--accent) 55%, var(--line));
    background: var(--card); color: var(--accent); cursor: pointer; font-size: 11px; line-height: 1;
    display: grid; place-items: center; transition: background-color .15s, color .15s, border-color .15s;
    -webkit-tap-highlight-color: transparent;
  }
  .card.playing .play { background: var(--accent); color: var(--accent-fg); border-color: var(--accent); }
  time { color: var(--muted); font-variant-numeric: tabular-nums; white-space: nowrap; font-size: 12.5px; }
  .card h3 { margin: 0; font-family: var(--font-head); font-size: 18px; line-height: 1.42; font-weight: 600; letter-spacing: -.01em; }
  .card.big h3 { font-size: clamp(20px, 2.5vw, 24px); line-height: 1.35; }
  .card .excerpt { margin: 0; color: var(--muted); font-size: 14px; line-height: 1.62; }
  .card.big .excerpt { font-size: 15px; color: color-mix(in srgb, var(--fg) 78%, var(--muted)); }
  .card .since {
    margin: 0; color: var(--fg); font-size: 13px; background: var(--card2);
    border-radius: 9px; padding: 8px 11px; line-height: 1.5;
  }
  .tags { display: flex; flex-wrap: wrap; gap: 6px; padding-top: 2px; }
  .tag {
    font-size: 11.5px; color: var(--muted); border: 1px solid var(--line);
    border-radius: 6px; padding: 2px 8px; font-variant-numeric: tabular-nums; background: var(--card);
  }
  .tag.audio { color: var(--accent); border-color: color-mix(in srgb, var(--accent) 36%, var(--line)); background: var(--accent-soft); }
  .tag.new { color: var(--accent); border-color: color-mix(in srgb, var(--accent) 40%, var(--line)); }

  .stats-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
  .stat {
    background: var(--card2); border: 1px solid var(--line-soft); border-radius: 12px;
    padding: 11px 10px; text-align: center;
  }
  .stat b { display: block; font-size: 20px; color: var(--accent); font-variant-numeric: tabular-nums; line-height: 1.2; }
  .stat span { color: var(--muted); font-size: 11.5px; }
  .stat-meta {
    margin-top: 12px; padding-top: 11px; border-top: 1px solid var(--line-soft);
    font-size: 12px; color: var(--muted); display: flex; justify-content: space-between; gap: 8px;
  }
  .stat-meta strong { color: var(--fg); font-weight: 500; font-variant-numeric: tabular-nums; text-align: right; }

  .kbd-hints { font-size: 12.5px; color: var(--muted); line-height: 1.8; }
  .kbd-hints div { display: flex; justify-content: space-between; gap: 8px; }
  kbd { font: 11px ui-monospace, SFMono-Regular, Menlo, monospace; border: 1px solid var(--line); border-radius: 4px; padding: 1px 6px; background: var(--card2); color: var(--fg); }

  .empty { color: var(--muted); text-align: center; padding: 56px 16px; font-size: 15.5px; background: var(--card); border: 1px solid var(--line); border-radius: 16px; }
  footer {
    max-width: 1360px; margin: 0 auto; padding: 18px 28px calc(24px + env(safe-area-inset-bottom));
    border-top: 1px solid var(--line-soft); color: var(--muted); font-size: 12.5px; text-align: center;
  }

  .mini-player {
    position: fixed; left: 50%; bottom: calc(16px + env(safe-area-inset-bottom)); transform: translateX(-50%); z-index: 30;
    display: none; align-items: center; gap: 10px;
    width: min(640px, calc(100% - 24px)); background: linear-gradient(var(--card), var(--card)), var(--bg); border: 1px solid var(--line);
    border-radius: 999px; padding: 8px 12px; box-shadow: var(--shadow-lg); font-size: 13px;
  }
  .mini-player.on { display: flex; }
  .mini-title { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-weight: 600; }
  .mini-time { color: var(--muted); font-variant-numeric: tabular-nums; font-size: 12px; white-space: nowrap; }

  @media (hover: hover) {
    .tbtn:hover, .chip:hover { border-color: var(--accent); background: var(--card2); }
    .chip.on:hover, .tbtn.active:hover { background: var(--accent); color: var(--accent-fg); filter: brightness(1.06); }
    .card:hover { transform: translateY(-2px); box-shadow: var(--shadow-lg); border-color: color-mix(in srgb, var(--accent) 35%, var(--line)); }
    .play:hover { background: var(--accent); color: var(--accent-fg); border-color: var(--accent); }
  }
  @media (hover: none) {
    .search-kbd, .kbd-hints, .kbd-hint { display: none !important; }
  }

  @media (max-width: 1023px) and (min-width: 901px) {
    .shell { grid-template-columns: 236px minmax(0, 1fr); gap: 24px; padding: 22px 20px calc(112px + env(safe-area-inset-bottom)); }
    .rail-right { grid-column: 2; position: static; max-height: none; }
    .stats-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); }
  }

  @media (max-width: 900px) {
    .topbar-in { padding: 8px 16px; min-height: 54px; gap: 10px; }
    .brand { flex-direction: column; gap: 1px; }
    .brand-sub { display: none; }
    .eyebrow { font-size: 11px; }
    .brand h1 { font-size: 19px; }
    .shell {
      display: flex; flex-direction: column; gap: 14px;
      padding: 14px 16px calc(116px + env(safe-area-inset-bottom));
    }
    .rail-left, .rail-right, .feed { position: static; max-height: none; overflow: visible; gap: 10px; width: 100%; max-width: 100%; min-width: 0; }
    .rail-left .panel { padding: 12px; border-radius: 14px; max-width: 100%; min-width: 0; }
    .rail-left .panel-title { display: none; }
    .search-row { display: flex; gap: 8px; align-items: center; }
    .search-wrap { flex: 1; min-width: 0; }
    input[type="search"] { font-size: 16px; padding: 11px 14px; min-height: 44px; border-radius: 12px; }
    .queue-row { margin-top: 0; flex: none; }
    .queue-row .tbtn { width: auto; min-height: 44px; padding: 0 14px; border-radius: 12px; }
    .chips-panel { padding: 0 !important; background: transparent !important; border: 0 !important; box-shadow: none !important; width: 100%; max-width: 100%; overflow: hidden; }
    .chips {
      flex-wrap: nowrap; overflow-x: auto; max-width: 100%; -webkit-overflow-scrolling: touch;
      scrollbar-width: none; padding: 2px 0; gap: 8px;
    }
    .chips::-webkit-scrollbar { display: none; }
    .chip { flex: none; min-height: 44px; padding: 0 15px; font-size: 14px; }
    .play { width: 44px; height: 44px; font-size: 14px; }
    .card { padding: 16px; border-radius: 14px; }
    .card.big { padding: 18px 16px; }
    .card h3 { font-size: 17px; }
    .card.big h3 { font-size: 20px; }
    .mini-player {
      bottom: calc(10px + env(safe-area-inset-bottom));
      width: calc(100% - 16px); border-radius: 16px; padding: 8px 10px; gap: 8px;
    }
    .mini-player .tbtn { min-height: 44px; min-width: 44px; padding: 0 12px; border-radius: 12px; }
    .stats-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px; }
    .stat { padding: 9px 4px; }
    .stat b { font-size: 17px; }
    .stat span { font-size: 11px; }
    footer { padding: 16px 16px calc(24px + env(safe-area-inset-bottom)); }
  }
  @media (max-width: 480px) {
    .topbar .theme-toggle .t-lbl { display: none; }
  }
</style>
</head>
<body>
<header class="topbar">
  <div class="topbar-in">
    <div class="brand">
      <span class="eyebrow">青鸟 · News</span>
      <h1>主题简报</h1>
      <span class="brand-sub"><span class="pulse"></span>更新于 ${escapeHtml(fmtDateTime(now))}</span>
    </div>
    <div class="topbar-tools">
      ${themeToggle()}
    </div>
  </div>
</header>
<main class="shell">
${
  latest
    ? `  <aside class="rail-left" aria-label="筛选与检索">
    <div class="panel">
      <h2 class="panel-title">检索与连播</h2>
      <div class="search-row">
        <div class="search-wrap">
          <input id="q" type="search" aria-label="搜索简报" placeholder="搜索主题、摘要或正文">
          <kbd class="search-kbd" aria-hidden="true">/</kbd>
        </div>
        ${audioCount ? `<div class="queue-row"><button id="playall" class="tbtn" type="button" title="依次播放当前列表中的简报音频，再次点击停止">▶ 连播</button></div>` : ""}
      </div>
    </div>
    <div class="panel chips-panel">
      <h2 class="panel-title">主题索引</h2>
      <div class="chips" role="group" aria-label="按主题筛选">
        <button class="chip all on" type="button" data-topic="">全部 <b>${reports.length}</b></button>${chips}
      </div>
    </div>
  </aside>
  <div class="feed">
    <section id="latest"><p class="label">最新简报</p>${card(latest, true)}</section>
${sections}
    <p class="empty" role="status" hidden>没有找到匹配的简报。</p>
  </div>`
    : `  <aside class="rail-left" aria-label="索引"></aside>
  <div class="feed">
    <p class="empty">暂无简报。</p>
    <p class="empty" role="status" hidden>没有找到匹配的简报。</p>
  </div>`
}
  <aside class="rail-right" aria-label="归档统计">
    <div class="panel">
      <h2 class="panel-title">归档统计</h2>
      <div class="stats-grid">
        ${statRow(reports.length, "简报总数")}
        ${statRow(byTopic.size, "主题数")}
        ${statRow(audioCount, "语音就绪")}
        ${statRow(todayCount, "今日新增")}
      </div>
      <div class="stat-meta"><span>最近更新</span><strong>${escapeHtml(fmtDateTime(now))}</strong></div>
    </div>
    <div class="panel kbd-hints">
      <h2 class="panel-title">快捷键</h2>
      <div><span>聚焦搜索</span><kbd>/</kbd></div>
      <div><span>简报页返回</span><kbd>Esc</kbd></div>
      <div><span>简报页翻页</span><span><kbd>←</kbd> <kbd>→</kbd></span></div>
    </div>
  </aside>
</main>
<footer><span class="kbd-hint">按 <kbd>/</kbd> 搜索，在简报页按 <kbd>Esc</kbd> 返回、<kbd>←</kbd>/<kbd>→</kbd> 翻页 · </span>本页每 5 分钟自动刷新</footer>
<div id="mini-player" class="mini-player" role="region" aria-label="音频播放">
  <button id="mp-toggle" class="tbtn" type="button" aria-label="播放或暂停">⏸</button>
  <span id="mp-title" class="mini-title"></span>
  <span id="mp-time" class="mini-time">0:00</span>
  <button id="mp-stop" class="tbtn" type="button">■ 停止</button>
</div>
<script>
  const q = document.getElementById("q");
  let topic = "";
  function apply() {
    const s = (q?.value || "").trim().toLowerCase();
    document.querySelectorAll(".card").forEach(c => {
      c.hidden = (topic && c.dataset.topic !== topic) || (s && !c.dataset.search.includes(s));
    });
    document.querySelectorAll(".feed section").forEach(sec => { sec.hidden = ![...sec.querySelectorAll(".card")].some(c => !c.hidden); });
    const status = document.querySelector("[role=status]");
    if (status) status.hidden = !q || !!document.querySelector(".card:not([hidden])");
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
  const mp = document.getElementById("mini-player"), mpTitle = document.getElementById("mp-title"),
    mpTime = document.getElementById("mp-time"), mpToggle = document.getElementById("mp-toggle");
  const fmt = (s) => { s = Math.max(0, Math.floor(s || 0)); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); };
  let queue = [], playingCard = null;
  function stopAll() { au.pause(); queue = []; setPlaying(null); }
  function setPlaying(card) {
    if (playingCard) { playingCard.classList.remove("playing"); playingCard.querySelector(".play").textContent = "▶"; }
    playingCard = card;
    const control = document.getElementById("playall");
    if (control) { control.textContent = card ? "■ 停止" : "▶ 连播"; control.classList.toggle("active", !!card); }
    if (mp) mp.classList.toggle("on", !!card);
    if (card) {
      card.classList.add("playing");
      card.querySelector(".play").textContent = "⏸";
      if (mpTitle) mpTitle.textContent = card.dataset.title || "";
      if (mpToggle) mpToggle.textContent = "⏸";
      card.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }
  function playCard(card) { setPlaying(card); au.src = card.querySelector(".play").dataset.audio; au.play().catch(() => setPlaying(null)); }
  au.addEventListener("ended", () => { const next = queue.shift(); next ? playCard(next) : setPlaying(null); });
  au.addEventListener("timeupdate", () => { if (mpTime) mpTime.textContent = fmt(au.currentTime) + (au.duration ? " / " + fmt(au.duration) : ""); });
  au.addEventListener("play", () => { if (mpToggle) mpToggle.textContent = "⏸"; if (playingCard) playingCard.querySelector(".play").textContent = "⏸"; });
  au.addEventListener("pause", () => { if (mpToggle) mpToggle.textContent = "▶"; if (playingCard) playingCard.querySelector(".play").textContent = "▶"; });
  mpToggle?.addEventListener("click", () => { if (!playingCard) return; au.paused ? au.play() : au.pause(); });
  document.getElementById("mp-stop")?.addEventListener("click", stopAll);
  document.querySelectorAll(".play").forEach(b => b.addEventListener("click", e => {
    e.preventDefault(); e.stopPropagation();
    const card = b.closest(".card");
    if (playingCard === card) { au.paused ? au.play() : au.pause(); return; }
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
