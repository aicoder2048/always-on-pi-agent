import type { Theme } from "@earendil-works/pi-coding-agent";
import { parseColor, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export type Palette = Pick<Theme, "bold" | "appearance" | "style">;

const dark = {
  text: "#eef5ff",
  muted: "#91a8c0",
  dim: "#6b8299",
  brand: "#5bd3ff",
  indigo: "#82b1ff",
  mint: "#5ce1be",
  amber: "#ffc66d",
  red: "#ff8b85",
  cmd: "#96b8ff",
  panel: "#142130",
  panelIdentityBg: "#122226",
  panelAgentsBg: "#171d2c",
  panelRuntimeBg: "#221c15",
  panelAppsBg: "#12231c",
  live: "#143934",
  alert: "#3d2d14",
  danger: "#3d191c",
  chip: "#1a2b40",
  track: "#33475e",
  ink: "#0c2a26",
};

const light: typeof dark = {
  text: "#143038",
  muted: "#52686e",
  dim: "#74898f",
  brand: "#0c6282",
  indigo: "#3659a8",
  mint: "#0d6c58",
  amber: "#965812",
  red: "#b0322b",
  cmd: "#2e5599",
  panel: "#edf3f2",
  panelIdentityBg: "#e8f4f3",
  panelAgentsBg: "#ebeff9",
  panelRuntimeBg: "#f9f3e6",
  panelAppsBg: "#e9f5ed",
  live: "#d7f2ea",
  alert: "#f9ebd2",
  danger: "#fae2df",
  chip: "#e2edf6",
  track: "#bdd0d4",
  ink: "#ffffff",
};

export type Tone = keyof typeof dark;

export type PanelBgTone =
  | "panelIdentityBg"
  | "panelAgentsBg"
  | "panelRuntimeBg"
  | "panelAppsBg";

export function brush(theme: Palette) {
  const colors = theme.appearance === "light" ? light : dark;
  return (text: string, fg?: Tone, bold = false, bg?: Tone) =>
    theme.style(text, {
      fg: fg && parseColor(colors[fg]),
      bg: bg && parseColor(colors[bg]),
      bold,
    });
}

export function pill(theme: Palette, text: string, fg: Tone, bg: Tone) {
  return brush(theme)(" " + text + " ", fg, true, bg);
}

export function panelBg(theme: Palette, tone: PanelBgTone): string {
  const colors = theme.appearance === "light" ? light : dark;
  const probe = theme.style("\x00", { bg: parseColor(colors[tone]) });
  const idx = probe.indexOf("\x00");
  return idx > 0 ? probe.slice(0, idx) : "";
}

function resetsBackground(params: string): boolean {
  if (params === "") return true;
  const parts = params.split(";");
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p === "" || p === "0" || p === "49") return true;
    if (p === "38" || p === "48" || p === "58") {
      const mode = parts[i + 1];
      if (mode === "5") i += 2;
      else if (mode === "2") i += 4;
    }
  }
  return false;
}

export function paintPanelLine(bg: string, text: string, width: number): string {
  const target = Math.max(0, width);
  if (target === 0) return "";
  const clipped = truncateToWidth(text, target, "…");
  const pad = Math.max(0, target - visibleWidth(clipped));
  if (!bg) return clipped + " ".repeat(pad);
  const restored = clipped.replace(/\x1b\[([0-9;]*)m/g, (seq, params: string) =>
    resetsBackground(params) ? seq + bg : seq,
  );
  return bg + restored + bg + " ".repeat(pad) + "\x1b[0m";
}
