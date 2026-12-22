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

type BoardRow = {
  label: string;
  value: string;
  compactValue?: string;
  action: string;
  tone?: Tone;
  priority?: boolean;
};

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
  const being = inner >= 72 ? paint(" · 本体", "brand") : "";
  const idShort = paint(" · " + d.agentId.slice(0, 8), "muted");
  const relation =
    d.relationship && inner >= 92 ? paint("  " + singleLine(d.relationship), "text") : "";
  const version =
    d.identityVersion && inner >= 108 ? paint(" · v" + d.identityVersion.slice(0, 8), "muted") : "";
  const id = mark + being + idShort + "  " + statusPill(d, theme) + relation + version;
  const beat = paint(`心跳 ${d.pulse} · 运行 ${d.uptime}`, beatTone);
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
    const extra = paint(" · 使命: " + missionSnippet, "muted");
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

function mechanismRows(d: ConsoleSnapshot) {
  const action = (name: string, args = "") => (d.commands.has(name) ? "/aoa:" + name + args : "");
  const { pending, running, waiting, unknown } = d.inbox;
  const job = d.recent[0];
  const recent: BoardRow = job
    ? {
        label: `#${job.id} ${states[job.status] ?? job.status}`,
        value: job.kind,
        compactValue: "",
        priority: true,
        action: action("inbox", " " + job.id),
        tone: job.status === "failed" ? "red" : job.status === "unknown" ? "amber" : undefined,
      }
    : { label: "最近任务", value: "暂无记录", action: "" };

  const timerRow: BoardRow = {
    label: "Timer",
    value: `运行 ${d.timers.active} · 暂停 ${d.timers.paused}`,
    compactValue: `${d.timers.active}·${d.timers.paused}`,
    action: action("timer"),
  };
  const inboxRow: BoardRow = {
    label: "Inbox",
    value: `排队 ${pending} · 执行 ${running}` + (unknown ? ` · 待核对 ${unknown}` : ""),
    compactValue: `${pending}·${running}` + (unknown ? ` !${unknown}` : ""),
    action: action("inbox"),
    tone: unknown ? "amber" : running ? "mint" : undefined,
  };
  const outboxRow: BoardRow = {
    label: "Outbox",
    value: `${d.unread} 项未读`,
    action: action("outbox", " list"),
    tone: d.unread ? "amber" : undefined,
    priority: d.unread > 0,
  };
  const memoryRow: BoardRow = {
    label: "Memory",
    value: `${d.memory} 条笔记`,
    compactValue: `${d.memory} 条`,
    action: action("memory"),
  };
  const permsRow: BoardRow = {
    label: "Permissions",
    value: `${waiting} 项待审批`,
    action: waiting ? action("approvals") || action("permissions") : action("permissions") || action("approvals"),
    tone: waiting ? "amber" : undefined,
    priority: waiting > 0,
  };
  return { timerRow, inboxRow, outboxRow, memoryRow, permsRow, recent };
}

