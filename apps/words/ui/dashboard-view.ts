import { brush, type Palette } from "../../../channels/tui/theme.ts";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { clean, fit, renderCard } from "../../../channels/tui/cards.ts";
import type { dashboard, statsSnapshot } from "./dashboard.ts";
import { intervals } from "../database/memory.ts";

type Snapshot = ReturnType<typeof dashboard>;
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

export function renderHeader(d: Snapshot, theme: Palette, width: number, rows: number) {
  return overview(d, theme, width, { view: d, rows });
}

function overview(
  d: LearningStats,
  theme: Palette,
  width: number,
  header?: { view: Snapshot; rows: number },
) {
  const paint = brush(theme);
  const b = d.book;
  const bookTitle = truncateToWidth(clean(d.plan.bookTitle), 20, "…");
  const w = Math.max(width - 4, 1);
  const title = paint("▂▅█", "mint") + paint("  " + clean(d.title).replaceAll("\n", " "), "text", true);
  const badge = paint(" " + mode(d) + " ", "mint", true, "live");
  const quota = paint(`今日新词（全部词库） ${d.plan.used}/${d.plan.limit}    `, "muted");
  const heading = split(title, (width >= 80 ? quota : "") + badge, w);
  const percent = paint(b.percent + "%", "mint", true);
  const progress = (size: number, value = b.steps, total = b.goal) => {
    const filled = total && value ? Math.min(size, Math.max(1, Math.round((size * value) / total))) : 0;
    return paint("━".repeat(filled), "mint") + paint("━".repeat(size - filled), "track");
  };
  const unit = d.unit === "day" ? "天" : "分钟";
  if (header && (width < 94 || header.rows < 31)) {
    const { view, rows } = header;
    const counts = "到期 " + b.due + "   掌握 " + b.learned + "/" + b.total;
    const label = bookTitle + "  " + percent;
    const room = w - visibleWidth(label + counts) - 5;
    const book = label + (room >= 4 ? "  " + progress(Math.min(30, room)) : "");
    const lines = [heading, split(book, paint(counts, "text"), w)];
    if (rows >= 22)
      lines.push(
        paint(`间隔    ${intervals.join(" → ")} ${unit}` + (width >= 52 ? "   第 5 轮掌握" : ""), "muted"),
      );
    if (rows >= 24 && width >= 55) {
      lines.push(
        "",
        paint("  " + fit(view.headline, w - 2), "mint", true, "panel"),
        paint("  " + fit(view.detail, w - 2), "text", false, "panel"),
      );
    }
    return lines.map((line) => truncateToWidth("  " + line, width, "…"));
  }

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
  const lines = ["  " + heading, "", pair("", ""), ...stats.map((s, i) => pair(s, spacing[i])), pair("", "")];
  if (header && header.rows >= 37 && width >= 108) {
    const { view } = header;
    const activity = view.recent.length
      ? view.recent.map((task) =>
          split(
            paint(task.time + "   ", "muted") + paint(`#${task.id}  ${task.source}`, "text"),
            paint(task.state, task.state === "已完成" ? "mint" : "amber"),
            right,
          ),
        )
      : [
          "用户请求   →   前台接收，交给子 Agent 执行",
          "定时检查   →   优先复习，空闲时主动闲聊",
          "学生交卷   →   子 Agent 判题并更新进度",
        ].map((s) => paint(s, "muted"));
    lines.push(
      "",
      pair("", ""),
      pair(
        paint("下一步", "muted"),
        split(
          paint(view.recent.length ? "最近任务" : "任务来源", "text", true),
          paint(view.recent.length ? "/status" : "Inbox", "muted"),
          right,
        ),
      ),
      pair("", ""),
      pair(paint(view.headline, view.waiting ? "amber" : "mint", true), activity[0]),
      pair("", activity[1] ?? ""),
      pair(paint(view.detail, "text"), activity[2] ?? ""),
      pair("", ""),
    );
  }
  return lines;
}

