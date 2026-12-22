import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, visibleWidth } from "@earendil-works/pi-tui";
import { clean, fit } from "./cards.ts";
import type { ConsoleSnapshot } from "./console.ts";
import { brush, modalTones, paintPanelLine, panelBg, pill, type Palette } from "./theme.ts";

export type InspectorAction =
  | { kind: "run"; command: string; args?: string }
  | { kind: "prefill"; text: string };

export type InspectorItem = {
  label: string;
  detail: string;
  action: InspectorAction;
  alert?: boolean;
};

export type InspectorData = {
  snapshot: ConsoleSnapshot;
  relationship?: string;
  mission?: string;
  principles?: readonly string[];
  hasWorker?: boolean;
  entries: readonly { id: string; available: boolean; active: boolean }[];
};

const tabs = [
  { key: "1", title: "本体个体" },
  { key: "2", title: "智能体与基石" },
  { key: "3", title: "常驻机制" },
  { key: "4", title: "应用入口" },
] as const;

export function buildInspectorTab(data: InspectorData, tab: number): {
  summary: { label: string; value: string; alert?: boolean }[];
  items: InspectorItem[];
} {
  const { snapshot: d } = data;
  if (tab === 0) {
    const relation = data.relationship ?? d.relationship;
    return {
      summary: [
        {
          label: "个体身份",
          value: `${d.identity} · ${d.agentId.slice(0, 8)} · v${(d.identityVersion ?? "—").slice(0, 8)}`,
        },
        ...(relation ? [{ label: "关系定位", value: relation }] : []),
        { label: "运行活性", value: `${d.status} · 心跳 ${d.pulse} · 运行 ${d.uptime}`, alert: d.overdue },
        { label: "目标授权", value: `${d.goals}${d.activeGrants ? ` · 有效授权 ${d.activeGrants} 项` : ""}` },
        ...(data.mission ? [{ label: "使命", value: data.mission }] : []),
        ...(data.principles?.length
          ? [{ label: "原则", value: `${data.principles.length} 条生效准则（查看 /aoa:identity）` }]
          : []),
      ],
      items: [
        { label: "查看完整本体档案与原则", detail: "/aoa:identity", action: { kind: "run", command: "identity" } },
        { label: "查看长期目标与授权", detail: "/aoa:goals", action: { kind: "run", command: "goals" } },
        { label: "新建长期目标…", detail: "预填 /aoa:goals new ", action: { kind: "prefill", text: "/aoa:goals new " } },
        { label: "查看目标与试验历史", detail: "/aoa:goals history", action: { kind: "run", command: "goals", args: "history" } },
        { label: "查看心跳快照", detail: "/aoa:heartbeat", action: { kind: "run", command: "heartbeat" } },
      ],
    };
  }
  if (tab === 1) {
    const mainAgent = d.agents.find((a) => a.kind === "main");
    const subAgents = d.agents.filter((a) => a.kind === "sub");
    const mainLastTag = mainAgent?.hasLastPrompt ? ` · 最近 #${mainAgent.lastCallId}` : " · 尚无调用";
    const summary: { label: string; value: string; alert?: boolean }[] = [
      { label: "主智能体", value: `${d.pillars.model} · ${d.pillars.tools}${mainLastTag}` },
      { label: "Prompt/Ctx", value: `${d.pillars.prompt} · ${d.pillars.context}` },
      ...(subAgents.length
        ? subAgents.map((sub) => ({
            label: `子 · ${sub.id}`,
            value: `${sub.title} (${sub.role}) · ${sub.model}${sub.hasLastPrompt ? ` · #${sub.lastCallId}` : ""}`,
          }))
        : [{ label: "子智能体", value: "无活跃子智能体（纯本体模式）" }]),
    ];
    const items: InspectorItem[] = [
      {
        label: "主智能体 · 查看最近 Prompt (User + System)",
        detail: "/aoa:agent main last",
        action: { kind: "run", command: "agent", args: "main last" },
      },
      {
        label: "主智能体 · 四大基石总览",
        detail: "/aoa:agent main",
        action: { kind: "run", command: "agent", args: "main" },
      },
      {
        label: "主智能体 · 模型 / 提示词 / 上下文 / 工具",
        detail: "/aoa:agent main prompt",
        action: { kind: "run", command: "agent", args: "main prompt" },
      },
      ...subAgents.flatMap((sub) => [
        {
          label: `${sub.title} (${sub.id}) · 最近 Prompt (User + System)`,
          detail: `/aoa:agent ${sub.id} last`,
          action: { kind: "run" as const, command: "agent", args: `${sub.id} last` },
        },
        {
          label: `${sub.title} (${sub.id}) · 四大基石`,
          detail: `/aoa:agent ${sub.id}`,
          action: { kind: "run" as const, command: "agent", args: sub.id },
        },
      ]),
      ...(subAgents.length === 0 && data.hasWorker
        ? [
            {
              label: "子智能体 · 最近 Prompt",
              detail: "/aoa:agent worker last",
              action: { kind: "run" as const, command: "agent", args: "worker last" },
            },
            {
              label: "子智能体 · 四大基石",
              detail: "/aoa:agent worker",
              action: { kind: "run" as const, command: "agent", args: "worker" },
            },
          ]
        : []),
      {
        label: "全部智能体 · 最近 Prompt 汇总",
        detail: "/aoa:agent last",
        action: { kind: "run", command: "agent", args: "last" },
      },
      {
        label: "调用审计 · 主会话历史记录",
        detail: "/aoa:inbox main",
        action: { kind: "run", command: "inbox", args: "main" },
      },
    ];
    return { summary, items };
  }
  if (tab === 2) {
    const items: InspectorItem[] = [];
    if (d.inbox.waiting > 0) {
      items.push({
        label: `核对待审批操作 (${d.inbox.waiting} 项)`,
        detail: "/aoa:approvals",
        action: { kind: "run", command: "approvals" },
        alert: true,
      });
    }
    if (d.unread > 0) {
      items.push({
        label: `预览未读输出 (${d.unread} 项)`,
        detail: "/aoa:outbox list",
        action: { kind: "run", command: "outbox", args: "list" },
        alert: true,
      });
    }
    items.push(
      { label: "Timer · 定时唤醒计划", detail: "/aoa:timer", action: { kind: "run", command: "timer" } },
      { label: "Inbox · 任务队列与追踪", detail: "/aoa:inbox", action: { kind: "run", command: "inbox" } },
      { label: "Outbox · 打开下一项主动投递", detail: "/aoa:outbox", action: { kind: "run", command: "outbox" } },
      { label: "Memory · 查看长期记忆", detail: "/aoa:memory", action: { kind: "run", command: "memory" } },
      { label: "Permissions · 查看工具权限边界", detail: "/aoa:permissions", action: { kind: "run", command: "permissions" } },
      { label: "Approvals · 查看审批列表", detail: "/aoa:approvals", action: { kind: "run", command: "approvals" } },
      ...(d.commands.has("thread")
        ? [{ label: "Thread · 管理聊天会话", detail: "/aoa:thread", action: { kind: "run" as const, command: "thread" } }]
        : []),
    );
    return {
      summary: [
        { label: "Heartbeat", value: `${d.status} · ${d.pulse} · 运行 ${d.uptime}`, alert: d.overdue },
        { label: "Timer", value: `运行 ${d.timers.active} · 暂停 ${d.timers.paused}` },
        {
          label: "Inbox",
          value: `排队 ${d.inbox.pending} · 执行 ${d.inbox.running}${d.inbox.unknown ? ` · 待核对 ${d.inbox.unknown}` : ""}`,
          alert: d.inbox.unknown > 0,
        },
        { label: "Outbox", value: `${d.unread} 项未读`, alert: d.unread > 0 },
        { label: "Memory", value: `${d.memory} 条笔记` },
        { label: "Permissions", value: `${d.inbox.waiting} 项待审批`, alert: d.inbox.waiting > 0 },
      ],
      items,
    };
  }
  const appItems: InspectorItem[] = [];
  for (const app of d.apps) {
    if (app.web && d.commands.has(app.id)) {
      appItems.push({
        label: `启动 ${app.id} 网页界面`,
        detail: `/aoa:${app.id} open`,
        action: { kind: "run", command: app.id, args: "open" },
      });
    }
    if (d.commands.has(app.id)) {
      appItems.push({
        label: `查看 ${app.id} 状态统计`,
        detail: `/aoa:${app.id}`,
        action: { kind: "run", command: app.id },
      });
    }
  }
  appItems.push({
    label: "查看全部应用与渠道状态",
    detail: "/aoa:app",
    action: { kind: "run", command: "app" },
  });
  return {
    summary: [
      { label: "外部渠道", value: d.telegram ?? "Telegram 已关闭" },
      ...data.entries.map((entry) => {
        const live = d.apps.find((a) => a.id === entry.id);
        const text = live
          ? typeof live.summary === "string"
            ? live.summary
            : live.summary.text
          : !entry.available
            ? "未安装"
            : "已停用（数据保留）";
        return {
          label: entry.id,
          value: `${entry.active ? "● 已启用" : entry.available ? "○ 已停用" : "✕ 未安装"} · ${text}`,
        };
      }),
    ],
    items: appItems,
  };
}