export function renderConsoleDashboard(d: ConsoleSnapshot, theme: Palette, width: number, rows: number) {
  const paint = brush(theme);
  const inner = Math.max(1, width - 4);
  const compact = rows < 24;
  const { timerRow, inboxRow, outboxRow, memoryRow, permsRow, recent } = mechanismRows(d);
  const subAgents = d.agents.filter((a) => a.kind === "sub");
  const lines: string[] = [];

  function heading(title: string, size: number, right = "", alert = false) {
    const label = paint("◆ " + title, alert ? "amber" : "brand", true);
    const rightStyled = right ? paint(right, "cmd") : "";
    const rest = size - visibleWidth(label) - visibleWidth(rightStyled) - (right ? 2 : 1);
    if (rest >= 2) {
      return label + " " + paint("─".repeat(rest), "track") + (right ? " " + rightStyled : "");
    }
    return right ? joinColumns(label, rightStyled, size) : fit(label, size);
  }

  function formatRow(item: BoardRow, size: number) {
    const fullText = singleLine(item.value ? item.label + " " + item.value : item.label);
    const actionText = item.action;
    const body = item.tone
      ? paint(fullText, item.tone, true)
      : paint(singleLine(item.label), "text", true) +
        (item.value ? paint(" " + singleLine(item.value), "muted") : "");
    const gap = size - visibleWidth(fullText) - visibleWidth(actionText);
    if (actionText && gap >= 2) return joinColumns(body, paint(actionText, "cmd"), size);
    if (actionText && gap === 1) return body + " " + paint(actionText, "cmd");
    if (actionText && item.compactValue !== undefined) {
      const shortText = singleLine(item.compactValue ? item.label + " " + item.compactValue : item.label);
      const shortBody = item.tone
        ? paint(shortText, item.tone, true)
        : paint(singleLine(item.label), "text", true) +
          (item.compactValue ? paint(" " + singleLine(item.compactValue), "muted") : "");
      const shortGap = size - visibleWidth(shortText) - visibleWidth(actionText);
      if (shortGap >= 2) return joinColumns(shortBody, paint(actionText, "cmd"), size);
      if (shortGap === 1) return shortBody + " " + paint(actionText, "cmd");
    }
    if (
      actionText &&
      (item.tone === "amber" || item.label === "Outbox") &&
      visibleWidth(item.value + " " + actionText) <= size
    ) {
      const valueStyled = paint(singleLine(item.value), item.tone ?? "text", true);
      const valGap = size - visibleWidth(item.value) - visibleWidth(actionText);
      return valGap >= 2
        ? joinColumns(valueStyled, paint(actionText, "cmd"), size)
        : valueStyled + " " + paint(actionText, "cmd");
    }
    if (actionText && item.priority) return joinColumns(body, paint(actionText, "cmd"), size);
    return fit(body, size);
  }

  function renderMainPillarsStrip(size: number) {
    const divider = paint(" │ ", "track");
    const items = [
      { k: "Model", v: shortModel(d.pillars.model), tone: "mint" as Tone },
      { k: "Prompt", v: singleLine(d.pillars.prompt), tone: "muted" as Tone },
      { k: "Context", v: singleLine(d.pillars.context), tone: "muted" as Tone },
      {
        k: "Tools",
        v: singleLine(d.pillars.tools),
        tone: (d.pillars.tools === "无工具" ? "muted" : "text") as Tone,
      },
    ];
    if (size >= 104) {
      const prefix = paint("主  ", "brand", true);
      const prefixW = visibleWidth(prefix);
      const avail = Math.max(20, size - prefixW - 9);
      const w0 = Math.floor(avail * 0.29);
      const w1 = Math.floor(avail * 0.25);
      const w2 = Math.floor(avail * 0.25);
      const w3 = avail - w0 - w1 - w2;
      const widths = [w0, w1, w2, w3];
      return (
        prefix +
        items
          .map((item, i) => fit(paint(item.k, "text", true) + " " + paint(item.v, item.tone), widths[i]))
          .join(divider)
      );
    }
    const subTag = subAgents.length
      ? paint(` · 子:${subAgents.map((a) => a.id).join(",")}`, "brand")
      : "";
    const summary =
      paint("主 ", "brand", true) +
      paint("Model", "text", true) +
      " " +
      paint(shortModel(d.pillars.model), "mint") +
      paint(" · ", "track") +
      paint("Prompt", "text", true) +
      " " +
      paint(singleLine(d.pillars.prompt), "muted") +
      paint(" · ", "track") +
      paint("Tools", "text", true) +
      " " +
      paint(singleLine(d.pillars.tools), "muted") +
      subTag;
    return compact && d.commands.has("agent")
      ? joinColumns(summary, paint("/aoa:agent", "cmd"), size)
      : fit(summary, size);
  }

  function renderSubAgentsStrip(size: number) {
    const prefix = paint("子  ", "brand", true);
    const body = subAgents.length
      ? subAgents
          .map(
            (a) =>
              paint(a.id, "text", true) +
              paint(`(${singleLine(a.role)})`, "muted"),
          )
          .join(paint(" · ", "track"))
      : paint("无活跃子智能体（纯本体主智能体模式）", "muted");
    const captured = d.agents.filter((a) => a.hasLastPrompt).map((a) => a.id);
    const right = d.commands.has("agent")
      ? captured.length
        ? paint(`最近 Prompt: ${captured.join(" · ")}  `, "muted") + paint("/aoa:agent last", "cmd")
        : paint("最近输入 ", "muted") + paint("/aoa:agent last", "cmd")
      : "";
    return joinColumns(prefix + body, right, size);
  }

  const mechAlert = d.inbox.waiting > 0 || d.inbox.unknown > 0 || d.unread > 0;
  const divider = paint(" │ ", "track");

  // Layer 2: 智能体层（主智能体 + 功能性子智能体）的四大基石 & Last Prompt
  // Layer 3: Always-On 常驻核心机制（Timer → Inbox → Outbox / Memory · Permissions · #recent）
  if (inner >= 104) {
    const agentLink = d.commands.has("agent") ? "/aoa:agent · /aoa:agent last · F2" : "F2 总览";
    if (!compact) {
      lines.push(heading("智能体层 · 四大基石", inner, agentLink));
      lines.push(renderMainPillarsStrip(inner));
      lines.push(renderSubAgentsStrip(inner));
      lines.push(heading("Always-On 闭环 · 五大机制 · 常驻运行", inner, `${d.pulse} · 唤醒→受理→送达`, mechAlert));
    } else {
      lines.push(renderMainPillarsStrip(inner));
    }
    const avail = inner - 6;
    const middle = Math.max(40, Math.floor(avail * 0.39));
    const right = Math.max(33, Math.floor(avail * 0.33));
    const left = Math.max(20, avail - middle - right);
    lines.push(
      [
        fit(formatRow(timerRow, left), left),
        fit(formatRow(inboxRow, middle), middle),
        fit(formatRow(outboxRow, right), right),
      ].join(divider),
    );
    lines.push(
      [
        fit(formatRow(memoryRow, left), left),
        fit(formatRow(permsRow, middle), middle),
        fit(formatRow(recent, right), right),
      ].join(divider),
    );
  } else if (inner >= 60) {
    if (!compact) {
      lines.push(heading("智能体层 · 四大基石", inner, d.commands.has("agent") ? "/aoa:agent · last" : ""));
    }
    lines.push(renderMainPillarsStrip(inner));
    if (!compact) {
      lines.push(heading("Always-On · 五大机制 · 常驻运行", inner, `${d.pulse} · 闭环`, mechAlert));
    }
    const right = inner >= 76 ? Math.max(40, Math.ceil((inner - 3) * 0.54)) : 33;
    const left = inner - 3 - right;
    lines.push(fit(formatRow(timerRow, left), left) + divider + fit(formatRow(inboxRow, right), right));
    lines.push(fit(formatRow(memoryRow, left), left) + divider + fit(formatRow(outboxRow, right), right));
    lines.push(fit(formatRow(recent, left), left) + divider + fit(formatRow(permsRow, right), right));
  } else {
    lines.push(formatRow(permsRow, inner));
    lines.push(formatRow(outboxRow, inner));
    lines.push(formatRow(inboxRow, inner));
    lines.push(formatRow(recent, inner));
    if (!compact) {
      const tm =
        paint("Timer", "text", true) +
        paint(` ${d.timers.active}·${d.timers.paused}`, "muted") +
        divider +
        paint("Memory", "text", true) +
        paint(` ${d.memory} 条`, "muted");
      lines.push(fit(tm, inner));
      const subCount = subAgents.length ? ` +${subAgents.length}子` : "";
      const pillarsCompact =
        paint("智能体", "brand", true) +
        paint(` ${shortModel(d.pillars.model)}${subCount}`, "muted");
      lines.push(
        d.commands.has("agent")
          ? joinColumns(pillarsCompact, paint("/aoa:agent", "cmd"), inner)
          : fit(pillarsCompact, inner),
      );
    } else if (d.apps.length <= 2) {
      const compactSummary =
        paint("智能体", "brand", true) +
        paint(` · Timer ${d.timers.active} · Memory ${d.memory}`, "muted");
      lines.push(fit(compactSummary, inner));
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
    lines.push(heading(title, inner, d.commands.has("app") ? "/aoa:app" : ""));
  }
  if (!d.apps.length && !compact) {
    lines.push(paint("暂无启用的应用 · 纯本体模式（对话、身份、目标与会话正常运行）", "muted"));
  }
  const labelWidth = Math.min(16, Math.max(5, ...d.apps.map((app) => visibleWidth(app.id))));
  const detailed = inner >= 88;
  for (const app of d.apps) {
    const summary = typeof app.summary === "string" ? { text: app.summary } : app.summary;
    const commands = (summary.shortcuts ?? app.actions.slice(0, 2)).filter((cmd) =>
      app.actions.includes(cmd.split(" ")[0]),
    );
    const dot = inner >= 48 ? paint("● ", "mint") : "";
    const label = dot + paint(fit(app.id, labelWidth), "text", true);
    const value = paint(singleLine(summary.text), "muted");
    const action = paint(app.web ?? commands.map(singleLine).join("  "), "mint", true);
    const job = d.recent.find((item) => item.app === app.id);
    let body = label;
    if (visibleWidth(label + value + action) + 4 <= inner || !commands.length) body += "  " + value;
    if (job && detailed) {
      const badge = `#${job.id} ${states[job.status] ?? job.status}`;
      const col = labelWidth + 36;
      if (visibleWidth(body) <= col && col + visibleWidth(badge + action) + 2 <= inner) {
        body =
          fit(body, col) +
          paint(badge, job.status === "failed" ? "red" : job.status === "unknown" ? "amber" : "text");
      }
    }
    lines.push(joinColumns(body, action, inner));
  }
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
  const session = paint(singleLine("会话 " + d.session), "text");
  const modelName = visibleWidth("主模型 " + d.model) > inner ? shortModel(d.model) : d.model;
  const model = paint(singleLine("主模型 " + modelName), "muted");
  const routing =
    visibleWidth(destination + session) + 2 <= inner
      ? [joinColumns(destination, session, inner)]
      : [fit(destination, inner), fit(session, inner)];
  const links = ["thread", "goals", "agent", "app"]
    .filter((name) => d.commands.has(name))
    .map((name) => "/aoa:" + name)
    .join("  ");
  const shortcut = inner >= 108 ? "   F2 总览" : "";
  const pulse = paint(singleLine(`${d.identity}  ${d.pulse}  ${d.status}`), d.overdue ? "red" : "mint");
  const info =
    visibleWidth(model + links + pulse + shortcut) + 6 <= inner
      ? pulse + "    " + paint(links, "cmd") + paint(shortcut, "muted")
      : pulse;
  const details =
    visibleWidth(model + info) + 2 <= inner ? joinColumns(model, info, inner) : fit(model, inner);
  return inset([...routing, details], width);
}
