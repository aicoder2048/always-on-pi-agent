import type { DatabaseSync } from "node:sqlite";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { clean, fit } from "./cards.ts";
import {
  brush,
  paintPanelLine,
  panelBg,
  panelTones,
  pill,
  type Palette,
  type PanelKey,
  type Tone,
} from "./theme.ts";
import type { AppSummary } from "../../runtime/capabilities.ts";
import { heartbeat, heartbeatTimeoutMs, state } from "../../runtime/heartbeat.ts";
import { goalSummary } from "../../core/goals.ts";

export type ConsoleApp = {
  id: string;
  summary: AppSummary;
  actions: readonly string[];
  web?: string;
};

export type ConsoleAgent = {
  id: string;
  kind: "main" | "sub";
  app?: string;
  role: string;
  title: string;
  model: string;
  tools: string;
  hasLastPrompt?: boolean;
  lastCallId?: number;
};

export type FourPillarsSummary = {
  model: string;
  prompt: string;
  context: string;
  tools: string;
  roles?: string;
};

export type ConsoleContext = {
  identity: string;
  agentId: string;
  identityVersion?: string;
  relationship?: string;
  mission?: string;
  nickname?: string;
  session: string;
  input: string;
  model: string;
  pillars?: FourPillarsSummary;
  agents?: ConsoleAgent[];
  apps: ConsoleApp[];
  telegram?: string;
  commands: ReadonlySet<string>;
};

export function consoleSnapshot(db: DatabaseSync, context: ConsoleContext, now = Date.now()) {
  const active = JSON.stringify(context.apps.map((app) => app.id));
  const scope = "app IN ('', 'core') OR app IN (SELECT value FROM json_each(?))";
  const inbox = db
    .prepare(
      `
    SELECT count(*) FILTER (WHERE status='pending') AS pending,
           count(*) FILTER (WHERE status='running') AS running,
           count(*) FILTER (WHERE status='waiting') AS waiting,
           count(*) FILTER (WHERE status='unknown') AS unknown
    FROM inbox WHERE ${scope}
  `,
    )
    .get(active)!;
  const recent = db
    .prepare(
      `SELECT id, app, kind, status FROM inbox
      WHERE id IN (SELECT max(id) FROM inbox WHERE ${scope} GROUP BY app)
      ORDER BY id DESC`,
    )
    .all(active) as { id: number; app: string; kind: string; status: string }[];
  const timers = db
    .prepare(
      `
    SELECT count(*) FILTER (WHERE paused=0) AS active, count(*) FILTER (WHERE paused!=0) AS paused
    FROM timers WHERE ${scope}
  `,
    )
    .get(active)!;
  const unread = db
    .prepare(`SELECT count(*) AS n FROM outbox WHERE status='unread' AND (${scope})`)
    .get(active)!;
  const memory = db.prepare(`SELECT count(*) AS n FROM notes WHERE ${scope}`).get(active)!;
  let activeGrants = 0;
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='goal_grants'").get()) {
    const grantRow = db
      .prepare(
        `
      SELECT count(*) AS n FROM goal_grants a JOIN goals g ON a.goal=g.id
      WHERE a.revoked IS NULL AND a.expires>? AND g.state='active'
    `,
      )
      .get(now);
    activeGrants = Number(grantRow?.n ?? 0);
  }
  const totals = { active: Number(timers.active), paused: Number(timers.paused) };
  for (const { summary } of context.apps) {
    if (typeof summary === "string" || !summary.timers) continue;
    totals.active += summary.timers.active;
    totals.paused += summary.timers.paused;
  }
  const beat = heartbeat(db);
  const elapsed = beat ? Math.max(0, Math.floor((now - beat.started) / 1000)) : 0;
  const pillars: FourPillarsSummary = context.pillars ?? {
    model: context.model,
    prompt: context.identityVersion ? "身份 v" + context.identityVersion.slice(0, 8) : "系统提示词",
    context: context.session,
    tools: "无工具",
  };
  const agents: ConsoleAgent[] = context.agents ?? [
    {
      id: "main",
      kind: "main",
      role: "Main Agent",
      title: `主智能体 · ${context.identity}`,
      model: pillars.model,
      tools: pillars.tools,
    },
  ];
  return {
    ...context,
    relationship: context.relationship ?? "持续个体",
    pillars,
    agents,
    activeGrants,
    recent,
    inbox: {
      pending: Number(inbox.pending),
      running: Number(inbox.running),
      waiting: Number(inbox.waiting),
      unknown: Number(inbox.unknown),
    },
    timers: totals,
    overdue: !!(beat && now - beat.beat > heartbeatTimeoutMs),
    unread: Number(unread.n),
    memory: Number(memory.n),
    goals: goalSummary(db),
    uptime: elapsed < 60 ? `${elapsed} 秒` : `${Math.floor(elapsed / 60)} 分 ${elapsed % 60} 秒`,
    pulse: beat ? `${beat.beats % 2 ? "♥" : "♡"} ${beat.beats}` : "♡ 0",
    status: beat ? state(beat, now) : "等待心跳",
  };
}

export type ConsoleSnapshot = ReturnType<typeof consoleSnapshot>;

function singleLine(text: string) {
  return clean(text).replaceAll("\n", " ");
}

function shortModel(model: string) {
  const cleanModel = singleLine(model);
  const slash = cleanModel.indexOf("/");
  return slash >= 0 ? cleanModel.slice(slash + 1) : cleanModel;
}

function inset(lines: string[], width: number) {
  return lines.map((s) => truncateToWidth("  " + s, width, "…"));
}

function joinColumns(left: string, right: string, width: number, minGap = 2) {
  if (!right) return truncateToWidth(left, width, "…");
  const room = width - visibleWidth(right) - minGap;
  if (room > 0) return fit(left, room) + " ".repeat(minGap) + right;
  if (minGap > 1 && width - visibleWidth(right) - 1 > 0) {
    return fit(left, width - visibleWidth(right) - 1) + " " + right;
  }
  return truncateToWidth(left, width, "…");
}

function statusPill(d: ConsoleSnapshot, theme: Palette) {
  const text = singleLine(d.status);
  if (d.overdue) return pill(theme, text, "red", "danger");
  if (d.inbox.waiting > 0 || d.inbox.unknown > 0) return pill(theme, text, "amber", "alert");
  return pill(theme, text, "mint", "live");
}

export function renderConsoleHeader(d: ConsoleSnapshot, theme: Palette, width: number) {
  const paint = brush(theme);
  const inner = Math.max(1, width - 4);
  const beatTone: Tone = d.overdue ? "red" : "mint";
  const mark = paint("◆ " + singleLine(d.identity), "brand", true);
  const being = inner >= 72 ? paint(" · 本体", "dim") : "";
  const idShort = paint(" · " + d.agentId.slice(0, 8), "dim");
  const relation =
    d.relationship && inner >= 92 ? paint("  " + singleLine(d.relationship), "text") : "";
  const version =
    d.identityVersion && inner >= 108 ? paint(" · v" + d.identityVersion.slice(0, 8), "dim") : "";
  const id = mark + being + idShort + "  " + statusPill(d, theme) + relation + version;
  const beat =
    paint("心跳 ", "dim") +
    paint(d.pulse, beatTone, d.overdue) +
    paint(` · 运行 ${d.uptime}`, d.overdue ? "red" : "muted");
  const links =
    inner >= 92
      ? "/aoa:identity  /aoa:goals  /aoa:heartbeat"
      : inner >= 60
        ? "/aoa:identity  /aoa:goals"
        : "/aoa:goals";
  let goalText =
    d.activeGrants > 0 && inner >= 76
      ? paint(d.goals, "muted") + paint(` · 授权 ${d.activeGrants}`, "mint")
      : paint(d.goals, "muted");
  if (d.mission && inner >= 112) {
    const missionSnippet = singleLine(d.mission);
    const extra = paint(" · 使命: " + missionSnippet, "dim");
    if (visibleWidth(goalText + extra) + visibleWidth(links) + 4 <= inner) {
      goalText += extra;
    }
  }
  const topLines =
    visibleWidth(id + beat) + 2 <= inner ? [joinColumns(id, beat, inner)] : [id, beat];
  return inset([...topLines, joinColumns(goalText, paint(links, "cmd"), inner)], width);
}

const states: Record<string, string> = {
  pending: "排队中",
  running: "执行中",
  waiting: "待审批",
  unknown: "待核对",
  done: "已完成",
  failed: "失败",
  denied: "已拒绝",
  cancelled: "已取消",
};

function jobNeedsAttention(status: string) {
  return (
    status === "unknown" ||
    status === "waiting" ||
    status === "failed" ||
    status === "running" ||
    status === "pending"
  );
}

