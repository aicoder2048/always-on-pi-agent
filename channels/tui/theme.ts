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
  panelIdentityBg: "#143e44",
  panelIdentityBorder: "#44b2ba",
  panelIdentityTitle: "#9ceaee",
  panelIdentityBody: "#d0e4e6",
  panelIdentityDim: "#84b6ba",
  panelAgentsBg: "#192248",
  panelAgentsBorder: "#5874d6",
  panelAgentsTitle: "#b0c2ff",
  panelAgentsBody: "#d0d8ee",
  panelAgentsDim: "#8a9ace",
  panelSubAgentsBg: "#2c1c46",
  panelSubAgentsBorder: "#9a6ee2",
  panelSubAgentsTitle: "#d4b8ff",
  panelSubAgentsBody: "#dfd4f2",
  panelSubAgentsDim: "#a68ec8",
  panelTimerBg: "#2c3614",
  panelTimerBorder: "#9ab838",
  panelTimerTitle: "#dcf086",
  panelTimerBody: "#e4ecc4",
  panelTimerDim: "#a4b868",
  panelInboxBg: "#162942",
  panelInboxBorder: "#4a90d9",
  panelInboxTitle: "#96ccff",
  panelInboxBody: "#d0e2f4",
  panelInboxDim: "#7ca4cc",
  panelRuntimeBg: "#3e2e12",
  panelRuntimeBorder: "#c29238",
  panelRuntimeTitle: "#f8d888",
  panelRuntimeBody: "#eae0c6",
  panelRuntimeDim: "#bea470",
  panelMemoryBg: "#3e1830",
  panelMemoryBorder: "#c45498",
  panelMemoryTitle: "#f5a6d4",
  panelMemoryBody: "#efd2e4",
  panelMemoryDim: "#ba7ea2",
  panelPermissionsBg: "#3f181a",
  panelPermissionsBorder: "#c85258",
  panelPermissionsTitle: "#f6a4a8",
  panelPermissionsBody: "#f0d2d4",
  panelPermissionsDim: "#be7e82",
  panelAppsBg: "#163a1e",
  panelAppsBorder: "#4eae5e",
  panelAppsTitle: "#a2eeac",
  panelAppsBody: "#d0e6d4",
  panelAppsDim: "#86b88e",
  panelChannelBg: "#162d38",
  panelChannelBorder: "#4a9ab8",
  panelChannelTitle: "#9ad8f0",
  panelChannelBody: "#d0e4ec",
  panelChannelDim: "#7ea8ba",
  live: "#143934",
  alert: "#3d2d14",
  danger: "#3d191c",
  chip: "#1a2b40",
  track: "#33475e",
  ink: "#0c2a26",
  modalBg: "#1a2334",
  modalHeaderBg: "#121c2c",
  modalSelectBg: "#274060",
  modalActiveTabBg: "#234768",
  modalBorder: "#5cb2d6",
  modalDivider: "#3e5c7c",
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
  panelIdentityBg: "#e4f4f5",
  panelIdentityBorder: "#2a8a92",
  panelIdentityTitle: "#10565e",
  panelIdentityBody: "#1e383c",
  panelIdentityDim: "#547e84",
  panelAgentsBg: "#e9eefa",
  panelAgentsBorder: "#445eba",
  panelAgentsTitle: "#22347e",
  panelAgentsBody: "#262e48",
  panelAgentsDim: "#5c6a98",
  panelSubAgentsBg: "#f1eafb",
  panelSubAgentsBorder: "#764bc2",
  panelSubAgentsTitle: "#4a248c",
  panelSubAgentsBody: "#2f2246",
  panelSubAgentsDim: "#705a98",
  panelTimerBg: "#f1f6e2",
  panelTimerBorder: "#6e8a1c",
  panelTimerTitle: "#44580c",
  panelTimerBody: "#2e3816",
  panelTimerDim: "#6c7c42",
  panelInboxBg: "#e6f1fa",
  panelInboxBorder: "#2e72b8",
  panelInboxTitle: "#14487e",
  panelInboxBody: "#1c3046",
  panelInboxDim: "#54789c",
  panelRuntimeBg: "#faf3e2",
  panelRuntimeBorder: "#b07c22",
  panelRuntimeTitle: "#784e0c",
  panelRuntimeBody: "#42341a",
  panelRuntimeDim: "#8a7042",
  panelMemoryBg: "#fae8f3",
  panelMemoryBorder: "#a63a7c",
  panelMemoryTitle: "#6e1c4e",
  panelMemoryBody: "#441e36",
  panelMemoryDim: "#8c5678",
  panelPermissionsBg: "#fbe9ea",
  panelPermissionsBorder: "#ad3a40",
  panelPermissionsTitle: "#761c22",
  panelPermissionsBody: "#462022",
  panelPermissionsDim: "#90585c",
  panelAppsBg: "#e6f5e9",
  panelAppsBorder: "#348e48",
  panelAppsTitle: "#165c28",
  panelAppsBody: "#223a28",
  panelAppsDim: "#588262",
  panelChannelBg: "#e5f3f8",
  panelChannelBorder: "#2e7c9a",
  panelChannelTitle: "#145068",
  panelChannelBody: "#1c343e",
  panelChannelDim: "#547c8c",
  live: "#d7f2ea",
  alert: "#f9ebd2",
  danger: "#fae2df",
  chip: "#e2edf6",
  track: "#bdd0d4",
  ink: "#ffffff",
  modalBg: "#fcfbf7",
  modalHeaderBg: "#ebf2f8",
  modalSelectBg: "#dae9f8",
  modalActiveTabBg: "#cfe4f6",
  modalBorder: "#247694",
  modalDivider: "#b0c4d2",
};

