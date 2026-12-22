import type { DatabaseSync } from "node:sqlite";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { clean, fit } from "./cards.ts";
import { brush, type Palette } from "./theme.ts";
import type { AppSummary } from "../../runtime/capabilities.ts";
import { heartbeat, heartbeatTimeoutMs, state } from "../../runtime/heartbeat.ts";
import { goalSummary } from "../../core/goals.ts";

export type ConsoleApp = {
  id: string;
  summary: AppSummary;
  actions: readonly string[];
  web?: string;
};

export type ConsoleContext = {
  identity: string;
  agentId: string;
  session: string;
  input: string;
  model: string;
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
  const totals = { active: Number(timers.active), paused: Number(timers.paused) };
  for (const { summary } of context.apps) {
    if (typeof summary === "string" || !summary.timers) continue;
    totals.active += summary.timers.active;
    totals.paused += summary.timers.paused;
  }
  const beat = heartbeat(db);
  const elapsed = beat ? Math.max(0, Math.floor((now - beat.started) / 1000)) : 0;
  return {
    ...context,
    recent,
    inbox: {
      pending: Number(inbox.pending),
      running: Number(inbox.running),
      waiting: Number(inbox.waiting),
      unknown: Number(inbox.unknown),
    },
    timers: totals,
    overdue: beat && now - beat.beat > heartbeatTimeoutMs,
    unread: Number(unread.n),
    memory: Number(memory.n),
    goals: goalSummary(db),
    uptime: elapsed < 60 ? `${elapsed} 秒` : `${Math.floor(elapsed / 60)} 分 ${elapsed % 60} 秒`,
    pulse: beat ? `${beat.beats % 2 ? "♥" : "♡"} ${beat.beats}` : "♡ 0",
    status: beat ? state(beat, now) : "等待心跳",
  };
}

type Snapshot = ReturnType<typeof consoleSnapshot>;

type Tone = Parameters<ReturnType<typeof brush>>[1];

type BoardRow = {
  label: string;
  value: string;
  action: string;
  tone?: Tone;
  priority?: boolean;
};

type BoardPanel = { title: string; rows: [BoardRow, BoardRow] };

function singleLine(text: string) {
  return clean(text).replaceAll("\n", " ");
}

function inset(lines: string[], width: number) {
  return lines.map((s) => truncateToWidth("  " + s, width, "…"));
}

function joinColumns(left: string, right: string, width: number) {
  if (!right) return truncateToWidth(left, width, "…");
  const room = width - visibleWidth(right) - 2;
  return room > 0 ? fit(left, room) + "  " + right : truncateToWidth(left, width, "…");
}