function compactGoals(goals: string) {
  const match = /长期目标\s+(\d+)\s*·\s*自主试验\s+(\d+)\s*·\s*暂停\s+(\d+)\s*·\s*待采纳\s+(\d+)/.exec(goals);
  if (!match) return goals;
  const [, active, trial, paused, proposed] = match;
  const parts = [`长期目标 ${active}`, `试验 ${trial}`];
  if (Number(paused) > 0) parts.push(`暂停 ${paused}`);
  if (Number(proposed) > 0) parts.push(`待采纳 ${proposed}`);
  return parts.join(" · ");
}

type CmdHint = {
  text: string;
  tone: Tone;
  bold?: boolean;
  priority: number;
};

export function renderConsoleDashboard(d: ConsoleSnapshot, theme: Palette, width: number, rows: number) {
  const paint = brush(theme);
  const compact = rows < 24;
  const bento35N = width >= 116 && rows >= 30;
  const subAgents = d.agents.filter((a) => a.kind === "sub");
  const beatTone: Tone = d.overdue ? "red" : "mint";
  const recentJob = d.recent[0];

  function panelBox(panel: PanelKey, contentLines: string[], panelW: number, framed = false) {
    const tones = panelTones[panel];
    const bg = panelBg(theme, tones.bg);
    if (!framed || panelW < 6) {
      const innerW = Math.max(1, panelW - 2);
      return contentLines.map((line) => {
        const clipped = truncateToWidth(line, innerW, "…");
        const pad = Math.max(0, innerW - visibleWidth(clipped));
        return paintPanelLine(bg, " " + clipped + " ".repeat(pad) + " ", panelW);
      });
    }
    const bar = paint("│", tones.border);
    const innerW = Math.max(1, panelW - 4);
    const top = paintPanelLine(bg, paint("┌" + "─".repeat(panelW - 2) + "┐", tones.border), panelW);
    const bottom = paintPanelLine(bg, paint("└" + "─".repeat(panelW - 2) + "┘", tones.border), panelW);
    const body = contentLines.map((line) => {
      const clipped = truncateToWidth(line, innerW, "…");
      const pad = Math.max(0, innerW - visibleWidth(clipped));
      return paintPanelLine(bg, bar + " " + clipped + " ".repeat(pad) + " " + bar, panelW);
    });
    return [top, ...body, bottom];
  }

  function packCommands(items: CmdHint[], size: number) {
    if (!items.length || size <= 0) return "";
    const renderItem = (item: CmdHint) => paint(item.text, item.tone, Boolean(item.bold));
    const wideAll = items.map(renderItem).join("  ");
    if (visibleWidth(wideAll) <= size) return wideAll;
    const tightAll = items.map(renderItem).join(" ");
    if (visibleWidth(tightAll) <= size) return tightAll;

    const indexed = items.map((item, idx) => ({ item, idx }));
    indexed.sort((a, b) => b.item.priority - a.item.priority || a.idx - b.idx);
    const picked: number[] = [];
    let used = 0;
    for (const entry of indexed) {
      const w = visibleWidth(entry.item.text);
      const nextUsed = picked.length === 0 ? w : used + 1 + w;
      if (nextUsed <= size) {
        picked.push(entry.idx);
        used = nextUsed;
      }
    }
    if (!picked.length) return truncateToWidth(renderItem(indexed[0].item), size, "…");
    picked.sort((a, b) => a - b);
    const chosen = picked.map((idx) => renderItem(items[idx]));
    const wideChosen = chosen.join("  ");
    return visibleWidth(wideChosen) <= size ? wideChosen : chosen.join(" ");
  }

  function timerSegment(compactText = false) {
    if (d.timers.active > 0) {
      const value = compactText
        ? `${d.timers.active} 运行`
        : `${d.timers.active} 运行` + (d.timers.paused ? ` · ${d.timers.paused} 暂停` : "");
      return paint("Timer", "panelRuntimeBody", true) + " " + paint(value, "mint");
    }
    const idleText =
      !compactText && d.timers.paused > 0 ? `0 运行 · ${d.timers.paused} 暂停` : "空闲";
    return paint("Timer", "panelRuntimeDim") + " " + paint(idleText, "panelRuntimeDim");
  }

  function inboxSegment(compactText = false) {
    const { pending, running, unknown } = d.inbox;
    if (unknown > 0) {
      const parts = [
        `${unknown} 待核对`,
        !compactText && running ? `${running} 执行` : "",
        !compactText && pending ? `${pending} 排队` : "",
      ].filter(Boolean);
      return paint("Inbox", "amber", true) + " " + paint(parts.join(" · "), "amber", true);
    }
    if (running > 0 || pending > 0) {
      const parts = [running ? `${running} 执行` : "", pending ? `${pending} 排队` : ""].filter(
        Boolean,
      );
      return (
        paint("Inbox", "panelRuntimeBody", true) +
        " " +
        paint(parts.join(" · "), running ? "mint" : "panelRuntimeBody")
      );
    }
    return paint("Inbox", "panelRuntimeDim") + " " + paint("空闲", "panelRuntimeDim");
  }

  function outboxSegment(withBullet = true) {
    if (d.unread > 0) {
      const mark = withBullet ? "● " : "";
      return paint("Outbox", "amber", true) + " " + paint(`${mark}${d.unread} 项未读`, "amber", true);
    }
    return paint("Outbox", "panelRuntimeDim") + " " + paint("0 项未读", "panelRuntimeDim");
  }

  function memorySegment(mode: "full" | "short" | "bare" = "full") {
    const value =
      mode === "full" ? `${d.memory} 条笔记` : mode === "short" ? `${d.memory} 条` : String(d.memory);
    if (d.memory > 0) {
      return paint("Memory", "panelRuntimeBody", true) + " " + paint(value, "panelRuntimeBody");
    }
    return paint("Memory", "panelRuntimeDim") + " " + paint(value, "panelRuntimeDim");
  }

  function permissionsSegment(withBullet = true) {
    if (d.inbox.waiting > 0) {
      const mark = withBullet ? "● " : "";
      return (
        paint("Permissions", "amber", true) +
        " " +
        paint(`${mark}${d.inbox.waiting} 项待审批`, "amber", true)
      );
    }
    return paint("Permissions", "panelRuntimeDim") + " " + paint("0 待审批", "panelRuntimeDim");
  }

  function recentSegment(mode: "full" | "compact" | "short" = "full") {
    if (!recentJob) return paint("最近 暂无记录", "panelRuntimeDim");
    const statusLabel = states[recentJob.status] ?? recentJob.status;
    const body =
      mode === "full"
        ? `#${recentJob.id} ${singleLine(recentJob.kind)} ${statusLabel}`
        : mode === "compact"
          ? `#${recentJob.id} ${singleLine(recentJob.kind)} ${statusLabel}`
          : `#${recentJob.id} ${statusLabel}`;
    const tone: Tone =
      recentJob.status === "failed"
        ? "red"
        : recentJob.status === "unknown" || recentJob.status === "waiting"
          ? "amber"
          : recentJob.status === "running"
            ? "mint"
            : "panelRuntimeDim";
    const bold = tone === "red" || tone === "amber";
    return (mode === "full" ? paint("最近 ", "panelRuntimeDim") : "") + paint(body, tone, bold);
  }

  function telegramBadge(maxW: number) {
    if (!d.telegram) return paint("仅本机 TUI", "panelAppsDim");
    const raw = singleLine(d.telegram.split(" · ")[0]);
    const isOff = raw === "Telegram 已关闭" || raw === "Telegram 未配置";
    const isWarn = /失败|错误|断开|重试/.test(raw);
    const shortLabel = raw.includes("已开启") ? "Telegram 已开启" : raw;
    const text = visibleWidth(raw) <= maxW ? raw : shortLabel;
    const tone: Tone = isWarn ? "amber" : isOff ? "panelAppsDim" : "panelAppsTitle";
    return paint(text, tone, !isOff);
  }

  function renderLoopStrip(size: number) {
    const candidates = [
      [timerSegment(false), inboxSegment(false), outboxSegment(true)].join(
        paint("  ─▶  ", "panelRuntimeBorder"),
      ),
      [timerSegment(false), inboxSegment(false), outboxSegment(true)].join(
        paint(" ─▶ ", "panelRuntimeBorder"),
      ),
      [timerSegment(true), inboxSegment(true), outboxSegment(false)].join(
        paint(" → ", "panelRuntimeBorder"),
      ),
      [
        paint("Timer", d.timers.active > 0 ? "panelRuntimeBody" : "panelRuntimeDim") +
          " " +
          paint(String(d.timers.active), d.timers.active > 0 ? "mint" : "panelRuntimeDim"),
        inboxSegment(true),
        outboxSegment(false),
      ].join(paint(" → ", "panelRuntimeBorder")),
    ];
    for (const candidate of candidates) {
      if (visibleWidth(candidate) <= size) return candidate;
    }
    return truncateToWidth(candidates[candidates.length - 1], size, "…");
  }

  function renderGuardrailStrip(size: number) {
    const dot = paint(" · ", "panelRuntimeDim");
    const candidates = [
      [memorySegment("full"), permissionsSegment(true), recentSegment("full")].join(dot),
      [memorySegment("short"), permissionsSegment(true), recentSegment("compact")].join(dot),
      [memorySegment("short"), permissionsSegment(false), recentSegment("short")].join(dot),
      [memorySegment("bare"), permissionsSegment(false), recentSegment("short")].join(dot),
    ];
    for (const candidate of candidates) {
      if (visibleWidth(candidate) <= size) return candidate;
    }
    return truncateToWidth(candidates[candidates.length - 1], size, "…");
  }

  function renderPillarsLine(size: number) {
    const modelVal = shortModel(d.pillars.model);
    const promptFull = singleLine(d.pillars.prompt);
    const promptShort = promptFull.replace(/^身份\s+/, "");
    const toolsVal = singleLine(d.pillars.tools);
    const toolsTone: Tone = toolsVal === "无工具" ? "panelAgentsDim" : "panelAgentsBody";
    const mk = (k: string, v: string, t: Tone) => paint(k, "panelAgentsDim") + " " + paint(v, t);
    const dot = paint(" · ", "panelAgentsDim");
    const wideDot = paint("  ·  ", "panelAgentsDim");

    const fullWide = [
      mk("Model", modelVal, "mint"),
      mk("Prompt", promptFull, "panelAgentsBody"),
      mk("Tools", toolsVal, toolsTone),
    ].join(wideDot);
    if (visibleWidth(fullWide) <= size) return fullWide;
    const fullStd = [
      mk("Model", modelVal, "mint"),
      mk("Prompt", promptFull, "panelAgentsBody"),
      mk("Tools", toolsVal, toolsTone),
    ].join(dot);
    if (visibleWidth(fullStd) <= size) return fullStd;
    const compactStd = [
      mk("Model", modelVal, "mint"),
      mk("Prompt", promptShort, "panelAgentsBody"),
      mk("Tools", toolsVal, toolsTone),
    ].join(dot);
    if (visibleWidth(compactStd) <= size) return compactStd;

    const items = [
      { k: "Model", v: modelVal, tone: "mint" as Tone },
      { k: "Prompt", v: promptShort, tone: "panelAgentsBody" as Tone },
      { k: "Tools", v: toolsVal, tone: toolsTone },
    ];
    const sep = paint(" · ", "panelAgentsDim");
    const avail = Math.max(18, size - visibleWidth(sep) * (items.length - 1));
    const naturals = items.map((item) => visibleWidth(item.k) + 1 + visibleWidth(item.v));
    const caps = new Array(items.length).fill(0);
    let remaining = avail;
    const pending = new Set(items.map((_, i) => i));
    while (pending.size > 0) {
      const share = Math.max(6, Math.floor(remaining / pending.size));
      let froze = false;
      for (const i of [...pending]) {
        if (naturals[i] <= share) {
          caps[i] = naturals[i];
          remaining -= naturals[i];
          pending.delete(i);
          froze = true;
        }
      }
      if (!froze) {
        const arr = [...pending];
        const base = Math.floor(remaining / arr.length);
        let extra = remaining - base * arr.length;
        for (const i of arr) {
          caps[i] = base + (extra > 0 ? 1 : 0);
          if (extra > 0) extra--;
        }
        break;
      }
    }
    return items
      .map((item, i) => {
        const raw = mk(item.k, item.v, item.tone);
        return naturals[i] <= caps[i] ? raw : truncateToWidth(raw, caps[i], "…");
      })
      .join(sep);
  }

  function runtimeCommandHints(): CmdHint[] {
    const hints: CmdHint[] = [];
    if (d.commands.has("outbox")) {
      hints.push({
        text: "/aoa:outbox list",
        tone: d.unread > 0 ? "amber" : "panelRuntimeDim",
        bold: d.unread > 0,
        priority: d.unread > 0 ? 9 : 5,
      });
    }
    if (d.commands.has("inbox")) {
      const jobAlert = !!(recentJob && jobNeedsAttention(recentJob.status));
      hints.push({
        text: jobAlert && recentJob ? `/aoa:inbox ${recentJob.id}` : "/aoa:inbox",
        tone: !jobAlert
          ? "panelRuntimeDim"
          : recentJob!.status === "failed"
            ? "red"
            : recentJob!.status === "running"
              ? "mint"
              : "amber",
        bold: Boolean(jobAlert && recentJob && recentJob.status !== "running"),
        priority: jobAlert ? 8 : 4,
      });
    }
    if (d.commands.has("timer")) {
      hints.push({ text: "/aoa:timer", tone: "panelRuntimeDim", priority: 3 });
    }
    if (d.commands.has("memory")) {
      hints.push({ text: "/aoa:memory", tone: "panelRuntimeDim", priority: 2 });
    }
    const approvalName = d.commands.has("approvals")
      ? "/aoa:approvals"
      : d.commands.has("permissions")
        ? "/aoa:permissions"
        : "";
    if (approvalName) {
      hints.push({
        text: approvalName,
        tone: d.inbox.waiting > 0 ? "amber" : "panelRuntimeDim",
        bold: d.inbox.waiting > 0,
        priority: d.inbox.waiting > 0 ? 10 : 4,
      });
    }
    return hints;
  }

  function appRowsData() {
    return d.apps.map((app) => {
      const summary = typeof app.summary === "string" ? { text: app.summary } : app.summary;
      const commands = (summary.shortcuts ?? app.actions.slice(0, 2)).filter((cmd) =>
        app.actions.includes(cmd.split(" ")[0]),
      );
      const job = d.recent.find((item) => item.app === app.id);
      const badgeText = job ? `#${job.id} ${states[job.status] ?? job.status}` : "";
      const badgeTone: Tone = !job
        ? "panelAppsDim"
        : job.status === "failed"
          ? "red"
          : job.status === "unknown" || job.status === "waiting"
            ? "amber"
            : job.status === "running"
              ? "mint"
              : "panelAppsDim";
      const badgeBold = badgeTone === "red" || badgeTone === "amber";
      const launcher = singleLine(app.web ?? commands[0] ?? app.actions[0] ?? "");
      return {
        id: singleLine(app.id),
        summaryText: singleLine(summary.text),
        badgeText,
        badgeTone,
        badgeBold,
        launcher,
        isWeb: Boolean(app.web),
      };
    });
  }

  function renderAlignedAppRows(
    rowsData: ReturnType<typeof appRowsData>,
    size: number,
    includeLauncher = false,
  ) {
    const idColW = Math.min(12, Math.max(4, ...rowsData.map((r) => visibleWidth(r.id))));
    const rawBadgeW = Math.max(0, ...rowsData.map((r) => visibleWidth(r.badgeText)));
    const launcherColW = includeLauncher
      ? Math.max(0, ...rowsData.map((r) => visibleWidth(r.launcher)))
      : 0;
    const col1W = 2 + idColW;
    const gapLaunch = launcherColW > 0 ? 2 : 0;
    const gapBadge = rawBadgeW > 0 ? 2 : 0;
    const summaryWithBadge = size - col1W - 2 - gapBadge - rawBadgeW - gapLaunch - launcherColW;
    const showBadge = rawBadgeW > 0 && summaryWithBadge >= 8;
    const badgeColW = showBadge ? rawBadgeW : 0;
    const summaryW = size - col1W - 2 - (showBadge ? 2 + badgeColW : 0) - gapLaunch - launcherColW;

    return rowsData.map((r) => {
      const col1 = paint("● ", "panelAppsBorder") + paint(fit(r.id, idColW), "panelAppsBody", true);
      const badge = showBadge
        ? r.badgeText
          ? paint(fit(r.badgeText, badgeColW), r.badgeTone, r.badgeBold)
          : " ".repeat(badgeColW)
        : "";
      const launch =
        launcherColW > 0
          ? r.launcher
            ? paint(fit(r.launcher, launcherColW), "panelAppsDim")
            : " ".repeat(launcherColW)
          : "";
      if (summaryW >= 8) {
        const col2 = paint(fit(r.summaryText, summaryW), "panelAppsBody");
        const parts = [col1, col2];
        if (showBadge) parts.push(badge);
        if (launcherColW > 0) parts.push(launch);
        return parts.join("  ");
      }
      const rightPart = [showBadge ? badge : "", launcherColW > 0 ? launch : ""].filter(Boolean).join("  ");
      return joinColumns(
        col1 + (r.summaryText ? "  " + paint(r.summaryText, "panelAppsBody") : ""),
        rightPart,
        size,
      );
    });
  }

  function identityCommandHints(): CmdHint[] {
    const hints: CmdHint[] = [];
    if (d.commands.has("identity")) hints.push({ text: "/aoa:identity", tone: "panelIdentityDim", priority: 5 });
    if (d.commands.has("goals")) hints.push({ text: "/aoa:goals", tone: "panelIdentityDim", priority: 6 });
    if (d.commands.has("heartbeat")) hints.push({ text: "/aoa:heartbeat", tone: "panelIdentityDim", priority: 4 });
    return hints;
  }

  function agentCommandHints(): CmdHint[] {
    const hints: CmdHint[] = [];
    if (d.commands.has("agent")) {
      hints.push({ text: "/aoa:agent", tone: "panelAgentsDim", priority: 6 });
      hints.push({ text: "/aoa:agent last", tone: "panelAgentsDim", priority: 5 });
    }
    hints.push({ text: "F2", tone: "panelAgentsDim", priority: 4 });
    return hints;
  }

  function appCommandHints(rowsData: ReturnType<typeof appRowsData>): CmdHint[] {
    const hints: CmdHint[] = [];
    if (d.commands.has("app")) {
      hints.push({ text: "/aoa:app", tone: "panelAppsDim", priority: 5 });
    }
    for (const r of rowsData) {
      if (r.launcher) {
        hints.push({ text: r.launcher, tone: "panelAppsDim", priority: 6 });
      }
    }
    return hints;
  }

  function splitEqual(total: number, count: number): number[] {
    const avail = Math.max(count, total - (count - 1));
    const base = Math.floor(avail / count);
    const rem = avail - base * count;
    return Array.from({ length: count }, (_, i) => base + (i < rem ? 1 : 0));
  }

  function splitWeighted(total: number, weights: readonly number[]): number[] {
    const avail = Math.max(weights.length, total - (weights.length - 1));
    const widths: number[] = [];
    let used = 0;
    for (let i = 0; i < weights.length - 1; i++) {
      const w = Math.max(1, Math.round(avail * weights[i]));
      widths.push(w);
      used += w;
    }
    widths.push(Math.max(1, avail - used));
    return widths;
  }

  function joinBentoRow(boxes: string[][]): string[] {
    const height = boxes[0]?.length ?? 0;
    const rowsOut: string[] = [];
    for (let i = 0; i < height; i++) {
      rowsOut.push(boxes.map((box) => box[i]).join(" "));
    }
    return rowsOut;
  }

  function goalCountLabel() {
    const match = /长期目标\s+(\d+)/.exec(d.goals);
    return match ? `目标 ${match[1]}` : compactGoals(d.goals);
  }

  function renderMainAgentPillarsLine(size: number) {
    const modelVal = shortModel(d.pillars.model);
    const ctxFull = singleLine(d.pillars.context);
    const ctxNumMatch = /^(\d+)\s*·\s*(.+)$/.exec(ctxFull);
    const ctxShort = ctxNumMatch ? `#${ctxNumMatch[1]}` : ctxFull;
    const ctxTiny = ctxNumMatch ? ctxNumMatch[1] : ctxFull;
    const toolsVal = singleLine(d.pillars.tools);
    const toolsTone: Tone = toolsVal === "无工具" ? "panelAgentsDim" : "panelAgentsBody";
    const mk = (k: string, v: string, t: Tone) => paint(k, "panelAgentsDim") + " " + paint(v, t);
    const dot = paint(" · ", "panelAgentsDim");
    const tightDot = paint("·", "panelAgentsDim");

    const fullSpaced = [
      mk("Model", modelVal, "mint"),
      mk("Ctx", ctxFull, "panelAgentsBody"),
      mk("Tools", toolsVal, toolsTone),
    ].join(dot);
    if (visibleWidth(fullSpaced) <= size) return fullSpaced;

    const shortCtxSpaced = [
      mk("Model", modelVal, "mint"),
      mk("Ctx", ctxShort, "panelAgentsBody"),
      mk("Tools", toolsVal, toolsTone),
    ].join(dot);
    if (visibleWidth(shortCtxSpaced) <= size) return shortCtxSpaced;

    const tinyCtxTight = [
      mk("Model", modelVal, "mint"),
      mk("Ctx", ctxTiny, "panelAgentsBody"),
      mk("Tools", toolsVal, toolsTone),
    ].join(tightDot);
    if (visibleWidth(tinyCtxTight) <= size) return tinyCtxTight;

    const items = [
      { k: "Model", v: modelVal, tone: "mint" as Tone },
      { k: "Ctx", v: ctxTiny, tone: "panelAgentsBody" as Tone },
      { k: "Tools", v: toolsVal, tone: toolsTone },
    ];
    const sep = tightDot;
    const avail = Math.max(15, size - visibleWidth(sep) * (items.length - 1));
    const naturals = items.map((item) => visibleWidth(item.k) + 1 + visibleWidth(item.v));
    const caps = new Array(items.length).fill(0);
    let remaining = avail;
    const pending = new Set(items.map((_, i) => i));
    while (pending.size > 0) {
      const share = Math.max(5, Math.floor(remaining / pending.size));
      let froze = false;
      for (const i of [...pending]) {
        if (naturals[i] <= share) {
          caps[i] = naturals[i];
          remaining -= naturals[i];
          pending.delete(i);
          froze = true;
        }
      }
      if (!froze) {
        const arr = [...pending];
        const base = Math.floor(remaining / arr.length);
        let extra = remaining - base * arr.length;
        for (const i of arr) {
          caps[i] = base + (extra > 0 ? 1 : 0);
          if (extra > 0) extra--;
        }
        break;
      }
    }
    return items
      .map((item, i) => {
        const raw = mk(item.k, item.v, item.tone);
        return naturals[i] <= caps[i] ? raw : truncateToWidth(raw, caps[i], "…");
      })
      .join(sep);
  }

  function renderSubAgentsCardLine(size: number) {
    const captured = d.agents.filter((a) => a.hasLastPrompt).map((a) => a.id);
    const promptCandidates = captured.length
      ? [
          paint(`已录: ${captured.join("·")}`, "panelSubAgentsDim"),
          paint(`录:${captured.join("·")}`, "panelSubAgentsDim"),
          paint(`已录 ${captured.length}`, "panelSubAgentsDim"),
        ]
      : [];
    const sep = paint(" · ", "panelSubAgentsDim");

    if (subAgents.length === 0) {
      const idle = paint("无活跃子角色", "panelSubAgentsDim");
      for (const hint of promptCandidates) {
        if (visibleWidth(idle) + visibleWidth(hint) + 2 <= size) {
          return joinColumns(idle, hint, size);
        }
      }
      return idle;
    }

    const leftCandidates = [
      subAgents
        .map(
          (a) =>
            paint(a.id, "panelSubAgentsBody", true) +
            paint(` (${singleLine(a.role)})`, "panelSubAgentsDim"),
        )
        .join(sep),
      subAgents
        .map(
          (a) =>
            paint(a.id, "panelSubAgentsBody", true) +
            paint(` (${singleLine(a.title)})`, "panelSubAgentsDim"),
        )
        .join(sep),
      subAgents.map((a) => paint(a.id, "panelSubAgentsBody", true)).join(sep),
    ];

    for (const left of leftCandidates) {
      for (const hint of promptCandidates) {
        if (visibleWidth(left) + visibleWidth(hint) + 2 <= size) {
          return joinColumns(left, hint, size);
        }
      }
      if (visibleWidth(left) <= size) return left;
    }
    return truncateToWidth(leftCandidates[leftCandidates.length - 1], size, "…");
  }

  function renderChannelStatusLine(maxW: number) {
    if (!d.telegram) return paint("○ 仅本机 TUI", "panelChannelDim");
    const raw = singleLine(d.telegram.split(" · ")[0]);
    const isOff = raw === "Telegram 已关闭" || raw === "Telegram 未配置";
    const isWarn = /失败|错误|断开|重试/.test(raw);
    const bullet = isOff ? "○ " : "● ";
    const shortLabel = raw.includes("已开启") ? "Telegram 已开启" : raw;
    const text = visibleWidth(bullet + raw) <= maxW ? bullet + raw : bullet + shortLabel;
    const tone: Tone = isWarn ? "amber" : isOff ? "panelChannelDim" : "mint";
    return paint(text, tone, !isOff);
  }

  // ── Wide Tall Mode (width >= 116 && rows >= 30): Three-Tier 3 + 5 + (N+1) Framed Bento Grid (15 lines) ──
  if (bento35N) {
    const appsData = appRowsData();

    // Row 1 — 身份与智能体层 (3 cards: ~40% / 32% / 28%, 5 lines each)
    const [r1w1, r1w2, r1w3] = splitWeighted(width, [0.4, 0.32, 0.28]);
    const [r1c1, r1c2, r1c3] = [r1w1 - 4, r1w2 - 4, r1w3 - 4];

    // Card 1: ◆ <name> · 本体 (Teal)
    const c1TitleBase = paint("◆ " + singleLine(d.identity) + " · 本体", "panelIdentityTitle", true);
    const c1TitleFull = c1TitleBase + paint(" · " + d.agentId.slice(0, 8), "panelIdentityDim");
    const c1Status = statusPill(d, theme) + " " + paint(d.pulse, beatTone, d.overdue);
    const c1Line1 =
      visibleWidth(c1TitleFull) + visibleWidth(c1Status) + 2 <= r1c1
        ? joinColumns(c1TitleFull, c1Status, r1c1)
        : joinColumns(c1TitleBase, c1Status, r1c1);

    const idDot = paint(" · ", "panelIdentityDim");
    const relPart = paint(singleLine(d.relationship), "panelIdentityBody");
    const verFullPart = d.identityVersion
      ? paint("v" + d.identityVersion.slice(0, 8), "panelIdentityDim")
      : "";
    const verShortPart = d.identityVersion
      ? paint("v" + d.identityVersion.slice(0, 6), "panelIdentityDim")
      : "";
    const uptimeFullPart = paint("运行 " + d.uptime, d.overdue ? "red" : "panelIdentityDim");
    const uptimeCompactPart = paint(
      "运行 " + d.uptime.replace(/\s+/g, ""),
      d.overdue ? "red" : "panelIdentityDim",
    );
    const goalsPart = paint(goalCountLabel(), "panelIdentityBody");
    const grantsFullPart = paint(
      `授权 ${d.activeGrants}`,
      d.activeGrants > 0 ? "panelIdentityTitle" : "panelIdentityDim",
      d.activeGrants > 0,
    );
    const grantsActiveOnly = d.activeGrants > 0 ? grantsFullPart : "";

    const c1Line2Candidates = [
      [relPart, verFullPart, uptimeFullPart, goalsPart, grantsFullPart].filter(Boolean).join(idDot),
      [relPart, verFullPart, uptimeCompactPart, goalsPart, grantsFullPart].filter(Boolean).join(idDot),
      [relPart, verFullPart, uptimeCompactPart, goalsPart, grantsActiveOnly].filter(Boolean).join(idDot),
      [relPart, verShortPart, uptimeCompactPart, goalsPart, grantsActiveOnly].filter(Boolean).join(idDot),
      [relPart, uptimeCompactPart, goalsPart, grantsActiveOnly].filter(Boolean).join(idDot),
    ];
    const c1Line2 =
      c1Line2Candidates.find((line) => visibleWidth(line) <= r1c1) ??
      truncateToWidth(c1Line2Candidates[c1Line2Candidates.length - 1], r1c1, "…");
    const c1Line3 = packCommands(identityCommandHints(), r1c1);

    // Card 2: ◆ 主 Agent · 四大基石 (Royal Indigo)
    const c2Title = paint("◆ 主 Agent · 四大基石", "panelAgentsTitle", true);
    const promptClean = singleLine(d.pillars.prompt).replace(/^身份\s+/, "");
    const c2RightCandidates = [
      paint(`Prompt ${promptClean}`, "panelAgentsDim"),
      paint(promptClean, "panelAgentsDim"),
      paint("F2", "panelAgentsDim"),
    ];
    const c2Right =
      c2RightCandidates.find((r) => visibleWidth(c2Title) + visibleWidth(r) + 2 <= r1c2) ??
      paint("F2", "panelAgentsDim");
    const c2Line1 = joinColumns(c2Title, c2Right, r1c2);
    const c2Line2 = renderMainAgentPillarsLine(r1c2);
    const c2Cmds: CmdHint[] = d.commands.has("agent")
      ? [
          { text: "/aoa:agent main", tone: "panelAgentsDim", priority: 6 },
          { text: "/aoa:agent last", tone: "panelAgentsDim", priority: 5 },
        ]
      : [{ text: "F2", tone: "panelAgentsDim", priority: 4 }];
    const c2Line3 = packCommands(c2Cmds, r1c2);

    // Card 3: ◆ 子 Agents · 角色 (Deep Violet)
    const c3Title = paint("◆ 子 Agents · 角色", "panelSubAgentsTitle", true);
    const c3Right =
      subAgents.length > 0
        ? paint(`${subAgents.length} 个活跃`, "mint", true)
        : paint("纯本体", "panelSubAgentsDim");
    const c3Line1 = joinColumns(c3Title, c3Right, r1c3);
    const c3Line2 = renderSubAgentsCardLine(r1c3);
    const c3Cmds: CmdHint[] = [];
    if (d.commands.has("agent")) {
      c3Cmds.push({ text: "/aoa:agent", tone: "panelSubAgentsDim", priority: 6 });
      c3Cmds.push({ text: "/aoa:agent last", tone: "panelSubAgentsDim", priority: 5 });
    }
    c3Cmds.push({ text: "F2", tone: "panelSubAgentsDim", priority: 4 });
    const c3Line3 = packCommands(c3Cmds, r1c3);

    const row1 = joinBentoRow([
      panelBox("identity", [c1Line1, c1Line2, c1Line3], r1w1, true),
      panelBox("agents", [c2Line1, c2Line2, c2Line3], r1w2, true),
      panelBox("subAgents", [c3Line1, c3Line2, c3Line3], r1w3, true),
    ]);

    // Row 2 — Always-On 五大核心机制 (5 equal-width colored cards, 5 lines each)
    const r2Widths = splitEqual(width, 5);
    const [r2wTimer, r2wInbox, r2wOutbox, r2wMemory, r2wPerms] = r2Widths;
    const r2cInbox = r2wInbox - 4;

    // Card 4: Timer (Olive/Chartreuse)
    const timerLine1 = paint("◆ Timer · 唤醒", "panelTimerTitle", true);
    const timerLine2 =
      d.timers.active > 0
        ? paint(`${d.timers.active} 运行`, "mint", true) +
          paint(` · ${d.timers.paused} 暂停`, "panelTimerDim")
        : paint(`0 运行 · ${d.timers.paused} 暂停`, "panelTimerDim");
    const timerLine3 = d.commands.has("timer") ? paint("/aoa:timer", "panelTimerDim") : "";

    // Card 5: Inbox (Sky/Slate Blue)
    const inboxLine1 = paint("◆ Inbox · 队列", "panelInboxTitle", true);
    const { pending, running, unknown } = d.inbox;
    let inboxLine2: string;
    if (unknown > 0) {
      const base = paint(`● ${unknown} 待核对`, "amber", true);
      const withRun =
        running > 0 ? base + paint(` · ${running} 执行`, "panelInboxBody") : base;
      inboxLine2 = visibleWidth(withRun) <= r2cInbox ? withRun : base;
    } else if (running > 0 || pending > 0) {
      const base =
        paint(`${running} 执行`, running > 0 ? "mint" : "panelInboxBody", running > 0) +
        paint(` · ${pending} 排队`, pending > 0 ? "panelInboxBody" : "panelInboxDim");
      const withId = recentJob ? base + paint(` #${recentJob.id}`, "panelInboxDim") : base;
      inboxLine2 = visibleWidth(withId) <= r2cInbox ? withId : base;
    } else if (recentJob) {
      const statusLabel = states[recentJob.status] ?? recentJob.status;
      const statusTone: Tone =
        recentJob.status === "failed"
          ? "red"
          : recentJob.status === "waiting" || recentJob.status === "unknown"
            ? "amber"
            : "panelInboxDim";
      const idleFull =
        paint("空闲 · ", "panelInboxDim") +
        paint(`#${recentJob.id} ${statusLabel}`, statusTone, statusTone === "red" || statusTone === "amber");
      const idleShort = paint(`空闲 · #${recentJob.id}`, "panelInboxDim");
      inboxLine2 =
        visibleWidth(idleFull) <= r2cInbox
          ? idleFull
          : visibleWidth(idleShort) <= r2cInbox
            ? idleShort
            : paint("空闲", "panelInboxDim");
    } else {
      inboxLine2 = paint("空闲", "panelInboxDim");
    }
    const inboxAlert = !!(recentJob && jobNeedsAttention(recentJob.status));
    const inboxLine3 = d.commands.has("inbox")
      ? inboxAlert && recentJob
        ? paint(
            `/aoa:inbox ${recentJob.id}`,
            recentJob.status === "failed"
              ? "red"
              : recentJob.status === "running"
                ? "mint"
                : "amber",
            recentJob.status !== "running",
          )
        : paint("/aoa:inbox", "panelInboxDim")
      : "";

    // Card 6: Outbox (Warm Amber/Gold)
    const outboxLine1 = paint("◆ Outbox · 送达", "panelRuntimeTitle", true);
    const outboxLine2 =
      d.unread > 0
        ? paint(`● ${d.unread} 项未读`, "amber", true)
        : paint("0 项未读", "panelRuntimeDim");
    const outboxLine3 = d.commands.has("outbox")
      ? paint("/aoa:outbox list", d.unread > 0 ? "amber" : "panelRuntimeDim", d.unread > 0)
      : "";

    // Card 7: Memory (Deep Magenta/Rose)
    const memoryLine1 = paint("◆ Memory · 记忆", "panelMemoryTitle", true);
    const memoryLine2 =
      d.memory > 0
        ? paint(`${d.memory} 条笔记`, "panelMemoryBody", true)
        : paint("0 条笔记", "panelMemoryDim");
    const memoryLine3 = d.commands.has("memory") ? paint("/aoa:memory", "panelMemoryDim") : "";

    // Card 8: Permissions (Crimson/Wine)
    const permsLine1 = paint("◆ Permissions", "panelPermissionsTitle", true);
    const permsLine2 =
      d.inbox.waiting > 0
        ? paint(`● ${d.inbox.waiting} 待审批`, "amber", true)
        : paint("0 待审批", "panelPermissionsDim");
    const permsCmd =
      d.inbox.waiting > 0
        ? d.commands.has("approvals")
          ? "/aoa:approvals"
          : d.commands.has("permissions")
            ? "/aoa:permissions"
            : ""
        : d.commands.has("permissions")
          ? "/aoa:permissions"
          : d.commands.has("approvals")
            ? "/aoa:approvals"
            : "";
    const permsLine3 = permsCmd
      ? paint(permsCmd, d.inbox.waiting > 0 ? "amber" : "panelPermissionsDim", d.inbox.waiting > 0)
      : "";

    const row2 = joinBentoRow([
      panelBox("timer", [timerLine1, timerLine2, timerLine3], r2wTimer, true),
      panelBox("inbox", [inboxLine1, inboxLine2, inboxLine3], r2wInbox, true),
      panelBox("outbox", [outboxLine1, outboxLine2, outboxLine3], r2wOutbox, true),
      panelBox("memory", [memoryLine1, memoryLine2, memoryLine3], r2wMemory, true),
      panelBox("permissions", [permsLine1, permsLine2, permsLine3], r2wPerms, true),
    ]);

    // Row 3 — 可插拔应用 & 渠道 (Dynamic N + 1 equal-width cards, 5 lines each)
    const row3Boxes: string[][] = [];
    if (appsData.length === 0) {
      const [wApp, wCh] = splitEqual(width, 2);
      const cCh = wCh - 4;
      const appEmptyLines = [
        paint("◆ 应用 · 纯本体模式", "panelAppsTitle", true),
        paint("已停用或未安装应用 · 本体可独立对话", "panelAppsBody"),
        d.commands.has("app") ? paint("/aoa:app", "panelAppsDim") : "",
      ];
      const chCmdParts = [d.commands.has("app") ? "/aoa:app" : "", "F2 总览"].filter(Boolean);
      const chLine3 = paint(
        visibleWidth(chCmdParts.join("  ·  ")) <= cCh
          ? chCmdParts.join("  ·  ")
          : chCmdParts.join(" · "),
        "panelChannelDim",
      );
      const chLines = [
        paint("◆ 渠道 · Telegram", "panelChannelTitle", true),
        renderChannelStatusLine(cCh),
        chLine3,
      ];
      row3Boxes.push(panelBox("apps", appEmptyLines, wApp, true));
      row3Boxes.push(panelBox("channel", chLines, wCh, true));
    } else {
      const overflowApps = appsData.length > 3 ? appsData.slice(3) : [];
      const shownApps = overflowApps.length > 0 ? appsData.slice(0, 3) : appsData;
      const cardCount = shownApps.length + (overflowApps.length > 0 ? 1 : 0) + 1;
      const r3Widths = splitEqual(width, cardCount);

      shownApps.forEach((appRow, idx) => {
        const cardW = r3Widths[idx];
        const cardC = cardW - 4;
        const appHeadLeft =
          paint("● ", "panelAppsBorder") + paint(appRow.id, "panelAppsTitle", true);
        const appHeadRight = appRow.badgeText
          ? paint(appRow.badgeText, appRow.badgeTone, appRow.badgeBold)
          : "";
        const appLine1 = joinColumns(appHeadLeft, appHeadRight, cardC);
        const appLine2 = paint(appRow.summaryText, "panelAppsBody");
        const appLine3 = appRow.launcher ? paint(appRow.launcher, "panelAppsDim") : "";
        row3Boxes.push(panelBox("apps", [appLine1, appLine2, appLine3], cardW, true));
      });

      if (overflowApps.length > 0) {
        const foldW = r3Widths[shownApps.length];
        const foldLines = [
          paint(`◆ +${overflowApps.length} 应用`, "panelAppsTitle", true),
          paint(overflowApps.map((r) => r.id).join(" · "), "panelAppsBody"),
          d.commands.has("app") ? paint("/aoa:app", "panelAppsDim") : "",
        ];
        row3Boxes.push(panelBox("apps", foldLines, foldW, true));
      }

      const chW = r3Widths[r3Widths.length - 1];
      const cCh = chW - 4;
      const chCmdParts = [d.commands.has("app") ? "/aoa:app" : "", "F2 总览"].filter(Boolean);
      const chLine3 = paint(
        visibleWidth(chCmdParts.join("  ·  ")) <= cCh
          ? chCmdParts.join("  ·  ")
          : chCmdParts.join(" · "),
        "panelChannelDim",
      );
      const chLines = [
        paint("◆ 渠道 · Telegram", "panelChannelTitle", true),
        renderChannelStatusLine(cCh),
        chLine3,
      ];
      row3Boxes.push(panelBox("channel", chLines, chW, true));
    }

    const row3 = joinBentoRow(row3Boxes);
    return [...row1, ...row2, ...row3];
  }

  // ── Wide Standard & Compact Mode (width >= 100): 2×2 Framed (10 lines) or Compact Borderless (7 lines) Bento Grid ──
  if (width >= 100) {
    const framed = !compact;
    const inner = Math.max(1, width);
    const gutter = " ";
    const leftW = Math.floor((inner - 1) / 2);
    const rightW = inner - 1 - leftW;
    const leftC = Math.max(1, leftW - (framed ? 4 : 2));
    const rightC = Math.max(1, rightW - (framed ? 4 : 2));
    const appsData = appRowsData();

    // Panel 1 (Top-Left): 青鸟 · 本体 — Teal / Cyan
    const p1Title = paint("◆ " + singleLine(d.identity) + " · 本体", "panelIdentityTitle", true);
    const p1Status = statusPill(d, theme) + " " + paint(d.pulse, beatTone, d.overdue);
    const p1Line1 = joinColumns(p1Title, p1Status, leftC);

    const idShort = paint(d.agentId.slice(0, 8), "panelIdentityDim");
    const rel = paint(singleLine(d.relationship), "panelIdentityBody");
    const uptimeRight = paint("运行 " + d.uptime, d.overdue ? "red" : "panelIdentityDim");
    const idSep = paint(" · ", "panelIdentityDim");
    const idBase = idShort + idSep + rel;

    const grantsText = d.activeGrants > 0 ? paint(` · 授权 ${d.activeGrants}`, "panelIdentityTitle") : "";
    const p1Line4 = packCommands(identityCommandHints(), leftC);

    const goalsStr = paint(compactGoals(d.goals), "panelIdentityBody") + grantsText;
    const withId = idBase + idSep + goalsStr;
    const withRel = rel + idSep + goalsStr;
    const p1MidLeft =
      visibleWidth(withId) + visibleWidth(uptimeRight) + 2 <= leftC
        ? withId
        : visibleWidth(withRel) + visibleWidth(uptimeRight) + 2 <= leftC
          ? withRel
          : goalsStr;
    const panel1Content = [p1Line1, joinColumns(p1MidLeft, uptimeRight, leftC), p1Line4];

    // Panel 2 (Top-Right): 智能体 · 四大基石 — Royal Indigo
    const p2Title = paint("◆ 智能体 · 四大基石", "panelAgentsTitle", true);
    const ctxVal = singleLine(d.pillars.context);
    const p2RightFull =
      paint("Context ", "panelAgentsDim") +
      paint(ctxVal, "panelAgentsBody") +
      paint(" · F2 详查", "panelAgentsDim");
    const p2RightMid =
      paint("Context ", "panelAgentsDim") + paint(ctxVal, "panelAgentsBody") + paint(" · F2", "panelAgentsDim");
    const p2RightMin = paint("Context ", "panelAgentsDim") + paint(ctxVal, "panelAgentsBody");
    const p2Right =
      visibleWidth(p2Title) + visibleWidth(p2RightFull) + 2 <= rightC
        ? p2RightFull
        : visibleWidth(p2Title) + visibleWidth(p2RightMid) + 2 <= rightC
          ? p2RightMid
          : visibleWidth(p2Title) + visibleWidth(p2RightMin) + 2 <= rightC
            ? p2RightMin
            : paint("F2 详查", "panelAgentsDim");
    const p2Line1 = joinColumns(p2Title, p2Right, rightC);
    const p2Line2 = renderPillarsLine(rightC);
    const p2Line4 = packCommands(agentCommandHints(), rightC);

    const capturedIds = d.agents.filter((a) => a.hasLastPrompt).map((a) => a.id);
    const compactP2Right = capturedIds.length
      ? paint(`已录: ${capturedIds.join("·")}`, "panelAgentsDim")
      : subAgents.length
        ? paint(`子: ${subAgents.map((a) => a.id).join("·")}`, "panelAgentsDim")
        : "";
    const panel2Content = [
      p2Line1,
      p2Line2,
      compactP2Right && visibleWidth(p2Line4) + visibleWidth(compactP2Right) + 2 <= rightC
        ? joinColumns(p2Line4, compactP2Right, rightC)
        : p2Line4,
    ];

    // Panel 3 (Bottom-Left): Always-On · 五大机制 — Warm Amber / Ochre
    const p3Title = paint("◆ Always-On · 五大机制", "panelRuntimeTitle", true);
    const p3LiveRight =
      d.inbox.waiting > 0
        ? paint(`● ${d.inbox.waiting} 待审批`, "amber", true)
        : d.inbox.unknown > 0
          ? paint(`● ${d.inbox.unknown} 待核对`, "amber", true)
          : d.unread > 0
            ? paint(`● ${d.unread} 未读`, "amber", true)
            : d.inbox.running > 0
              ? paint(`● ${d.inbox.running} 执行中`, "mint", true)
              : paint("唤醒→受理→送达", "panelRuntimeDim");
    const p3Line2 = renderLoopStrip(leftC);
    const p3Cmds = runtimeCommandHints();

    const memAndRecent = [memorySegment("short"), recentSegment("short")].join(
      paint(" · ", "panelRuntimeDim"),
    );
    const memOnly = [memorySegment("bare"), recentSegment("short")].join(
      paint(" · ", "panelRuntimeDim"),
    );
    const memShort = memorySegment("short");
    const c1Right =
      visibleWidth(p3Title) + visibleWidth(memAndRecent) + 2 <= leftC
        ? memAndRecent
        : visibleWidth(p3Title) + visibleWidth(memOnly) + 2 <= leftC
          ? memOnly
          : visibleWidth(p3Title) + visibleWidth(memShort) + 2 <= leftC
            ? memShort
            : p3LiveRight;
    const actionable = p3Cmds.filter((c) => c.priority >= 8);
    const permFull = permissionsSegment(true);
    const permPlain = permissionsSegment(false);
    const actionStr = packCommands(
      actionable.length ? actionable : p3Cmds.slice(0, 3),
      Math.max(12, leftC - visibleWidth(permPlain) - 1),
    );
    const c3Line =
      visibleWidth(permFull) + visibleWidth(actionStr) + 2 <= leftC
        ? joinColumns(permFull, actionStr, leftC)
        : joinColumns(permPlain, actionStr, leftC, 1);
    const panel3Content = [joinColumns(p3Title, c1Right, leftC), p3Line2, c3Line];

    // Panel 4 (Bottom-Right): 启动应用 · 渠道 — Forest Emerald Green
    const p4Title = paint("◆ 启动应用 · 渠道", "panelAppsTitle", true);
    const tgMaxW = Math.max(12, rightC - visibleWidth(p4Title) - 2);
    const p4Line1 = joinColumns(p4Title, telegramBadge(tgMaxW), rightC);
    const p4Line4 = packCommands(appCommandHints(appsData), rightC);

    let panel4Content: string[];
    if (appsData.length === 0) {
      panel4Content = [
        p4Line1,
        paint("纯本体模式 · 对话、身份、目标与会话正常运行", "panelAppsBody"),
        p4Line4,
      ];
    } else if (appsData.length === 1) {
      const rendered = renderAlignedAppRows(appsData, rightC, false);
      panel4Content = [p4Line1, rendered[0], p4Line4];
    } else {
      const appCmd = d.commands.has("app") ? paint("/aoa:app", "panelAppsDim") : "";
      const tg = telegramBadge(Math.max(10, rightC - visibleWidth(p4Title) - visibleWidth(appCmd) - 4));
      const compactHeadRight = appCmd ? tg + paint(" · ", "panelAppsDim") + appCmd : tg;
      const shown = appsData.slice(0, 2);
      const rendered = renderAlignedAppRows(shown, rightC, true);
      panel4Content = [joinColumns(p4Title, compactHeadRight, rightC), rendered[0], rendered[1]];
    }

    const p1 = panelBox("identity", panel1Content, leftW, framed);
    const p2 = panelBox("agents", panel2Content, rightW, framed);
    const p3 = panelBox("runtime", panel3Content, leftW, framed);
    const p4 = panelBox("apps", panel4Content, rightW, framed);

    const out: string[] = [];
    for (let i = 0; i < p1.length; i++) out.push(p1[i] + gutter + p2[i]);
    if (!framed) out.push("");
    for (let i = 0; i < p3.length; i++) out.push(p3[i] + gutter + p4[i]);
    return out;
  }

  // ── Medium Mode (60 <= width < 100): 4 Stacked Tinted Mini-Panels ──
  if (width >= 60) {
    const inner = Math.max(1, width - 4);
    const contentW = Math.max(1, inner - 2);
    const appsData = appRowsData();

    const p1Title =
      paint("◆ " + singleLine(d.identity) + " · 本体", "panelIdentityTitle", true) +
      paint(" · " + d.agentId.slice(0, 8), "panelIdentityDim") +
      (contentW >= 66 ? paint(" · " + singleLine(d.relationship), "panelIdentityBody") : "");
    const p1Status = statusPill(d, theme) + " " + paint(d.pulse, beatTone, d.overdue);
    const grantsText = d.activeGrants > 0 ? paint(` · 授权 ${d.activeGrants}`, "panelIdentityTitle") : "";
    const p1Goals = paint(compactGoals(d.goals), "panelIdentityBody") + grantsText;
    const p1Cmds = packCommands(identityCommandHints(), Math.max(14, contentW - visibleWidth(p1Goals) - 2));

    const p2AgentCmd = d.commands.has("agent") ? paint("/aoa:agent", "panelAgentsDim") : "";
    const p2Head = paint("◆ 智能体", "panelAgentsTitle", true);
    const p2PillarBudget = Math.max(20, contentW - visibleWidth(p2Head) - visibleWidth(p2AgentCmd) - 4);
    const p2Line1Body =
      p2PillarBudget >= 48
        ? renderPillarsLine(p2PillarBudget)
        : paint("Model ", "panelAgentsDim") +
          paint(shortModel(d.pillars.model), "mint") +
          paint(" · ", "panelAgentsDim") +
          paint("Tools ", "panelAgentsDim") +
          paint(
            singleLine(d.pillars.tools),
            d.pillars.tools === "无工具" ? "panelAgentsDim" : "panelAgentsBody",
          );
    const p2Line1 = joinColumns(p2Head + "  " + p2Line1Body, p2AgentCmd, contentW);
    const p2Line2 = joinColumns(
      paint("Context ", "panelAgentsDim") + paint(singleLine(d.pillars.context), "panelAgentsBody"),
      subAgents.length
        ? paint("子: " + subAgents.map((a) => a.id).join(" · "), "panelAgentsDim")
        : paint("纯本体模式", "panelAgentsDim"),
      contentW,
    );

    const outboxCmd =
      d.unread > 0 && d.commands.has("outbox") ? paint("/aoa:outbox list", "amber", true) : "";
    const approvalCmd =
      d.inbox.waiting > 0
        ? d.commands.has("approvals")
          ? paint("/aoa:approvals", "amber", true)
          : d.commands.has("permissions")
            ? paint("/aoa:permissions", "amber", true)
            : ""
        : "";
    const jobAlert = !!(recentJob && jobNeedsAttention(recentJob.status));
    const jobCmd =
      jobAlert && recentJob && d.commands.has("inbox")
        ? paint(
            `/aoa:inbox ${recentJob.id}`,
            recentJob.status === "failed"
              ? "red"
              : recentJob.status === "running"
                ? "mint"
                : "amber",
            recentJob.status !== "running",
          )
        : "";

    const loopRightIdle = paint("唤醒→受理→送达", "panelRuntimeDim");
    const loopFull = renderLoopStrip(contentW);
    const p3Line1 = outboxCmd
      ? joinColumns(renderLoopStrip(Math.max(24, contentW - visibleWidth(outboxCmd) - 2)), outboxCmd, contentW)
      : visibleWidth(loopFull) + visibleWidth(loopRightIdle) + 2 <= contentW
        ? joinColumns(loopFull, loopRightIdle, contentW)
        : loopFull;

    const combinedGuardCmd = [approvalCmd, jobCmd].filter(Boolean).join(" ");
    const guardDot = paint(" · ", "panelRuntimeDim");
    const guardCandidates = [
      [memorySegment("full"), permissionsSegment(true), recentSegment("full")].join(guardDot),
      [memorySegment("short"), permissionsSegment(true), recentSegment("compact")].join(guardDot),
      [memorySegment("short"), permissionsSegment(false), recentSegment("short")].join(guardDot),
      [memorySegment("bare"), permissionsSegment(false), recentSegment("short")].join(guardDot),
    ];
    const guardBudget = combinedGuardCmd ? contentW - visibleWidth(combinedGuardCmd) - 1 : contentW;
    const fittingGuard = guardCandidates.find((c) => visibleWidth(c) <= guardBudget);

    const p3Lines =
      !combinedGuardCmd
        ? [p3Line1, renderGuardrailStrip(contentW)]
        : fittingGuard
          ? [p3Line1, joinColumns(fittingGuard, combinedGuardCmd, contentW, 1)]
          : [
              p3Line1,
              joinColumns(
                [memorySegment("bare"), permissionsSegment(false)].join(guardDot),
                approvalCmd,
                contentW,
                1,
              ),
              joinColumns(recentSegment("full"), jobCmd, contentW, 1),
            ];

    if (compact) {
      const m1 = panelBox(
        "identity",
        [
          joinColumns(
            paint("◆ " + singleLine(d.identity), "panelIdentityTitle", true) + "  " + p1Goals,
            p1Status,
            contentW,
          ),
        ],
        inner,
      );
      const m2 = panelBox("agents", [p2Line1], inner);
      const allowThreeRuntime = appsData.length <= 1;
      const compactP3Lines =
        p3Lines.length === 3 && !allowThreeRuntime
          ? [
              p3Line1,
              joinColumns(
                [memorySegment("bare"), permissionsSegment(false)].join(paint("·", "panelRuntimeDim")),
                combinedGuardCmd,
                contentW,
                1,
              ),
            ]
          : p3Lines;
      const m3 = panelBox("runtime", compactP3Lines, inner);
      const compactAppLines =
        appsData.length === 0
          ? [
              joinColumns(
                paint("◆ 应用 · 纯本体模式", "panelAppsTitle", true),
                d.commands.has("app") ? paint("/aoa:app", "panelAppsDim") : "",
                contentW,
              ),
            ]
          : renderAlignedAppRows(appsData.slice(0, 2), contentW, true);
      const m4 = panelBox("apps", compactAppLines, inner);
      return [...m1, ...m2, ...m3, ...m4].map((line) => "  " + line);
    }

    const m1 = panelBox(
      "identity",
      [joinColumns(p1Title, p1Status, contentW), joinColumns(p1Goals, p1Cmds, contentW)],
      inner,
    );
    const m2 = panelBox("agents", [p2Line1, p2Line2], inner);
    const m3Lines = p3Lines.slice(0, 2);
    if (p3Lines.length === 3 && appsData.length <= 1) m3Lines.push(p3Lines[2]);
    const m3 = panelBox("runtime", m3Lines, inner);

    const p4Head = joinColumns(
      paint("◆ 启动应用 · 渠道", "panelAppsTitle", true),
      telegramBadge(Math.max(12, contentW - 30)) +
        (d.commands.has("app") ? paint(" · ", "panelAppsDim") + paint("/aoa:app", "panelAppsDim") : ""),
      contentW,
    );
    const m4Lines =
      appsData.length === 0
        ? [p4Head, paint("纯本体模式 · 暂无已启用应用", "panelAppsDim")]
        : [p4Head, ...renderAlignedAppRows(appsData.slice(0, 2), contentW, true)];
    const m4 = panelBox("apps", m4Lines, inner);
    return [...m1, ...m2, ...m3, ...m4].map((line) => "  " + line);
  }

  // ── Narrow Mode (width < 60): Single-column prioritized tinted summary (<= 7 lines) ──
  const margin = width >= 40 ? "  " : " ";
  const panelW = Math.max(1, width - margin.length * 2);
  const contentW = Math.max(1, panelW - 2);
  const appsData = appRowsData();
  const out: string[] = [];

  // 1. Identity line (always surfaced)
  const narrowId =
    paint(singleLine(d.identity), "panelIdentityTitle", true) +
    paint(" · ", "panelIdentityDim") +
    paint(singleLine(d.status), d.overdue ? "red" : d.inbox.waiting > 0 ? "amber" : "mint", true) +
    paint(" · ", "panelIdentityDim") +
    paint(d.pulse, beatTone, d.overdue);
  out.push(...panelBox("identity", [narrowId], panelW));

  // 2. Runtime lines (Permissions + Outbox + Inbox/Timer/Memory + Recent)
  const runtimeLines: string[] = [];
  const approvalCmd =
    d.inbox.waiting > 0
      ? d.commands.has("approvals")
        ? paint("/aoa:approvals", "amber", true)
        : d.commands.has("permissions")
          ? paint("/aoa:permissions", "amber", true)
          : ""
      : "";
  if (d.inbox.waiting > 0 && approvalCmd) {
    runtimeLines.push(joinColumns(paint(`${d.inbox.waiting} 项待审批`, "amber", true), approvalCmd, contentW, 1));
  } else {
    runtimeLines.push(permissionsSegment(false));
  }

  const outboxCmd =
    d.unread > 0 && d.commands.has("outbox") ? paint("/aoa:outbox list", "amber", true) : "";
  if (outboxCmd) {
    const shortOut = paint(`Outbox ${d.unread} 项未读`, "amber", true);
    const gap = contentW - visibleWidth(shortOut) - visibleWidth(outboxCmd);
    runtimeLines.push(
      gap >= 2
        ? joinColumns(shortOut, outboxCmd, contentW)
        : gap === 1
          ? shortOut + " " + outboxCmd
          : joinColumns(paint(`${d.unread} 项未读`, "amber", true), outboxCmd, contentW, 1),
    );
  } else {
    runtimeLines.push(outboxSegment(false));
  }

  const midParts = [
    inboxSegment(true),
    paint(`Timer ${d.timers.active}`, d.timers.active > 0 ? "mint" : "panelRuntimeDim"),
    paint(`Memory ${d.memory}`, d.memory > 0 ? "panelRuntimeBody" : "panelRuntimeDim"),
  ];
  const midSpaced = midParts.join(paint(" · ", "panelRuntimeDim"));
  const midTight = midParts.join(paint("·", "panelRuntimeDim"));
  runtimeLines.push(visibleWidth(midSpaced) <= contentW ? midSpaced : midTight);

  if (recentJob) {
    const jobAlert = jobNeedsAttention(recentJob.status);
    const jobCmd =
      jobAlert && d.commands.has("inbox")
        ? paint(`/aoa:inbox ${recentJob.id}`, recentJob.status === "failed" ? "red" : "amber", true)
        : "";
    const statusLabel = states[recentJob.status] ?? recentJob.status;
    const jobLabel = paint(
      `#${recentJob.id} ${statusLabel}`,
      recentJob.status === "failed" ? "red" : jobAlert ? "amber" : "panelRuntimeDim",
      jobAlert,
    );
    runtimeLines.push(joinColumns(jobLabel, jobCmd, contentW, 1));
  }
  out.push(...panelBox("runtime", runtimeLines, panelW));

  // 3. Apps lines (1..2 lines, keeping total <= 7)
  const appBudget = Math.max(1, 7 - out.length);
  const appLines =
    appsData.length === 0
      ? [
          joinColumns(
            paint("纯本体模式", "panelAppsDim"),
            d.commands.has("app") ? paint("/aoa:app", "panelAppsDim") : "",
            contentW,
            1,
          ),
        ]
      : appsData.slice(0, Math.min(2, appBudget)).map((r) =>
          joinColumns(
            paint(r.id, "panelAppsBody", true),
            r.launcher ? paint(r.launcher, "panelAppsDim") : paint(r.summaryText, "panelAppsBody"),
            contentW,
            1,
          ),
        );
  out.push(...panelBox("apps", appLines, panelW));

  // 4. Optional Agents summary when budget remains (total <= 7)
  if (!compact && out.length < 7) {
    const subCount = subAgents.length ? ` +${subAgents.length}子` : "";
    const agentSummary =
      paint("主 ", "panelAgentsTitle", true) + paint(`${shortModel(d.pillars.model)}${subCount}`, "panelAgentsBody");
    const agentLine = d.commands.has("agent")
      ? joinColumns(agentSummary, paint("/aoa:agent", "panelAgentsDim"), contentW, 1)
      : agentSummary;
    out.splice(1, 0, ...panelBox("agents", [agentLine], panelW));
  }

  return out.map((line) => margin + line);
}

export function renderConsoleFooter(d: ConsoleSnapshot, theme: Palette, width: number) {
  const paint = brush(theme);
  const inner = Math.max(1, width - 4);
  const tempTarget = d.input !== "聊天";
  const destination = pill(
    theme,
    singleLine("输入 → " + d.input),
    tempTarget ? "amber" : "mint",
    tempTarget ? "alert" : "live",
  );
  const session = paint("会话 ", "dim") + paint(singleLine(d.session), "text");
  const left = destination + "  " + session;
  const hint =
    inner >= 92
      ? paint("Tab 补全 · /aoa: 命令 · F2 控制台", "dim")
      : inner >= 60
        ? paint("Tab 补全 · F2 控制台", "dim")
        : "";
  if (hint && visibleWidth(left) + visibleWidth(hint) + 2 <= inner) {
    return inset([joinColumns(left, hint, inner)], width);
  }
  if (visibleWidth(left) <= inner) {
    return inset([left], width);
  }
  return inset([fit(destination, inner), fit(session, inner)], width);
}