export function renderInspector(
  data: InspectorData,
  tab: number,
  selected: number,
  theme: Palette,
  width: number,
  maxHeight = 24,
) {
  const boxWidth = Math.max(0, width);
  if (boxWidth === 0) return [];
  const paint = brush(theme);
  const bg = panelBg(theme, modalTones.bg);
  const headerBg = panelBg(theme, modalTones.headerBg);
  const selectBg = panelBg(theme, modalTones.selectBg);
  const framePad = boxWidth >= 30 ? " " : "";
  const inner = Math.max(1, boxWidth - 4 - framePad.length * 2);
  const border = (s: string) => paint(s, modalTones.border);
  const divider = (s: string) => paint(s, modalTones.divider);
  const lines: string[] = [];
  const paintFull = (text: string) => paintPanelLine(bg, text, boxWidth);
  const bandLine = (rowBg: string, body: string) => {
    const paddedBody = " " + fit(body, inner) + " ";
    if (!rowBg || rowBg === bg) {
      return paintFull(framePad + border("│") + paddedBody + border("│") + framePad);
    }
    return (
      paintPanelLine(bg, framePad + border("│"), framePad.length + 1) +
      paintPanelLine(rowBg, paddedBody, inner + 2) +
      paintPanelLine(bg, border("│") + framePad, 1 + framePad.length)
    );
  };
  const dividerLine = () =>
    paintFull(framePad + border("├") + divider("─".repeat(inner + 2)) + border("┤") + framePad);

  lines.push(paintFull(framePad + border("╭" + "─".repeat(inner + 2) + "╮") + framePad));

  const title = paint(`◆ ${clean(data.snapshot.identity)} · 控制台总览`, "brand", true);
  const hint = paint("1-4 切页 · ↑↓ 选择 · Enter 执行 · Esc 关闭", "muted");
  const gap = inner - visibleWidth(title) - visibleWidth(hint);
  lines.push(bandLine(headerBg, gap >= 2 ? title + " ".repeat(gap) + hint : title));

  const tabBar = tabs
    .map((t, i) =>
      i === tab
        ? pill(theme, `${t.key} ${t.title}`, "brand", modalTones.activeTabBg)
        : paint(` ${t.key} ${t.title} `, "muted"),
    )
    .join(" ");
  lines.push(bandLine(headerBg, tabBar));
  lines.push(dividerLine());

  const view = buildInspectorTab(data, tab);
  for (const row of view.summary) {
    const k = paint(fit(row.label, 12), "brand", true);
    const v = paint(clean(row.value), row.alert ? "amber" : "text", !!row.alert);
    lines.push(bandLine(bg, `${k}  ${v}`));
  }
  lines.push(dividerLine());

  const room = Math.max(3, maxHeight - lines.length - 2);
  const clamped = Math.max(0, Math.min(selected, Math.max(0, view.items.length - 1)));
  const start = Math.max(0, Math.min(clamped - room + 1, Math.max(0, view.items.length - room)));
  const visible = view.items.slice(start, start + room);
  for (const [offset, item] of visible.entries()) {
    const active = start + offset === clamped;
    const prefix = active ? paint("▸ ", "mint", true) : "  ";
    const label = active
      ? paint(clean(item.label), item.alert ? "amber" : "mint", true)
      : paint(clean(item.label), item.alert ? "amber" : "text", !!item.alert);
    const detail = paint(clean(item.detail), active ? "brand" : "cmd", active);
    const space = inner - visibleWidth(prefix + label) - visibleWidth(detail);
    lines.push(bandLine(active ? selectBg : bg, space >= 2 ? prefix + label + " ".repeat(space) + detail : prefix + label));
  }
  lines.push(paintFull(framePad + border("╰" + "─".repeat(inner + 2) + "╯") + framePad));
  return lines;
}