export function renderDashboard(d: Snapshot, theme: Palette, width: number, rows = 40) {
  const paint = brush(theme);
  const w = Math.max(width - 4, 1);
  const short = width < 108;
  const paused = d.timer.paused;
  const status = paint("● " + d.status, d.waiting || d.status.includes("晕倒") ? "amber" : "mint", true);
  const timing = d.nextDue ? "最早到期 " + d.nextDue : d.unit === "day" ? "每天 19 点检查" : "每分钟检查";
  const flow =
    short && !d.running && !d.pending && !d.waiting
      ? width < 45
        ? "请求 · 定时 · 交卷"
        : "请求 · 定时 · 交卷 → 子 Agent"
      : d.flow;
  const summary = split(
    status + "    " + paint(flow, "muted"),
    paint(paused ? "/timer resume 恢复复习" : timing, "muted"),
    w,
  );
  const [first, ...others] = d.hint.split(/ {2,}/);
  function shortcut(cmd: string, primary = false) {
    if (d.sheet && (cmd === "/skip" || cmd === "/done")) return paint(cmd, "muted");
    return primary ? paint(" " + cmd + " ", "ink", true, "mint") : paint(cmd, "mint", true);
  }
  let hint = first.replace(/^\/[a-z]+/, (cmd) => shortcut(cmd, true));
  for (const part of others) {
    if (visibleWidth(hint + part) + 4 <= w)
      hint += "    " + part.replace(/\/[a-z]+(?: \d+)?/, (cmd) => shortcut(cmd));
  }
  const navigation = [
    ["/progress", "复习进度"],
    ["/words", "单词本"],
    ["/agent", "智能体"],
    ["/stats", "学习概览"],
  ].filter(([command]) => !d.hint.includes(command));
  const help = paint("Tab 补全    /quit 退出", "muted");
  for (const level of [2, 1, 0]) {
    const shortcuts = navigation.map(([command, label]) => {
      const detail = level ? label : "";
      return paint(command, "mint", true) + (detail ? " " + detail : "");
    });
    const gap = level === 2 ? "    " : "  ";
    const combined = [hint, ...shortcuts].join(gap);
    if (visibleWidth(combined) + (level === 2 ? visibleWidth(help) + 2 : 0) <= w) {
      hint = combined;
      break;
    }
  }
  const timer =
    width >= 130 || width < 78
      ? `复习 ${d.timer.clock.slice(0, 5)}  闲聊 ${d.chat.clock.slice(0, 5)}`
      : `复习 ${d.timer.clock.slice(0, 5)}`;
  const out = d.unread > 1 ? `${d.unread} 项 · ${d.preview}` : (d.preview ?? "暂无新输出");
  const access = d.waiting ? `${d.waiting} 项待审批` : "无待审批";
  const lines = [summary];
  const cells = [
    {
      label: "Inbox",
      command: "/status",
      value: short
        ? `排队${d.pending}  执行${Number(d.running)}`
        : `排队 ${d.pending} · 执行 ${Number(d.running)}`,
      live: d.running || d.pending,
    },
    { label: "Timer", command: "/timer", value: timer, warn: paused },
    {
      label: "Memory",
      command: "/memory",
      value: `${d.noteCount} 条笔记` + (width >= 112 ? ` · 在学 ${d.book.active} 词` : ""),
    },
    { label: "权限", command: "/permissions", value: access, warn: d.waiting },
    { label: "Outbox → 你", command: "/outbox list", value: out, live: d.unread },
  ];
  if (width < 78) {
    for (const { label, value, command, warn } of cells) {
      lines.push(paint(fit(label, 12), warn ? "amber" : "mint") + fit(command, 13) + value);
    }
  } else {
    const pad: ("" | "label" | "value" | "command")[] = ["label", "value", "command"];
    if (rows >= 31) {
      pad.unshift("");
      pad.push("");
    }
    for (const line of pad) {
      lines.push(
        cells
          .map((cell, i) => {
            const size = Math.floor(((w + 1) * (i + 1)) / 5) - Math.floor(((w + 1) * i) / 5) - 1;
            const text = line ? cell[line] : "";
            const tone =
              line === "command" || cell.live
                ? "mint"
                : cell.warn
                  ? "amber"
                  : line === "label"
                    ? "text"
                    : "muted";
            return paint(
              fit((short ? " " : "  ") + text, size),
              tone,
              line === "label",
              cell.live ? "live" : "panel",
            );
          })
          .join(" "),
      );
    }
  }
  if (rows >= 31) lines.push("");
  const footerHelp = visibleWidth(hint + help) < w ? help : paint("Tab 补全  /quit", "muted");
  lines.push(split(hint, footerHelp, w));
  if (d.sheet) {
    const { index, total, whole } = d.sheet;
    const question = whole ? "请回答全部题目" : `请回答第 ${Math.min(index + 1, total)} 题`;
    const submit = whole || index + 1 >= total ? "交卷" : "提交";
    const badge = paint(" 答题中 ", "ink", true, "mint");
    const room = w - visibleWidth(badge);
    const prompt = `  ${question}    输入答案后按回车${submit}`;
    const compact = ` ${question} 回车${submit}`;
    lines.push(badge + paint(fit(visibleWidth(prompt) <= room ? prompt : compact, room), "text", true, "live"));
  }
  return lines.map((line) => truncateToWidth("  " + line, width, "…"));
}

export function renderFooter(d: Snapshot, theme: Palette, width: number, model: string) {
  const paint = brush(theme);
  const name = truncateToWidth(
    clean(d.title).replaceAll("\n", " "),
    Math.min(28, Math.floor(width / 3)),
    "…",
  );
  const pulse = paint((width >= 62 ? "  心跳 " : "  ") + d.pulse, "mint");
  const book = paint(truncateToWidth(clean(d.plan.bookTitle), 20, "…"), "text", true);
  const unit = width < 62 ? (d.unit === "day" ? "按天" : "按分钟") : mode(d);
  const uptime = width >= 62 ? paint("  运行 " + d.uptime, "muted") : "";
  const details = book + paint(`  ${unit}  ${d.book.percent}%`, "muted") + pulse + uptime;
  const identity =
    visibleWidth(name + details) + 6 <= width ? paint(name + "  ", "muted") + details : details;
  const modelLabel = width >= 100 ? model : (model.split("/").pop() ?? model);
  const modelText = paint(clean(modelLabel), "muted");
  const hint = paint("  /heartbeat", "mint");
  const room = visibleWidth(identity + hint + modelText) + 6 <= width;
  const line = split(room ? identity + hint : identity, modelText, width - 4);
  return [truncateToWidth("  " + line, width, "…")];
}
