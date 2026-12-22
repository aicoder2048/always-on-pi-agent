import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { clean, fit } from "../../../channels/tui/cards.ts";
import { summary } from "./learning.ts";
import { dueReview, intervals, type Review, type StudyPlan, type Unit } from "../database/memory.ts";
import { brush, type Palette } from "../../../channels/tui/theme.ts";

export type BookView = "words" | "progress";

export type Playback = "idle" | "loading" | "playing" | { error: string };
const icons = { idle: "▶", loading: "…", playing: "■" };
const actions = { idle: "播放", loading: "取消", playing: "停止" };

export function playerLabel(playback: Playback) {
  const state = typeof playback === "string" ? playback : "idle";
  return ` ${icons[state]} ${actions[state]}  Space `;
}

export function bookLayout(width: number, height: number, view: BookView) {
  const columns = Math.min(3, Math.max(1, Math.floor(width / (view === "words" ? 48 : 56))));
  const detail = width < 60 ? 5 : width < 116 ? 3 : 2;
  const rows = Math.max(1, height - 7 - detail);
  return { columns, rows, pageSize: columns * rows };
}

export function wordGrid(width: number, height: number, view: BookView, total: number) {
  const layout = bookLayout(width, height, view);
  const cellWidth = Math.floor((Math.max(1, width - 4) + 3) / layout.columns) - 3;
  const digits = String(total).length;
  const wordWidth = Math.max(1, Math.floor((cellWidth - digits - 5) * 0.49));
  return { ...layout, cellWidth, digits, wordWidth, playAt: digits + 1 };
}

function plain(text: string) {
  return clean(text).replaceAll("\n", " ");
}

export function renderBook(
  plan: StudyPlan,
  unit: Unit,
  view: BookView,
  index: number,
  theme: Palette,
  width: number,
  height: number,
  now = Date.now(),
  playback: Playback = "idle",
): string[] {
  if (height < 1 || width < 1) return [];
  const paint = brush(theme);
  const { columns, rows, pageSize, cellWidth, digits, wordWidth } = wordGrid(
    width,
    height,
    view,
    plan.words.length,
  );
  const { words, bookTitle, used, limit, available } = plan;
  const { learned, total, percent, active, due, fresh } = summary(words, now);
  const progress = view === "progress";
  const selected = Math.min(Math.max(0, index), Math.max(0, total - 1));
  const page = Math.floor(selected / pageSize);
  const start = page * pageSize;
  const size = Math.max(width - 4, 1);
  const narrow = width < 60;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const pageLabel = `第 ${page + 1} / ${pages} 页`;
  const tab = paint(progress ? " 进度 " : " 词义 ", "ink", true, "mint");
  const label = paint(plain(bookTitle) + "  ", "text", true) + tab;
  const rule = paint("─".repeat(size), "track");
  const stats =
    `掌握 ${learned}/${total}   到期 ${due}` +
    (narrow ? "" : `   学习中 ${active}   未学 ${fresh}   轮次进度 ${percent}%`);
  const today = `全部词库已学新词 ${used}/${limit}` + (narrow ? "" : `   本册还可学 ${available} 个新词`);
  const lines = [
    fit(label, size - visibleWidth(pageLabel)) + paint(pageLabel, "mint"),
    paint("本册  ", "mint", true) + paint(stats, "text"),
    paint("今日  ", "mint", true) + paint(today, "text"),
    rule,
  ];

  const canLearn = new Set(words.filter((w) => w.fresh).slice(0, available));
  function when(entry: Review) {
    if (entry.mastered) return "已掌握";
    if (entry.fresh) return canLearn.has(entry) ? "今天可学" : "待安排";
    if (dueReview(entry, now)) return "已到期";
    const date = new Date(entry.due);
    return `${date.getMonth() + 1}/${date.getDate()} ${date.toTimeString().slice(0, 5)}`;
  }

  const state = typeof playback === "string" ? playback : "idle";
  const meaning = (entry: Review) => plain(entry.meanings.join("、"));
  function cell(i: number) {
    const entry = words[i];
    if (!entry) return fit("", cellWidth);
    const number = String(i + 1).padStart(digits);
    const word = fit(plain(entry.word), wordWidth);
    const value = progress ? `${entry.stage}/5  ${when(entry)}` : meaning(entry);
    const icon = progress ? "  " : ` ${icons[i === selected ? state : "idle"]} `;
    if (i === selected)
      return paint(fit(`›${number}${icon}${word}  ${value}`, cellWidth), "mint", true, "live");
    const tone = progress && dueReview(entry, now) ? "amber" : "text";
    return fit(
      paint(" " + number + icon, "muted") + paint(word + "  ", "mint") + paint(value, tone),
      cellWidth,
    );
  }
  for (let row = 0; row < rows; row++) {
    const cells = Array.from({ length: columns }, (_, col) => cell(start + col * rows + row));
    lines.push(cells.join(paint(" │ ", "track")));
  }
  lines.push(rule);

  const current = words[selected];
  if (current) {
    const text = paint(plain(current.word), "mint", true) + paint("   " + meaning(current), "text");
    lines.push(...wrapTextWithAnsi(text, size));
    const mistake = current.last_mistake ? `   上次错误  ${plain(current.last_mistake)}` : "";
    const stage = current.fresh ? "新词" : `第 ${current.stage} 轮`;
    lines.push(paint(`${stage}   ${when(current)}${mistake}`, mistake ? "amber" : "muted"));
  } else {
    lines.push(paint("词表为空，按 Esc 返回后用 /add 加词。", "muted"));
  }
  const unitName = unit === "day" ? "天" : "分钟";
  const ladder =
    `间隔  ${intervals.join(" → ")} ${unitName}` +
    (width < 80 ? "" : "   答对进一轮，答错回到第 0 轮，第 5 轮掌握");
  const keys = narrow
    ? "←→ 翻页  ↑↓ 选词  Tab 切换  Esc"
    : `←→ 翻页   ↑↓ 选词   Tab ${progress ? "词义" : "进度"}   Esc 退出   Home/End 首尾` +
      (width < 80 ? "" : "   数字+Enter 跳页");
  let controls = paint(keys, "mint", true);
  if (!progress && current) {
    const button = paint(playerLabel(playback), "ink", true, state === "idle" ? "mint" : "amber");
    const help = ["   " + keys, "  ←→ 翻页  ↑↓ 选词  Tab 进度  Esc 退出", "  ↑↓ 选词  Esc", "  Esc"];
    const hint = help.find((text) => visibleWidth(button + text) <= size) ?? "";
    controls = button + paint(hint, "mint", true);
  }
  const end = [
    typeof playback === "object" ? paint(plain(playback.error), "amber") : paint(ladder, "muted"),
    controls,
  ];
  while (lines.length < height - end.length) lines.push("");
  return [...lines.slice(0, Math.max(0, height - end.length)), ...end.slice(-height)].map((line) =>
    fit("  " + fit(line, size), width),
  );
}
