import { brush, type Palette } from "./theme.ts";
import {
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

type Tone = "accent" | "success" | "warning" | "error" | "muted";
export type Row = { label?: string; text: string; tone?: Tone; detail?: string };
export type Card = {
  title: string;
  badge?: string;
  rows: Row[];
  hint?: string;
  collapsible?: boolean;
  table?: boolean | "paired";
};
export type { Palette } from "./theme.ts";

export function clean(text: string) {
  return stripTerminalSequences(text).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, " ");
}

export function fit(text: string, width: number) {
  return truncateToWidth(text, Math.max(0, width), "…", true);
}

export function renderCard(card: Card, theme: Palette, width: number, expanded = false) {
  const paint = brush(theme);
  const tones = { accent: "mint", success: "mint", error: "red", warning: "amber", muted: "muted" } as const;
  const fg = (tone: Tone, text: string) => paint(text, tones[tone]);
  const border = (s: string) => paint(s, "track");
  const inner = Math.max(1, (card.table === true ? Math.min(width, 80) : width) - 8);
  const lines: string[] = [];
  function line(body: string) {
    lines.push("  " + border("│") + " " + fit(body, inner) + " " + border("│"));
  }
  const title = fg("accent", theme.bold(clean(card.title)));
  const badge = theme.bold(clean(card.badge ?? ""));
  const gap = inner - visibleWidth(title) - visibleWidth(badge);
  lines.push("  " + border("╭" + "─".repeat(inner + 2) + "╮"));
  if (gap >= 2) line(title + " ".repeat(gap) + badge);
  else for (const s of wrapTextWithAnsi([title, badge].filter(Boolean).join(" · "), inner)) line(s);

  const labelWidth = Math.min(
    Math.floor(inner / 3),
    Math.max(0, ...card.rows.map((row) => visibleWidth(row.label ?? ""))),
  );
  const table =
    card.table && inner >= 12 && card.rows.every((row) => row.label && visibleWidth(row.label) <= labelWidth);
  const paired = table && card.table === "paired" && width >= 114;
  const left = paired ? Math.floor((inner - 3) * 0.42) : inner;
  const right = inner - left - 3;
  const rule = (joint: string) => {
    const cell = (width: number) => "─".repeat(labelWidth + 2) + joint + "─".repeat(width - labelWidth - 1);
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
    const content = row.tone ? fg(row.tone, value) : value;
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
    const a = renderRow(card.rows[i], left);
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
    if (table) lines.push("  " + border("├" + rule("┴") + "┤"));
    const toggle = hasMore ? (expanded ? "Ctrl+O 收起    " : "Ctrl+O 展开全文    ") : "";
    for (const s of wrapTextWithAnsi(toggle + clean(card.hint), Math.max(1, inner - 2)))
      line(fg("accent", "› " + s));
  }
  lines.push("  " + border("╰" + rule(card.hint ? "─" : "┴") + "╯"));
  return lines.map((s) => truncateToWidth(s, width, ""));
}
