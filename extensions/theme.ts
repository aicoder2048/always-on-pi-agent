import type { Theme } from "@earendil-works/pi-coding-agent";
import { parseColor } from "@earendil-works/pi-tui";

export type Palette = Pick<Theme, "bold" | "appearance" | "style">;

const dark = {
  text: "#eef5ff",
  muted: "#9db2c9",
  mint: "#62e3c3",
  amber: "#ffc672",
  red: "#ff9089",
  panel: "#152131",
  live: "#153935",
  track: "#33465c",
  ink: "#0c2a26",
};
const light: typeof dark = {
  text: "#132b41",
  muted: "#4d6578",
  mint: "#006950",
  amber: "#93500c",
  red: "#b62b2b",
  panel: "#edf3f7",
  live: "#d4f3ea",
  track: "#c3d4df",
  ink: "#ffffff",
};
type Tone = keyof typeof dark;

export function brush(theme: Palette) {
  const colors = theme.appearance === "light" ? light : dark;
  return (text: string, fg?: Tone, bold = false, bg?: Tone) =>
    theme.style(text, {
      fg: fg && parseColor(colors[fg]),
      bg: bg && parseColor(colors[bg]),
      bold,
    });
}