export function renderConsoleHeader(d: Snapshot, theme: Palette, width: number) {
  const paint = brush(theme);
  const inner = Math.max(1, width - 4);
  const tone = d.overdue ? "red" : "mint";
  const name = paint(singleLine(d.identity), "text", true) + paint(" · " + d.agentId.slice(0, 8), "muted");
  const status = paint(" " + singleLine(d.status) + " ", tone, true, "live");
  const beat = paint(`心跳 ${d.pulse} · 运行 ${d.uptime}`, tone);
  const id = name + "  " + status;
  const goal = paint(d.goals, "muted");
  const links = "/aoa:goals";
  const lines =
    visibleWidth(id + beat) + 2 <= inner
      ? [joinColumns(id + (width >= 72 ? paint("  /aoa:identity", "muted") : ""), beat, inner)]
      : [id, beat];
  return inset([...lines, joinColumns(goal, paint(links, "mint"), inner)], width);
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

function panels(d: Snapshot): BoardPanel[] {
  const action = (name: string, args = "") => (d.commands.has(name) ? "/aoa:" + name + args : "");
  const { pending, running, waiting, unknown } = d.inbox;
  const job = d.recent[0];
  const recent: BoardRow = job
    ? {
        label: `#${job.id} ${states[job.status] ?? job.status}`,
        value: job.kind,
        priority: true,
        action: action("inbox", " " + job.id),
        tone: job.status === "failed" ? "red" : job.status === "unknown" ? "amber" : undefined,
      }
    : { label: "最近任务", value: "暂无记录", action: "" };
  return [
    {
      title: "任务追踪",
      rows: [
        {
          label: "Inbox",
          value: `排队 ${pending} · 执行 ${running}` + (unknown ? ` · 待核对 ${unknown}` : ""),
          action: action("inbox"),
          tone: unknown ? "amber" : running ? "mint" : undefined,
        },
        recent,
      ],
    },
    {
      title: "待处理",
      rows: [
        {
          label: "Permissions",
          value: `${waiting} 项待审批`,
          action: action("approvals") || action("permissions"),
          tone: waiting ? "amber" : undefined,
        },
        {
          label: "Outbox",
          value: `${d.unread} 项未读`,
          action: action("outbox", " list"),
          tone: d.unread ? "amber" : undefined,
        },
      ],
    },
    {
      title: "定时与记忆",
      rows: [
        {
          label: "Timer",
          value: `运行 ${d.timers.active} · 暂停 ${d.timers.paused}`,
          action: action("timer"),
        },
        { label: "Memory", value: `${d.memory} 条笔记`, action: action("memory") },
      ],
    },
  ];
}

export function renderConsoleDashboard(d: Snapshot, theme: Palette, width: number, rows: number) {
  const paint = brush(theme);
  const inner = Math.max(1, width - 4);
  const compact = rows < 24;
  const [tasks, alerts, tools] = panels(d);
  const lines: string[] = [];
  function heading(title: string, size: number, link = "", alert = false) {
    const label = paint(title, alert ? "amber" : "mint", true);
    const rest = size - visibleWidth(title) - visibleWidth(link) - 2;
    return rest >= 1
      ? label + " " + paint("─".repeat(rest), "track") + " " + paint(link, "mint")
      : fit(label, size);
  }
  function row({ label, value, action, tone, priority }: BoardRow, size: number) {
    const text = singleLine(label + " " + value);
    const body = tone
      ? paint(text, tone, true)
      : paint(singleLine(label), "text", true) + paint(" " + singleLine(value), "muted");
    const gap = size - visibleWidth(text + action);
    if (gap === 1) return body + " " + paint(action, "mint");
    if (gap >= 2 || priority) return joinColumns(body, paint(action, "mint"), size);
    if ((tone === "amber" || label === "Outbox") && visibleWidth(value + "  " + action) <= size)
      return joinColumns(paint(value, tone, true), paint(action, "mint"), size);
    return fit(body, size);
  }
  function columns(sections: BoardPanel[], sizes: number[]) {
    const divider = paint(" │ ", "track");
    lines.push(
      sections
        .map(({ title, rows }, i) =>
          heading(
            title,
            sizes[i],
            "",
            rows.some((r) => r.tone === "amber" || r.tone === "red"),
          ),
        )
        .join(divider),
    );
    for (const index of [0, 1]) {
      lines.push(
        sections.map((section, i) => fit(row(section.rows[index], sizes[i]), sizes[i])).join(divider),
      );
    }
  }

  if (inner >= 104) {
    const left = Math.ceil((inner - 6) * 0.36);
    const middle = Math.ceil((inner - 6) * 0.35);
    columns([tasks, alerts, tools], [left, middle, inner - 6 - left - middle]);
  } else if (inner >= 60) {
    const left = Math.min(Math.floor((inner - 3) / 2), inner - 35);
    const right = inner - 3 - left;
    columns([tasks, alerts], [left, right]);
    lines.push(fit(row(tools.rows[0], left), left) + paint(" │ ", "track") + row(tools.rows[1], right));
  } else {
    for (const section of [alerts, tasks, tools]) {
      if (compact && section === tools) continue;
      if (rows >= 32) lines.push(heading(section.title, inner));
      for (const item of section.rows) lines.push(row(item, inner));
    }
  }

  if (!compact || inner >= 60) {
    const channel = d.telegram && d.telegram !== "Telegram 已关闭" ? d.telegram.split(" · ")[0] : "";
    const title = channel && visibleWidth(channel) + 26 <= inner ? "应用入口 · " + channel : "应用入口";
    lines.push(heading(title, inner, "/aoa:app"));
  }
  if (!d.apps.length && !compact) lines.push(paint("暂无启用的应用", "muted"));
  const labelWidth = Math.min(16, Math.max(5, ...d.apps.map((app) => visibleWidth(app.id))));
  const detailed = inner >= 88;
  for (const app of d.apps) {
    const summary = typeof app.summary === "string" ? { text: app.summary } : app.summary;
    const commands = (summary.shortcuts ?? app.actions.slice(0, 2)).filter((cmd) =>
      app.actions.includes(cmd.split(" ")[0]),
    );
    const label = paint(fit(app.id, labelWidth), "text", true);
    const value = paint(singleLine(summary.text), "muted");
    const action = paint(app.web ?? commands.map(singleLine).join("  "), "mint", true);
    const job = d.recent.find((job) => job.app === app.id);
    let body = label;
    if (visibleWidth(label + value + action) + 4 <= inner || !commands.length) body += "  " + value;
    if (job && detailed) {
      const badge = `#${job.id} ${states[job.status] ?? job.status}`;
      const col = labelWidth + 35;
      if (visibleWidth(body) <= col && col + visibleWidth(badge + action) + 2 <= inner)
        body = fit(body, col) + paint(badge, job.status === "failed" ? "red" : "text");
    }
    lines.push(joinColumns(body, action, inner));
  }
  return inset(lines, width);
}

export function renderConsoleFooter(d: Snapshot, theme: Palette, width: number) {
  const paint = brush(theme);
  const inner = Math.max(1, width - 4);
  const destination = paint(" " + singleLine("输入 → " + d.input) + " ", "mint", true, "live");
  const session = paint(singleLine("会话 " + d.session), "text");
  const modelName = visibleWidth("主模型 " + d.model) > inner ? d.model.split("/").at(-1) : d.model;
  const model = paint(singleLine("主模型 " + modelName), "muted");
  const routing =
    visibleWidth(destination + session) + 2 <= inner
      ? [joinColumns(destination, session, inner)]
      : [fit(destination, inner), fit(session, inner)];
  const links = ["thread", "heartbeat", "agent"]
    .filter((name) => d.commands.has(name))
    .map((name) => "/aoa:" + name)
    .join("  ");
  const pulse = paint(singleLine(`${d.identity}  ${d.pulse}  ${d.status}`), d.overdue ? "red" : "mint");
  const info =
    visibleWidth(model + links + pulse) + 6 <= inner ? pulse + "    " + paint(links, "muted") : pulse;
  const details =
    visibleWidth(model + info) + 2 <= inner ? joinColumns(model, info, inner) : fit(model, inner);
  return inset([...routing, details], width);
}
