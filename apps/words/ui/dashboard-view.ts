import { brush, type Palette } from "../../../channels/tui/theme.ts";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { clean, fit, renderCard } from "../../../channels/tui/cards.ts";
import type { statsSnapshot } from "./dashboard.ts";
import { intervals } from "../database/memory.ts";

type LearningStats = ReturnType<typeof statsSnapshot>;

function split(left: string, right: string, width: number) {
  const room = width - visibleWidth(right);
  return room > visibleWidth(left) ? fit(left, room) + right : truncateToWidth(left, width, "…");
}

function columns(cells: string[], width: number) {
  return cells
    .map((cell, i) => {
      const size = Math.floor((width * (i + 1)) / cells.length) - Math.floor((width * i) / cells.length);
      return fit(" ".repeat(Math.max(0, Math.floor((size - visibleWidth(cell)) / 2))) + cell, size);
    })
    .join("");
}

function mode(d: LearningStats) {
  return d.unit === "day" ? "日常 · 按天" : "演示 · 按分钟";
}

export function renderStats(d: LearningStats, theme: Palette, width: number) {
  if (width >= 94) return overview(d, theme, width);
  const { book: b, plan } = d;
  const compact = width < 56;
  return renderCard(
    {
      title: d.title,
      badge: compact ? (d.unit === "day" ? "按天" : "按分钟") : mode(d),
      rows: [
        { label: "本册", text: `${clean(plan.bookTitle).replaceAll("\n", " ")} · ${b.total} 词` },
        { label: "今日新词", text: `全部词库 ${plan.used}/${plan.limit}` },
        { label: "轮次进度", text: `${b.steps}/${b.goal} 轮 · ${b.percent}%` },
        {
          label: "词数",
          text: `到期 ${b.due} · 未学 ${b.fresh}${compact ? "\n" : " · "}学习中 ${b.active} · 已掌握 ${b.learned}`,
        },
        { label: "第 0–4 轮", text: d.rounds.join(compact ? "/" : " / ") + " 词" },
        {
          label: "复习间隔",
          text: intervals.join(compact ? "→" : " → ") + (d.unit === "day" ? " 天" : " 分钟"),
        },
      ],
    },
    theme,
    width,
  );
}

function overview(d: LearningStats, theme: Palette, width: number) {
  const paint = brush(theme);
  const b = d.book;
  const bookTitle = truncateToWidth(clean(d.plan.bookTitle), 20, "…");
  const w = Math.max(width - 4, 1);
  const title = paint("▂▅█", "mint") + paint("  " + clean(d.title).replaceAll("\n", " "), "text", true);
  const badge = paint(" " + mode(d) + " ", "mint", true, "live");
  const quota = paint(`今日新词（全部词库） ${d.plan.used}/${d.plan.limit}    `, "muted");
  const heading = split(title, quota + badge, w);
  const percent = paint(b.percent + "%", "mint", true);
  const progress = (size: number, value = b.steps, total = b.goal) => {
    const filled = total && value ? Math.min(size, Math.max(1, Math.round((size * value) / total))) : 0;
    return paint("━".repeat(filled), "mint") + paint("━".repeat(size - filled), "track");
  };
  const unit = d.unit === "day" ? "天" : "分钟";
  const left = Math.floor(w * 0.4) - 6;
  const right = w - left - 14;
  const rounds = paint(`${b.steps} / ${b.goal} 轮`, "muted");
  const length = Math.max(1, left - visibleWidth(percent + rounds) - 4);
  const stats = [
    split(paint(bookTitle, "text", true), paint(`共 ${b.total} 词`, "muted"), left),
    "",
    percent + "  " + progress(length) + "  " + rounds,
    "",
    paint(columns(["到期", "未学", "学习中", "已掌握"], left), "muted"),
    columns(
      [b.due, b.fresh, b.active, b.learned].map((n, i) => paint(String(n), !i && n ? "amber" : "text", true)),
      left,
    ),
  ];
  const counts = [b.fresh, ...d.rounds, b.learned];
  const grid = (label: string, cells: string[]) => paint(label + "  ", "muted") + columns(cells, right - 6);
  const spacing = [
    split(paint("间隔复习", "text", true), paint("答对进一轮，答错回到第 0 轮", "muted"), right),
    "",
    grid("轮次", ["新词", "0 轮", ...intervals.slice(1).map((_, i) => i + 1 + " 轮"), "掌握"]),
    grid(
      "    ",
      counts.map((n) => progress(width < 108 ? 3 : 5, n, b.total)),
    ),
    grid(
      "词数",
      counts.map((n) => paint(String(n), n ? "text" : "muted", !!n)),
    ),
    grid(
      "间隔",
      [
        width < 108 ? "计划" : "按计划",
        ...intervals.map((n) => n + (width < 108 ? unit[0] : unit)),
        "结束",
      ].map((s) => paint(s, "muted")),
    ),
  ];
  const panel = (line: string, size: number) =>
    paint("   " + fit(line, size) + "   ", "text", false, "panel");
  const pair = (l: string, r: string) => "  " + panel(l, left) + "  " + panel(r, right);
  return ["  " + heading, "", pair("", ""), ...stats.map((s, i) => pair(s, spacing[i])), pair("", "")];
}