export type Tone = keyof typeof dark;

export type PanelBgTone =
  | "panelIdentityBg"
  | "panelAgentsBg"
  | "panelSubAgentsBg"
  | "panelTimerBg"
  | "panelInboxBg"
  | "panelRuntimeBg"
  | "panelMemoryBg"
  | "panelPermissionsBg"
  | "panelAppsBg"
  | "panelChannelBg";

export type ModalBgTone = "modalBg" | "modalHeaderBg" | "modalSelectBg" | "modalActiveTabBg";

export type ModalTones = {
  bg: ModalBgTone;
  headerBg: ModalBgTone;
  selectBg: ModalBgTone;
  activeTabBg: ModalBgTone;
  border: Tone;
  divider: Tone;
};

export const modalTones: ModalTones = {
  bg: "modalBg",
  headerBg: "modalHeaderBg",
  selectBg: "modalSelectBg",
  activeTabBg: "modalActiveTabBg",
  border: "modalBorder",
  divider: "modalDivider",
};

export type PanelKey =
  | "identity"
  | "agents"
  | "subAgents"
  | "timer"
  | "inbox"
  | "outbox"
  | "memory"
  | "permissions"
  | "runtime"
  | "apps"
  | "channel";

export type PanelTones = {
  bg: PanelBgTone;
  border: Tone;
  title: Tone;
  body: Tone;
  dim: Tone;
};

export const panelTones: Record<PanelKey, PanelTones> = {
  identity: {
    bg: "panelIdentityBg",
    border: "panelIdentityBorder",
    title: "panelIdentityTitle",
    body: "panelIdentityBody",
    dim: "panelIdentityDim",
  },
  agents: {
    bg: "panelAgentsBg",
    border: "panelAgentsBorder",
    title: "panelAgentsTitle",
    body: "panelAgentsBody",
    dim: "panelAgentsDim",
  },
  subAgents: {
    bg: "panelSubAgentsBg",
    border: "panelSubAgentsBorder",
    title: "panelSubAgentsTitle",
    body: "panelSubAgentsBody",
    dim: "panelSubAgentsDim",
  },
  timer: {
    bg: "panelTimerBg",
    border: "panelTimerBorder",
    title: "panelTimerTitle",
    body: "panelTimerBody",
    dim: "panelTimerDim",
  },
  inbox: {
    bg: "panelInboxBg",
    border: "panelInboxBorder",
    title: "panelInboxTitle",
    body: "panelInboxBody",
    dim: "panelInboxDim",
  },
  outbox: {
    bg: "panelRuntimeBg",
    border: "panelRuntimeBorder",
    title: "panelRuntimeTitle",
    body: "panelRuntimeBody",
    dim: "panelRuntimeDim",
  },
  memory: {
    bg: "panelMemoryBg",
    border: "panelMemoryBorder",
    title: "panelMemoryTitle",
    body: "panelMemoryBody",
    dim: "panelMemoryDim",
  },
  permissions: {
    bg: "panelPermissionsBg",
    border: "panelPermissionsBorder",
    title: "panelPermissionsTitle",
    body: "panelPermissionsBody",
    dim: "panelPermissionsDim",
  },
  runtime: {
    bg: "panelRuntimeBg",
    border: "panelRuntimeBorder",
    title: "panelRuntimeTitle",
    body: "panelRuntimeBody",
    dim: "panelRuntimeDim",
  },
  apps: {
    bg: "panelAppsBg",
    border: "panelAppsBorder",
    title: "panelAppsTitle",
    body: "panelAppsBody",
    dim: "panelAppsDim",
  },
  channel: {
    bg: "panelChannelBg",
    border: "panelChannelBorder",
    title: "panelChannelTitle",
    body: "panelChannelBody",
    dim: "panelChannelDim",
  },
};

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

export function panelBg(theme: Palette, tone: PanelBgTone | ModalBgTone): string {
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
