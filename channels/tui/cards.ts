import { brush, type Palette, type Tone as PaletteTone } from "./theme.ts";
import {
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

export type CardTone = "accent" | "brand" | "cmd" | "success" | "warning" | "error" | "muted";
export type Row = {
  label?: string;
  text: string;
  tone?: CardTone;
  detail?: string;
  divider?: boolean;
};
export type Card = {
  title: string;
  subtitle?: string;
  badge?: string;
  badgeTone?: CardTone;
  rows: Row[];
  hint?: string;
  collapsible?: boolean;
  table?: boolean | "paired";
};
export type { Palette } from "./theme.ts";

const toneMap: Record<CardTone, PaletteTone> = {
  accent: "mint",
  brand: "brand",
  cmd: "cmd",
  success: "mint",
  error: "red",
  warning: "amber",
  muted: "muted",
};

export function clean(text: string) {
  return stripTerminalSequences(text).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, " ");
}

export function fit(text: string, width: number) {
  return truncateToWidth(text, Math.max(0, width), "…", true);
}

export function renderCard(card: Card, theme: Palette, width: number, expanded = false) {
  const paint = brush(theme);
  const fg = (tone: CardTone, text: string, bold = false) => paint(text, toneMap[tone], bold);
  const border = (s: string) => paint(s, "track");
  const inner = Math.max(1, (card.table === true ? Math.min(width, 80) : width) - 8);
  const lines: string[] = [];
  function line(body: string) {
    lines.push("  " + border("│") + " " + fit(body, inner) + " " + border("│"));
  }
  const title = fg("brand", theme.bold(clean(card.title)));
  const rawBadge = clean(card.badge ?? "");
  const badge = rawBadge ? fg(card.badgeTone ?? "accent", theme.bold(rawBadge)) : "";
  const gap = inner - visibleWidth(title) - visibleWidth(badge);
  lines.push("  " + border("╭" + "─".repeat(inner + 2) + "╮"));
  if (gap >= 2) line(title + " ".repeat(gap) + badge);
  else for (const s of wrapTextWithAnsi([title, badge].filter(Boolean).join(" · "), inner)) line(s);
  if (card.subtitle) {
    for (const s of wrapTextWithAnsi(fg("muted", clean(card.subtitle)), inner)) line(s);
  }

  const contentRows = card.rows.filter((row) => !row.divider);
  const labelWidth = Math.min(
    Math.floor(inner / 3),
    Math.max(0, ...contentRows.map((row) => visibleWidth(row.label ?? ""))),
  );
  const hasDivider = card.rows.some((row) => row.divider);
  const table =
    !hasDivider &&
    card.table &&
    inner >= 12 &&
    card.rows.every((row) => row.label && visibleWidth(row.label) <= labelWidth);
  const paired = table && card.table === "paired" && width >= 114;
  const left = paired ? Math.floor((inner - 3) * 0.42) : inner;
  const right = inner - left - 3;
  const rule = (joint: string) => {
    const cell = (size: number) => "─".repeat(labelWidth + 2) + joint + "─".repeat(size - labelWidth - 1);
    if (!table) return "─".repeat(inner + 2);
    return paired ? cell(left) + joint + cell(right) : cell(inner);
  };
  lines.push("  " + border("├" + rule("┬") + "┤"));
  let hasMore = false;
  function renderRow(row: Row, size: number) {
    const parts: string[] = [];
    const label = clean(row.label ?? "");
    const tone = row.tone ?? "accent";
    const longLabel = visibleWidth(label) > labelWidth;
    if (longLabel) {
      for (const s of wrapTextWithAnsi(label, size)) parts.push(fg(tone, theme.bold(s)));
    }
    const indent = label && !longLabel ? labelWidth + (table ? 3 : 2) : 0;
    const available = Math.max(1, size - indent);
    const value = clean(row.text);
    const content = row.tone ? fg(row.tone, value) : paint(value, "text");
    const detail = row.detail && fg("muted", clean(row.detail));
    const body = detail
      ? content + (visibleWidth(content + detail) + 3 <= available ? "   " : "\n") + detail
      : content;
    const wrapped = wrapTextWithAnsi(body, available);
    if (card.collapsible && wrapped.length > 1) {
      hasMore = true;
      if (!expanded) {
        const preview = value.split(/(?<=[。！？])|\n/)[0];
        wrapped.splice(0, wrapped.length, truncateToWidth(preview, available, "…"));
      }
    }
    for (const [i, s] of wrapped.entries()) {
      const key = i === 0 ? fg(tone, theme.bold(fit(label, labelWidth))) : " ".repeat(labelWidth);
      const separator = table ? border(" │ ") : "  ";
      parts.push(indent ? key + separator + s : s);
    }
    return parts;
  }
  const count = paired ? Math.ceil(card.rows.length / 2) : card.rows.length;
  for (let i = 0; i < count; i++) {
    const row = card.rows[i];
    if (row.divider && !paired) {
      const section = clean(row.label || row.text);
      if (section) {
        const heading = fg(row.tone ?? "brand", theme.bold("◆ " + section));
        const fill = Math.max(0, inner - visibleWidth(heading) - 1);
        line(fill > 0 ? heading + " " + border("─".repeat(fill)) : heading);
      } else {
        lines.push("  " + border("├" + "─".repeat(inner + 2) + "┤"));
      }
      continue;
    }
    const a = renderRow(row, left);
    if (!paired) {
      a.forEach(line);
      continue;
    }
    const b = card.rows[count + i] ? renderRow(card.rows[count + i], right) : [];
    const empty = " ".repeat(labelWidth) + border(" │ ");
    for (let j = 0; j < Math.max(a.length, b.length); j++) {
      line(fit(a[j] ?? empty, left) + border(" │ ") + (b[j] ?? empty));
    }
  }
  if (card.hint) {
    lines.push("  " + border("├" + rule("┴") + "┤"));
    const toggle = hasMore ? (expanded ? "Ctrl+O 收起    " : "Ctrl+O 展开全文    ") : "";
    for (const s of wrapTextWithAnsi(toggle + clean(card.hint), Math.max(1, inner - 2)))
      line(fg("cmd", "› " + s));
  }
  lines.push("  " + border("╰" + rule(card.hint ? "─" : "┴") + "╯"));
  return lines.map((s) => truncateToWidth(s, width, ""));
}