export async function openInspector(
  ctx: ExtensionContext,
  getData: () => InspectorData,
): Promise<InspectorAction | undefined> {
  if (typeof ctx.ui.custom !== "function") return undefined;
  return ctx.ui.custom<InspectorAction | undefined>(
    (tui, theme, _kb, done) => {
      let tab = 0;
      let selected = 0;
      return {
        render(width) {
          return renderInspector(getData(), tab, selected, theme, width, Math.max(14, tui.terminal.rows - 4));
        },
        handleInput(input) {
          if (matchesKey(input, "escape") || matchesKey(input, "ctrl+c") || input === "q") {
            done(undefined);
            return;
          }
          if (input >= "1" && input <= "4") {
            tab = Number(input) - 1;
            selected = 0;
          } else if (matchesKey(input, "tab") || matchesKey(input, "right") || input === "l") {
            tab = (tab + 1) % tabs.length;
            selected = 0;
          } else if (matchesKey(input, "left") || input === "h") {
            tab = (tab + tabs.length - 1) % tabs.length;
            selected = 0;
          } else if (matchesKey(input, "up") || input === "k") {
            selected = Math.max(0, selected - 1);
          } else if (matchesKey(input, "down") || input === "j") {
            const count = buildInspectorTab(getData(), tab).items.length;
            selected = Math.min(Math.max(0, count - 1), selected + 1);
          } else if (matchesKey(input, "enter") || input === "\r" || input === "\n") {
            const items = buildInspectorTab(getData(), tab).items;
            const pick = items[Math.max(0, Math.min(selected, items.length - 1))];
            done(pick?.action);
            return;
          }
          tui.requestRender();
        },
        invalidate() {},
      };
    },
    {
      overlay: true,
      overlayOptions: {
        anchor: "center",
        width: "86%",
        minWidth: 60,
        maxHeight: "86%",
        margin: 1,
      },
    },
  );
}
