import type { Theme } from "@earendil-works/pi-coding-agent";
import { parseColor } from "@earendil-works/pi-tui";

export type Palette = Pick<Theme, "bold" | "appearance" | "style">;

const dark = {
  text: "#eef5ff",
  muted: "#91a8c0",
  dim: "#6b8299",
  brand: "#5bd3ff",
  mint: "#5ce1be",
  amber: "#ffc66d",
  red: "#ff8b85",
  cmd: "#96b8ff",
  panel: "#142130",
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
  mint: "#0d6c58",
  amber: "#965812",
  red: "#b0322b",
  cmd: "#2e5599",
  panel: "#edf3f2",
  live: "#d7f2ea",
  alert: "#f9ebd2",
  danger: "#fae2df",
  chip: "#e2edf6",
  track: "#bdd0d4",
  ink: "#ffffff",
};

export type Tone = keyof typeof dark;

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
