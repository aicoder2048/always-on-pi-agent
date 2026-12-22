import type { DatabaseSync } from "node:sqlite";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { clean, fit } from "./cards.ts";
import { brush, pill, type Palette, type Tone } from "./theme.ts";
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

function joinColumns(left: string, right: string, width: number) {
  if (!right) return truncateToWidth(left, width, "…");
  const room = width - visibleWidth(right) - 2;
  return room > 0 ? fit(left, room) + "  " + right : truncateToWidth(left, width, "…");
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

export function renderConsoleDashboard(d: ConsoleSnapshot, theme: Palette, width: number, rows: number) {
  const paint = brush(theme);
  const inner = Math.max(1, width - 4);
  const compact = rows < 24;
  const subAgents = d.agents.filter((a) => a.kind === "sub");
  const lines: string[] = [];
  const indent = inner >= 60 ? "  " : "";
  const bodyWidth = Math.max(1, inner - visibleWidth(indent));
  const beatTone: Tone = d.overdue ? "red" : "mint";
  const mechAlert = d.inbox.waiting > 0 || d.inbox.unknown > 0 || d.unread > 0;
  const recentJob = d.recent[0];

  function bodyLine(text: string) {
    lines.push(indent + truncateToWidth(text, bodyWidth, "…"));
  }

  function heading(title: string, size: number, rightStyled = "", alert = false) {
    const label = paint("◆ " + title, alert ? "amber" : "brand", true);
    const rightW = visibleWidth(rightStyled);
    const rest = size - visibleWidth(label) - rightW - (rightStyled ? 2 : 1);
    if (rest >= 2) {
      return label + " " + paint("─".repeat(rest), "track") + (rightStyled ? " " + rightStyled : "");
    }
    return rightStyled ? joinColumns(label, rightStyled, size) : fit(label, size);
  }

  function renderMainPillarsStrip(size: number) {
    const items = [
      { k: "Model", v: shortModel(d.pillars.model), tone: "mint" as Tone },
      { k: "Prompt", v: singleLine(d.pillars.prompt), tone: "text" as Tone },
      { k: "Context", v: singleLine(d.pillars.context), tone: "text" as Tone },
      {
        k: "Tools",
        v: singleLine(d.pillars.tools),
        tone: (d.pillars.tools === "无工具" ? "dim" : "text") as Tone,
      },
    ];
    if (size >= 96) {
      const prefix = paint("主  ", "brand", true);
      const prefixW = visibleWidth(prefix);
      const sep = paint("  │  ", "track");
      const sepW = visibleWidth(sep);
      const avail = Math.max(20, size - prefixW - sepW * (items.length - 1));
      const naturals = items.map((item) => visibleWidth(item.k) + 1 + visibleWidth(item.v));
      const total = naturals.reduce((a, b) => a + b, 0);
      let caps = naturals;
      if (total > avail) {
        caps = new Array(items.length).fill(0);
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
      }
      const rendered = items.map((item, i) => {
        const raw = paint(item.k, "dim") + " " + paint(item.v, item.tone);
        return naturals[i] <= caps[i] ? raw : truncateToWidth(raw, caps[i], "…");
      });
      return truncateToWidth(prefix + rendered.join(sep), size, "…");
    }
    const baseSummary =
      paint("主 ", "brand", true) +
      paint("Model", "dim") +
      " " +
      paint(shortModel(d.pillars.model), "mint") +
      paint(" · ", "track") +
      paint("Prompt", "dim") +
      " " +
      paint(singleLine(d.pillars.prompt), "muted") +
      paint(" · ", "track") +
      paint("Tools", "dim") +
      " " +
      paint(singleLine(d.pillars.tools), d.pillars.tools === "无工具" ? "dim" : "muted");
    const subFull = subAgents.length
      ? paint(` · 子:${subAgents.map((a) => a.id).join(",")}`, "dim")
      : "";
    const subShort = subAgents.length ? paint(` · +${subAgents.length}子`, "dim") : "";
    const rightCmd = compact && d.commands.has("agent") ? paint("/aoa:agent", "cmd") : "";
    const room = rightCmd ? size - visibleWidth(rightCmd) - 2 : size;
    const summary =
      subFull && visibleWidth(baseSummary + subFull) <= room
        ? baseSummary + subFull
        : subShort && visibleWidth(baseSummary + subShort) <= room
          ? baseSummary + subShort
          : baseSummary;
    return rightCmd ? joinColumns(summary, rightCmd, size) : truncateToWidth(summary, size, "…");
  }

  function renderSubAgentsStrip(size: number) {
    const prefix = paint("子  ", "brand", true);
    const body = subAgents.length
      ? subAgents
          .map((a) => paint(a.id, "text", true) + paint(` (${singleLine(a.role)})`, "muted"))
          .join(paint("  ·  ", "track"))
      : paint("无活跃子智能体 · 纯本体模式", "dim");
    const captured = d.agents.filter((a) => a.hasLastPrompt).map((a) => a.id);
    const right = captured.length
      ? paint(`已记录 Prompt: ${captured.join(" · ")}`, "dim")
      : paint("就绪", "dim");
    return joinColumns(prefix + body, right, size);
  }

  function timerSegment(compactText = false) {
    if (d.timers.active > 0) {
      const value = compactText
        ? `${d.timers.active} 运行`
        : `${d.timers.active} 运行` + (d.timers.paused ? ` · ${d.timers.paused} 暂停` : "");
      return paint("Timer", "text", true) + " " + paint(value, "mint");
    }
    const idleText =
      !compactText && d.timers.paused > 0 ? `0 运行 · ${d.timers.paused} 暂停` : "空闲";
    return paint("Timer", "dim") + " " + paint(idleText, "dim");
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
        paint("Inbox", "text", true) + " " + paint(parts.join(" · "), running ? "mint" : "text")
      );
    }
    return paint("Inbox", "dim") + " " + paint("空闲", "dim");
  }

  function outboxSegment(withBullet = true) {
    if (d.unread > 0) {
      const mark = withBullet ? "● " : "";
      return paint("Outbox", "amber", true) + " " + paint(`${mark}${d.unread} 项未读`, "amber", true);
    }
    return paint("Outbox", "dim") + " " + paint("0 项未读", "dim");
  }

  function memorySegment(compactText = false) {
    const unit = compactText ? "条" : "条笔记";
    if (d.memory > 0) {
      return paint("Memory", "text", true) + " " + paint(`${d.memory} ${unit}`, "muted");
    }
    return paint("Memory", "dim") + " " + paint(`0 ${unit}`, "dim");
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
    return paint("Permissions", "dim") + " " + paint("0 待审批", "dim");
  }

  function recentSegment(compactText = false) {
    if (!recentJob) return paint("最近 暂无记录", "dim");
    const statusLabel = states[recentJob.status] ?? recentJob.status;
    const text = compactText
      ? `#${recentJob.id} ${statusLabel}`
      : `#${recentJob.id} ${singleLine(recentJob.kind)} ${statusLabel}`;
    const tone: Tone =
      recentJob.status === "failed"
        ? "red"
        : recentJob.status === "unknown" || recentJob.status === "waiting"
          ? "amber"
          : recentJob.status === "running"
            ? "mint"
            : "dim";
    const bold = tone === "red" || tone === "amber";
    return paint("最近 ", "dim") + paint(text, tone, bold);
  }

  function renderLoopRow(size: number) {
    const arrow = size >= 78 ? paint("  ─▶  ", "track") : paint(" → ", "track");
    const action =
      d.unread > 0 && d.commands.has("outbox") ? paint("/aoa:outbox list", "amber") : "";
    const full = [timerSegment(false), inboxSegment(false), outboxSegment(true)].join(arrow);
    if (!action) return truncateToWidth(full, size, "…");
    if (visibleWidth(full) + visibleWidth(action) + 2 <= size) {
      return joinColumns(full, action, size);
    }
    const tightArrow = paint(" → ", "track");
    const tight = [timerSegment(true), inboxSegment(true), outboxSegment(false)].join(tightArrow);
    if (visibleWidth(tight) + visibleWidth(action) + 2 <= size) {
      return joinColumns(tight, action, size);
    }
    const minimal = [
      paint("Timer", d.timers.active > 0 ? "text" : "dim") +
        " " +
        paint(String(d.timers.active), d.timers.active > 0 ? "mint" : "dim"),
      inboxSegment(true),
      outboxSegment(false),
    ].join(tightArrow);
    return joinColumns(minimal, action, size);
  }

  function renderGuardrailRows(size: number) {
    const dot = size >= 78 ? paint("  ·  ", "track") : paint(" · ", "track");
    const approvalCmd =
      d.inbox.waiting > 0
        ? d.commands.has("approvals")
          ? paint("/aoa:approvals", "amber")
          : d.commands.has("permissions")
            ? paint("/aoa:permissions", "amber")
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
                ? "cmd"
                : "amber",
          )
        : "";
    const combinedAction = [approvalCmd, jobCmd].filter(Boolean).join("  ");
    const fullLeft = [memorySegment(false), permissionsSegment(true), recentSegment(false)].join(dot);
    if (
      !combinedAction ||
      visibleWidth(fullLeft) + visibleWidth(combinedAction) + 2 <= size
    ) {
      if (visibleWidth(fullLeft) + (combinedAction ? visibleWidth(combinedAction) + 2 : 0) <= size) {
        return [joinColumns(fullLeft, combinedAction, size)];
      }
    }
    const compactLeft = [memorySegment(true), permissionsSegment(false), recentSegment(true)].join(
      paint(" · ", "track"),
    );
    if (
      visibleWidth(compactLeft) + (combinedAction ? visibleWidth(combinedAction) + 2 : 0) <= size
    ) {
      return [joinColumns(compactLeft, combinedAction, size)];
    }
    // Split recent job onto its own line when needed so actionable commands never get truncated
    const rowA = [memorySegment(true), permissionsSegment(false)].join(paint(" · ", "track"));
    const rowB = recentSegment(false);
    return [joinColumns(rowA, approvalCmd, size), joinColumns(rowB, jobCmd, size)];
  }

  function renderAppRows(size: number) {
    if (!d.apps.length) {
      if (!compact) {
        bodyLine(paint("暂无启用的应用 · 纯本体模式（对话、身份、目标与会话正常运行）", "dim"));
      }
      return;
    }
    const showDot = inner >= 48;
    const dotW = showDot ? 2 : 0;
    const detailed = size >= 84;
    const rowsData = d.apps.map((app) => {
      const summary = typeof app.summary === "string" ? { text: app.summary } : app.summary;
      const commands = (summary.shortcuts ?? app.actions.slice(0, 2)).filter((cmd) =>
        app.actions.includes(cmd.split(" ")[0]),
      );
      const job = d.recent.find((item) => item.app === app.id);
      const badgeText = job ? `#${job.id} ${states[job.status] ?? job.status}` : "";
      const badgeTone: Tone = !job
        ? "dim"
        : job.status === "failed"
          ? "red"
          : job.status === "unknown" || job.status === "waiting"
            ? "amber"
            : job.status === "running"
              ? "mint"
              : "dim";
      const badgeBold = badgeTone === "red" || badgeTone === "amber";
      return {
        id: singleLine(app.id),
        summaryText: singleLine(summary.text),
        badgeText,
        badgeTone,
        badgeBold,
        actionText: singleLine(app.web ?? commands.map(singleLine).join("  ")),
        hasCommands: commands.length > 0,
      };
    });

    const idColW = Math.min(16, Math.max(5, ...rowsData.map((r) => visibleWidth(r.id))));
    const col1W = dotW + idColW;
    const actionColW = Math.max(0, ...rowsData.map((r) => visibleWidth(r.actionText)));
    const rawBadgeW = detailed
      ? Math.max(0, ...rowsData.map((r) => visibleWidth(r.badgeText)))
      : 0;
    const gap1 = 3;
    const gap3 = actionColW > 0 ? 3 : 0;
    const gap2WithBadge = rawBadgeW > 0 ? 3 : 0;
    const summaryRoomWithBadge = size - col1W - gap1 - gap2WithBadge - rawBadgeW - gap3 - actionColW;
    const showBadge = rawBadgeW > 0 && summaryRoomWithBadge >= 12;
    const badgeColW = showBadge ? rawBadgeW : 0;
    const gap2 = showBadge ? 3 : 0;
    const maxSummaryRoom = size - col1W - gap1 - gap2 - badgeColW - gap3 - actionColW;
    const naturalSummaryW = Math.max(0, ...rowsData.map((r) => visibleWidth(r.summaryText)));

    for (const r of rowsData) {
      const dot = showDot ? paint("● ", "mint") : "";
      const col1 = dot + paint(fit(r.id, idColW), "text", true);
      const actionStyled = r.actionText
        ? paint(fit(r.actionText, actionColW), "mint")
        : actionColW > 0
          ? " ".repeat(actionColW)
          : "";

      if (maxSummaryRoom >= 8) {
        const summaryColW = Math.min(naturalSummaryW, maxSummaryRoom);
        const col2 = paint(fit(r.summaryText, summaryColW), "muted");
        const col3 = showBadge
          ? "   " +
            (r.badgeText
              ? paint(fit(r.badgeText, badgeColW), r.badgeTone, r.badgeBold)
              : " ".repeat(badgeColW))
          : "";
        const leftPart = col1 + "   " + col2 + col3;
        if (actionColW > 0) {
          const flex = Math.max(gap3, size - visibleWidth(leftPart) - actionColW);
          bodyLine(leftPart + " ".repeat(flex) + actionStyled);
        } else {
          bodyLine(leftPart);
        }
      } else {
        const value = paint(r.summaryText, "muted");
        const act = r.actionText ? paint(r.actionText, "mint") : "";
        const canFitValue =
          visibleWidth(col1) + 2 + visibleWidth(value) + (act ? 2 + visibleWidth(act) : 0) <= size ||
          !r.hasCommands;
        const leftPart = canFitValue ? col1 + "  " + value : col1;
        bodyLine(joinColumns(leftPart, act, size));
      }
    }
  }

  // Layer 2: 智能体层（主智能体 + 功能性子智能体）的四大基石
  // Layer 3: Always-On 闭环（Timer ─▶ Inbox ─▶ Outbox / Memory · Permissions · 最近）
  const agentHeadRight = d.commands.has("agent")
    ? paint("/aoa:agent · last", "cmd")
    : paint("F2 详查", "dim");
  const loopHeadRight =
    paint(d.pulse, beatTone, d.overdue) + paint(" · F2 详查", "dim");

  if (inner >= 104) {
    if (!compact) {
      lines.push(heading("智能体层 · 四大基石", inner, agentHeadRight));
      bodyLine(renderMainPillarsStrip(bodyWidth));
      bodyLine(renderSubAgentsStrip(bodyWidth));
      lines.push(heading("Always-On 闭环 · 五大机制", inner, loopHeadRight, mechAlert));
    } else {
      bodyLine(renderMainPillarsStrip(bodyWidth));
    }
    bodyLine(renderLoopRow(bodyWidth));
    for (const row of renderGuardrailRows(bodyWidth)) bodyLine(row);
  } else if (inner >= 60) {
    if (!compact) {
      lines.push(heading("智能体层 · 四大基石", inner, agentHeadRight));
    }
    bodyLine(renderMainPillarsStrip(bodyWidth));
    if (!compact) {
      lines.push(heading("Always-On 闭环 · 五大机制", inner, loopHeadRight, mechAlert));
    }
    bodyLine(renderLoopRow(bodyWidth));
    for (const row of renderGuardrailRows(bodyWidth)) bodyLine(row);
  } else {
    // Ultra-narrow (< 60 cols, e.g. 36 cols)
    const approvalCmd =
      d.inbox.waiting > 0
        ? d.commands.has("approvals")
          ? paint("/aoa:approvals", "amber")
          : d.commands.has("permissions")
            ? paint("/aoa:permissions", "amber")
            : ""
        : "";
    if (d.inbox.waiting > 0 && approvalCmd) {
      const shortPerm = paint(`${d.inbox.waiting} 项待审批`, "amber", true);
      bodyLine(joinColumns(shortPerm, approvalCmd, bodyWidth));
    } else {
      bodyLine(permissionsSegment(false));
    }

    const outboxCmd =
      d.unread > 0 && d.commands.has("outbox") ? paint("/aoa:outbox list", "amber") : "";
    if (outboxCmd) {
      const shortOut = paint(`Outbox ${d.unread} 项未读`, "amber", true);
      const gap = bodyWidth - visibleWidth(shortOut) - visibleWidth(outboxCmd);
      bodyLine(
        gap >= 2
          ? joinColumns(shortOut, outboxCmd, bodyWidth)
          : gap === 1
            ? shortOut + " " + outboxCmd
            : joinColumns(paint(`${d.unread} 项未读`, "amber", true), outboxCmd, bodyWidth),
      );
    } else {
      bodyLine(outboxSegment(false));
    }

    if (compact) {
      const mid =
        inboxSegment(true) +
        paint(" · ", "track") +
        paint(`Timer ${d.timers.active}`, d.timers.active > 0 ? "mint" : "dim") +
        paint(" · ", "track") +
        paint(`Memory ${d.memory}`, d.memory > 0 ? "muted" : "dim");
      bodyLine(mid);
      if (recentJob) {
        const jobCmd =
          jobNeedsAttention(recentJob.status) && d.commands.has("inbox")
            ? paint(`/aoa:inbox ${recentJob.id}`, "amber")
            : "";
        const statusLabel = states[recentJob.status] ?? recentJob.status;
        const jobLabel = paint(
          `#${recentJob.id} ${statusLabel}`,
          recentJob.status === "failed"
            ? "red"
            : jobNeedsAttention(recentJob.status)
              ? "amber"
              : "dim",
          jobNeedsAttention(recentJob.status),
        );
        bodyLine(joinColumns(jobLabel, jobCmd, bodyWidth));
      }
    } else {
      bodyLine(inboxSegment(false));
      if (recentJob) {
        const jobCmd =
          jobNeedsAttention(recentJob.status) && d.commands.has("inbox")
            ? paint(`/aoa:inbox ${recentJob.id}`, "amber")
            : "";
        bodyLine(joinColumns(recentSegment(true), jobCmd, bodyWidth));
      } else {
        bodyLine(paint("最近 暂无记录", "dim"));
      }
      bodyLine(timerSegment(true) + paint(" · ", "track") + memorySegment(true));
      const subCount = subAgents.length ? ` +${subAgents.length}子` : "";
      const pillarsCompact =
        paint("主 ", "brand", true) + paint(`${shortModel(d.pillars.model)}${subCount}`, "muted");
      bodyLine(
        d.commands.has("agent")
          ? joinColumns(pillarsCompact, paint("/aoa:agent", "cmd"), bodyWidth)
          : pillarsCompact,
      );
    }
  }

  // Layer 4: 启动应用的入口（Apps & Channels）
  if (!compact || inner >= 104) {
    const channel =
      d.telegram && d.telegram !== "Telegram 已关闭" && d.telegram !== "Telegram 未配置"
        ? d.telegram.split(" · ")[0]
        : "";
    const baseTitle = "启动应用 · 应用与渠道";
    const title =
      channel && visibleWidth(baseTitle + " · " + channel) + 18 <= inner
        ? baseTitle + " · " + channel
        : baseTitle;
    const appRight = d.commands.has("app") ? paint("/aoa:app", "cmd") : "";
    lines.push(heading(title, inner, appRight));
  }
  renderAppRows(bodyWidth);
  return inset(lines, width);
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
