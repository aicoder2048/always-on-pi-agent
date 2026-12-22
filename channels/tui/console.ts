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
  const tall = rows >= 28;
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

  function renderSubAgentsLine(size: number) {
    const captured = d.agents.filter((a) => a.hasLastPrompt).map((a) => a.id);
    const rightCandidates = captured.length
      ? [
          paint(`已记录 Prompt: ${captured.join(" · ")}`, "panelAgentsDim"),
          paint(`已录 Prompt: ${captured.join("·")}`, "panelAgentsDim"),
          paint(`已录: ${captured.join("·")}`, "panelAgentsDim"),
        ]
      : [paint("就绪", "panelAgentsDim")];
    const prefix = paint("子 ", "panelAgentsTitle", true);
    const sep = paint(" · ", "panelAgentsDim");
    const leftCandidates = subAgents.length
      ? [
          prefix +
            subAgents
              .map(
                (a) =>
                  paint(a.id, "panelAgentsBody", true) +
                  paint(` (${singleLine(a.role)})`, "panelAgentsDim"),
              )
              .join(sep),
          prefix +
            subAgents
              .map(
                (a) =>
                  paint(a.id, "panelAgentsBody", true) +
                  paint(` (${singleLine(a.title)})`, "panelAgentsDim"),
              )
              .join(sep),
          prefix + subAgents.map((a) => paint(a.id, "panelAgentsBody", true)).join(sep),
        ]
      : [
          prefix + paint("无活跃子智能体 · 纯本体模式", "panelAgentsDim"),
          prefix + paint("纯本体模式", "panelAgentsDim"),
        ];

    for (const right of rightCandidates) {
      for (const left of leftCandidates) {
        if (visibleWidth(left) + visibleWidth(right) + 2 <= size) {
          return joinColumns(left, right, size);
        }
      }
    }
    return joinColumns(leftCandidates[leftCandidates.length - 1], rightCandidates[rightCandidates.length - 1], size);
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

  // ── Wide Mode (width >= 100): 2×2 Framed Bento Panel Grid ──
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
    const ver = d.identityVersion ? paint(" · v" + d.identityVersion.slice(0, 8), "panelIdentityDim") : "";
    const uptimeRight = paint("运行 " + d.uptime, d.overdue ? "red" : "panelIdentityDim");
    const idSep = paint(" · ", "panelIdentityDim");
    const idWithVer = idShort + idSep + rel + ver;
    const idBase = idShort + idSep + rel;
    const p1MetaLeft = visibleWidth(idWithVer) + visibleWidth(uptimeRight) + 2 <= leftC ? idWithVer : idBase;
    const p1Line2 = joinColumns(p1MetaLeft, uptimeRight, leftC);

    const grantsText = d.activeGrants > 0 ? paint(` · 授权 ${d.activeGrants}`, "panelIdentityTitle") : "";
    const missionSnippet = d.mission ? singleLine(d.mission) : "";
    let p1Line3: string;
    if (!missionSnippet) {
      const fullGoals = paint(d.goals, "panelIdentityBody") + grantsText;
      p1Line3 =
        visibleWidth(fullGoals) <= leftC
          ? fullGoals
          : truncateToWidth(paint(compactGoals(d.goals), "panelIdentityBody") + grantsText, leftC, "…");
    } else {
      const fullWithMission =
        paint(d.goals, "panelIdentityBody") + grantsText + paint(" · " + missionSnippet, "panelIdentityDim");
      const compactWithMission =
        paint(compactGoals(d.goals), "panelIdentityBody") +
        grantsText +
        paint(" · " + missionSnippet, "panelIdentityDim");
      p1Line3 =
        visibleWidth(fullWithMission) <= leftC
          ? fullWithMission
          : truncateToWidth(compactWithMission, leftC, "…");
    }
    const p1Line4 = packCommands(identityCommandHints(), leftC);

    const panel1Content = tall
      ? [p1Line1, p1Line2, p1Line3, p1Line4]
      : [
          p1Line1,
          (() => {
            const goalsStr = paint(compactGoals(d.goals), "panelIdentityBody") + grantsText;
            const withId = idBase + idSep + goalsStr;
            const withRel = rel + idSep + goalsStr;
            const leftPart =
              visibleWidth(withId) + visibleWidth(uptimeRight) + 2 <= leftC
                ? withId
                : visibleWidth(withRel) + visibleWidth(uptimeRight) + 2 <= leftC
                  ? withRel
                  : goalsStr;
            return joinColumns(leftPart, uptimeRight, leftC);
          })(),
          p1Line4,
        ];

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
    const p2Line3 = renderSubAgentsLine(rightC);
    const p2Line4 = packCommands(agentCommandHints(), rightC);

    const capturedIds = d.agents.filter((a) => a.hasLastPrompt).map((a) => a.id);
    const compactP2Right = capturedIds.length
      ? paint(`已录: ${capturedIds.join("·")}`, "panelAgentsDim")
      : subAgents.length
        ? paint(`子: ${subAgents.map((a) => a.id).join("·")}`, "panelAgentsDim")
        : "";
    const panel2Content = tall
      ? [p2Line1, p2Line2, p2Line3, p2Line4]
      : [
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
    const p3Line1 = joinColumns(p3Title, p3LiveRight, leftC);
    const p3Line2 = renderLoopStrip(leftC);
    const p3Line3 = renderGuardrailStrip(leftC);
    const p3Cmds = runtimeCommandHints();
    const p3Line4 = packCommands(p3Cmds, leftC);

    let panel3Content: string[];
    if (tall) {
      panel3Content = [p3Line1, p3Line2, p3Line3, p3Line4];
    } else {
      const memAndRecent = [memorySegment("short"), recentSegment("short")].join(
        paint(" · ", "panelRuntimeDim"),
      );
      const memOnly = [memorySegment("bare"), recentSegment("short")].join(
        paint(" · ", "panelRuntimeDim"),
      );
      const c1Right =
        visibleWidth(p3Title) + visibleWidth(memAndRecent) + 2 <= leftC
          ? memAndRecent
          : visibleWidth(p3Title) + visibleWidth(memOnly) + 2 <= leftC
            ? memOnly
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
      panel3Content = [joinColumns(p3Title, c1Right, leftC), p3Line2, c3Line];
    }

    // Panel 4 (Bottom-Right): 启动应用 · 渠道 — Forest Emerald Green
    const p4Title = paint("◆ 启动应用 · 渠道", "panelAppsTitle", true);
    const tgMaxW = Math.max(12, rightC - visibleWidth(p4Title) - 2);
    const p4Line1 = joinColumns(p4Title, telegramBadge(tgMaxW), rightC);
    const p4Line4 = packCommands(appCommandHints(appsData), rightC);

    let panel4Content: string[];
    if (tall) {
      if (appsData.length === 0) {
        panel4Content = [
          p4Line1,
          paint("纯本体模式 · 对话、身份、目标与会话正常运行", "panelAppsBody"),
          paint("暂无已启用应用（通过 /aoa:app 查看与启用）", "panelAppsDim"),
          p4Line4,
        ];
      } else {
        const shown = appsData.slice(0, 2);
        const rendered = renderAlignedAppRows(shown, rightC, false);
        const extra = appsData.length > 2 ? paint(` +${appsData.length - 2}`, "panelAppsDim") : "";
        const line2 = rendered[0];
        const line3 =
          rendered[1] ??
          paint("已启用 1 个应用 · 其余能力保持纯本体隔离", "panelAppsDim");
        panel4Content = [p4Line1, line2, extra ? joinColumns(line3, extra, rightC) : line3, p4Line4];
      }
    } else {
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
        const compactHeadRight = appCmd
          ? tg + paint(" · ", "panelAppsDim") + appCmd
          : tg;
        const shown = appsData.slice(0, 2);
        const rendered = renderAlignedAppRows(shown, rightC, true);
        panel4Content = [
          joinColumns(p4Title, compactHeadRight, rightC),
          rendered[0],
          rendered[1],
        ];
      }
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
