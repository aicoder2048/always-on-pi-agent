import type { Identity } from "../../core/identity.ts";
import type { LastPromptRecord } from "../../runtime/calls.ts";
import type { Card, CardTone, Row } from "./cards.ts";
import type { ConsoleApp } from "./console.ts";
import { appName } from "../../runtime/registry.ts";

export function parseIdentitySections(document: string): { heading: string; body: string }[] {
  const parts = document.trim().split(/^##[ \t]+/m).slice(1);
  return parts
    .map((section) => {
      const [heading, ...rest] = section.split(/\r?\n/);
      const body = rest
        .map((line) => line.trim())
        .filter(Boolean)
        .join("\n");
      return { heading: heading.trim(), body };
    })
    .filter((item) => item.heading && item.body);
}

export function extractRelationship(document: string): { short: string; full?: string } {
  const sections = parseIdentitySections(document);
  const section = sections.find((s) => /^(?:我和.+|关系与分工)$/.test(s.heading));
  if (!section) return { short: "持续个体" };
  const firstSentence = section.body.split(/[。\r\n]/)[0]?.trim() ?? "";
  if (section.body.includes("爸爸的孩子")) {
    return { short: "爸爸的孩子", full: firstSentence || section.body };
  }
  if (section.body.includes("创造者") && section.body.includes("监护人")) {
    return { short: "持续个体 · 监护边界", full: firstSentence || section.body };
  }
  const compact = firstSentence.length > 14 ? firstSentence.slice(0, 14) + "…" : firstSentence;
  return { short: compact || "持续个体", full: firstSentence || section.body };
}

export function extractMission(document: string): string | undefined {
  const sections = parseIdentitySections(document);
  return sections.find((s) => s.heading === "使命")?.body.split(/\r?\n/)[0]?.trim() || undefined;
}

export function identityCard(params: {
  identity: Identity;
  lastBeat: string;
  goals: string;
  nickname?: string;
  activeGrants: number;
}): Card {
  const { identity, lastBeat, goals, nickname, activeGrants } = params;
  const registered = `${identity.origin === "created" ? "新建" : "V1 首次登记"} · ${new Date(identity.registeredAt).toLocaleString("zh-CN")}`;
  const sections = parseIdentitySections(identity.document);
  const relation = extractRelationship(identity.document);
  const rows: Row[] = [
    { label: "身份编号", text: identity.agentId, tone: "brand" },
    { label: "个体关系", text: relation.full ?? relation.short, tone: "accent" },
    { label: "登记方式", text: registered },
    { label: "运行活性", text: `上次心跳 ${lastBeat} · 身份版本 ${identity.version}` },
    ...(nickname ? [{ label: "当前昵称", text: nickname, tone: "accent" as const }] : []),
    {
      label: "目标与授权",
      text: activeGrants > 0 ? `${goals} · 有效授权 ${activeGrants} 项` : goals,
      tone: activeGrants > 0 ? "success" : undefined,
    },
  ];
  if (sections.length) {
    rows.push({ divider: true, label: "身份文档 · context/identity.md", text: "" });
    for (const section of sections) {
      rows.push({ label: section.heading, text: section.body });
    }
  } else {
    rows.push({ label: "身份文档", text: identity.document });
  }
  return {
    title: `本体身份 · ${identity.name}`,
    subtitle: "智能体个体（Individual）· 连续身份、关系、原则与成长",
    badge: `v${identity.version}`,
    badgeTone: "brand",
    collapsible: true,
    rows,
    hint: "/aoa:goals 管理目标与授权    编辑 context/identity.md 重启后生效",
  };
}

function splitParagraphs(text: string): string[] {
  const cleanText = text.trim();
  if (!cleanText) return [];
  const blocks = cleanText
    .split(/\r?\n\s*\r?\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  return blocks.length > 1
    ? blocks
    : cleanText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
}

export function lastPromptCard(
  agentId: string,
  title: string,
  record: LastPromptRecord | undefined,
): Card {
  if (!record) {
    return {
      title: `最近 Prompt · ${title}`,
      badge: "尚无调用",
      badgeTone: "muted",
      rows: [
        {
          label: "状态",
          text: "该角色尚未产生真实模型调用；下次发给模型后将自动记录用户提示词与系统提示词。",
          tone: "muted",
        },
        ...(agentId !== "planner"
          ? [
              {
                label: "静态配置",
                text: `可先用 /aoa:agent ${agentId} prompt 查看下次调用的系统提示词。`,
              },
            ]
          : []),
      ],
      hint: `/aoa:agent last 查看全部角色最近 Prompt    /aoa:agent ${agentId === "planner" ? "main" : agentId} 查看四大基石`,
    };
  }
  const time = new Date(record.started).toLocaleString("zh-CN");
  const userParagraphs = splitParagraphs(record.user_prompt);
  const sysParagraphs = splitParagraphs(record.system_prompt);
  const versions = [
    `系统 ${record.system_version}`,
    record.prompt_version ? `用户输入 ${record.prompt_version}` : "",
    record.identity_version ? `身份 ${record.identity_version}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const rows: Row[] = [
    { label: "模型", text: record.model, tone: "accent" },
    { label: "上下文", text: record.context },
    { label: "工具", text: record.tools || "无" },
    { label: "版本", text: versions, tone: "muted" },
    { divider: true, label: "用户提示词（发给模型的实际输入）", text: "" },
    ...(userParagraphs.length
      ? userParagraphs.map((text, i) => ({
          label: String(i + 1).padStart(2, "0"),
          text,
          tone: i === 0 ? ("brand" as const) : undefined,
        }))
      : [{ label: "输入", text: "（本次调用未附带单独用户提示词）", tone: "muted" as const }]),
    { divider: true, label: "系统提示词（实际生效版本）", text: "" },
    ...(sysParagraphs.length
      ? sysParagraphs.map((text, i) => ({
          label: String(i + 1).padStart(2, "0"),
          text,
        }))
      : [{ label: "系统", text: "（空）", tone: "muted" as const }]),
  ];
  return {
    title: `最近 Prompt · ${title}`,
    subtitle: `调用 #${record.call_id} · 引用 ${record.ref} · ${time}`,
    badge: `调用 #${record.call_id}`,
    badgeTone: "brand",
    collapsible: true,
    rows,
    hint: `/aoa:agent ${agentId === "planner" ? "main" : agentId} 查看下次配置    /aoa:agent last 汇总全部角色`,
  };
}

export function lastPromptsDigestCard(
  records: readonly LastPromptRecord[],
  activeRoles: readonly string[],
  roleTitles: Readonly<Record<string, string>>,
): Card {
  const byKey = new Map(records.map((r) => [r.agent_key, r]));
  const orderedKeys = Array.from(new Set([...activeRoles, ...records.map((r) => r.agent_key)]));
  const rows: Row[] = orderedKeys.map((key) => {
    const rec = byKey.get(key);
    const title = roleTitles[key] ?? key;
    if (!rec) {
      return {
        label: key,
        text: `${title} · 尚无模型调用记录`,
        tone: "muted",
      };
    }
    const time = new Date(rec.started).toLocaleTimeString("zh-CN", { hour12: false });
    const firstLine = rec.user_prompt.trim().split(/\r?\n/)[0] ?? "";
    const preview = firstLine
      ? firstLine.length > 48
        ? firstLine.slice(0, 48) + "…"
        : firstLine
      : "（无用户输入文本）";
    return {
      label: key,
      text: `#${rec.call_id} · ${time} · ${rec.model} · 「${preview}」`,
      tone: key === "main" ? "brand" : "accent",
      detail: `/aoa:agent ${key} last 查看用户+系统提示词全文`,
    };
  });
  return {
    title: "最近 Prompt · 全部智能体汇总",
    subtitle: "最近一次真实发给模型的输入（User Prompt + System Prompt）",
    badge: `${records.length} 个角色有记录`,
    badgeTone: records.length ? "success" : "muted",
    rows: rows.length ? rows : [{ label: "记录", text: "尚无真实模型调用记录。", tone: "muted" }],
    hint: "/aoa:agent <角色> last 查看完整用户提示词与系统提示词",
  };
}

function goalTone(line: string): CardTone | undefined {
  if (line.includes("进行中") || line.includes("有效") || line.includes("规划剩余")) return "success";
  if (line.includes("待采纳") || line.includes("待核对") || line.includes("等待启用") || line.includes("取消将永久"))
    return "warning";
  if (line.includes("已取消") || line.includes("已拒绝") || line.includes("已撤回") || line.includes("已到期"))
    return "error";
  if (line.includes("已暂停") || line.includes("已结束")) return "muted";
  return undefined;
}

export function formatGoalsCard(raw: string, args: string): Card {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const trimmed = args.trim();
  const isHistory = /^history\b/i.test(trimmed);
  const singleRef = /^(?:G\d+|new\b|pause\b|resume\b|accept\b|reject\b|cancel\b|grant\b|revoke\b)/i.test(trimmed);

  if (isHistory) {
    return {
      title: "目标与试验历史",
      badge: trimmed.slice(7).trim() || "最近记录",
      badgeTone: "brand",
      rows: lines.map((line, index) => {
        const match = /^(G\d+|E\d+)\s*·\s*(.+)$/.exec(line);
        if (match) return { label: match[1], text: match[2], tone: goalTone(match[2]) };
        return { label: String(index + 1).padStart(2, "0"), text: line, tone: goalTone(line) };
      }),
      hint: "/aoa:goals 查看全部目标    /aoa:goals G1 查看单项详情",
    };
  }

  if (!trimmed) {
    const summary = lines[0]?.startsWith("长期目标") ? lines[0] : undefined;
    const body = summary ? lines.slice(1) : lines;
    const usageLines = body.filter((line) => line.startsWith("/aoa:goals"));
    const goalLines = body.filter((line) => !line.startsWith("/aoa:goals"));
    const coreGoals = goalLines.filter((line) => !line.includes("父目标"));
    const childTrials = goalLines.filter((line) => line.includes("父目标"));
    const rows: Row[] = [];
    if (coreGoals.length) {
      if (childTrials.length) rows.push({ divider: true, label: "本体长期目标", text: "" });
      for (const line of coreGoals) {
        const match = /^(G\d+)\s*·\s*(.+)$/.exec(line);
        rows.push(match ? { label: match[1], text: match[2], tone: goalTone(match[2]) } : { text: line, tone: goalTone(line) });
      }
    }
    if (childTrials.length) {
      rows.push({ divider: true, label: "应用自主试验", text: "" });
      for (const line of childTrials) {
        const match = /^(G\d+)\s*·\s*(.+)$/.exec(line);
        rows.push(
          match
            ? { label: "└ " + match[1], text: match[2], tone: goalTone(match[2]) }
            : { text: line, tone: goalTone(line) },
        );
      }
    }
    if (!rows.length) {
      rows.push({ label: "目标", text: "暂无目标。用 /aoa:goals new <目标> 创建长期目标。", tone: "muted" });
    }
    return {
      title: "长期目标与授权",
      badge: summary,
      badgeTone: "brand",
      rows,
      hint: usageLines.join("    ") || "/aoa:goals new 目标    /aoa:goals G1    /aoa:goals history",
    };
  }

  if (lines.length === 1 && !/^G\d+\s*·/.test(lines[0])) {
    return {
      title: "目标与授权",
      rows: [{ text: lines[0], tone: goalTone(lines[0]) ?? "accent" }],
      hint: "/aoa:goals 查看全部目标",
    };
  }

  const headerGoal = /^(G\d+)\s*·\s*(.+)$/.exec(lines[0] ?? "");
  const coreRows: Row[] = [];
  const grantRows: Row[] = [];
  const eventRows: Row[] = [];
  for (const [index, line] of lines.entries()) {
    const match = /^(G\d+)\s*·\s*(.+)$/.exec(line);
    if (match) {
      if (index === 0) coreRows.push({ label: match[1], text: match[2], tone: goalTone(match[2]) });
      else eventRows.push({ label: "└ " + match[1], text: match[2], tone: goalTone(match[2]) });
    } else if (/^\d{4}\//.test(line)) {
      eventRows.push({ label: "记录", text: line, tone: "muted" });
    } else if (/^[A-Z][a-z]+\./.test(line) || line.includes("规划剩余") || line.includes("授权")) {
      grantRows.push({ label: "授权", text: line, tone: goalTone(line) ?? "accent" });
    } else {
      coreRows.push({ label: index === 1 ? "说明" : "详情", text: line, tone: goalTone(line) });
    }
  }
  const rows: Row[] = [...coreRows];
  if (grantRows.length) {
    rows.push({ divider: true, label: "应用授权边界", text: "" }, ...grantRows);
  }
  if (eventRows.length) {
    rows.push({ divider: true, label: "子目标与变更记录", text: "" }, ...eventRows);
  }
  return {
    title: headerGoal ? `目标详情 · ${headerGoal[1]}` : singleRef ? "目标与授权" : "目标命令用法",
    badge: headerGoal ? undefined : trimmed.split(/\s+/)[0],
    badgeTone: "brand",
    rows,
    hint: "/aoa:goals pause|resume|cancel G1    /aoa:goals grant|revoke G1 应用    /aoa:goals history",
  };
}

export type InboxJobRow = {
  id: number;
  kind: string;
  origin: string;
  status: string;
  attempts: number;
  error: string | null;
  pending_action?: string | null;
  unread?: number;
};

const inboxStatusMeta: Record<string, { badge: string; tone?: CardTone }> = {
  pending: { badge: "○ 排队中", tone: "brand" },
  running: { badge: "● 执行中", tone: "success" },
  waiting: { badge: "◐ 待审批", tone: "warning" },
  unknown: { badge: "⚠ 待核对", tone: "warning" },
  done: { badge: "✓ 已完成", tone: "muted" },
  failed: { badge: "✕ 失败", tone: "error" },
  denied: { badge: "✕ 已拒绝", tone: "muted" },
  cancelled: { badge: "✕ 已取消", tone: "muted" },
};

export const jobStatus = (status: string) => inboxStatusMeta[status]?.badge ?? status;

/** 待审批的动作写成一行。内容不是结构化时原样显示。 */
function actionText(action: string) {
  try {
    const { tool, input } = JSON.parse(action) as { tool?: string; input?: unknown };
    return tool ? `${tool}  ${JSON.stringify(input ?? {})}` : action;
  } catch {
    return action;
  }
}

/** 还没有结果的任务，只显示状态和能做的事。 */
export function jobCard(job: InboxJobRow, title: string): Card {
  const open = ["pending", "running"].includes(job.status);
  return {
    title: `任务 #${job.id} · ${title}`,
    rows: [
      { label: "状态", text: `${jobStatus(job.status)} · ${job.origin}`, tone: inboxStatusMeta[job.status]?.tone },
      ...(job.error ? [{ label: "原因", text: String(job.error), tone: "warning" as const }] : []),
    ],
    hint: [
      open && `/aoa:inbox ${job.id} stop 停止`,
      job.status === "unknown" && `/aoa:inbox resolve ${job.id} confirm 核对后结束`,
      `/aoa:inbox ${job.id} log 看模型调用`,
    ]
      .filter(Boolean)
      .join("    "),
  };
}

export function inboxListCard(jobs: InboxJobRow[]): Card {
  return {
    title: "Inbox · 任务追踪",
    badge: `${jobs.length} 项`,
    badgeTone: "brand",
    rows: jobs.map((job) => {
      const meta = inboxStatusMeta[job.status] ?? { badge: job.status };
      return {
        label: `#${job.id}`,
        text: `${meta.badge} · ${job.origin} · ${job.kind} · ${job.status} · ${job.attempts} 次${job.unread ? " · 未读" : ""}`,
        tone: job.unread ? "accent" : meta.tone,
        detail:
          job.status === "waiting" && job.pending_action
            ? actionText(job.pending_action)
            : job.status === "unknown" && job.error
              ? String(job.error)
              : undefined,
      };
    }),
    hint: "/aoa:inbox 任务号 看结果    任务号后加 stop 停止、approve 批准、deny 拒绝、log 看模型调用",
  };
}

export function callAuditCard(args: string, raw: string): Card {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length <= 1) {
    return {
      title: `Inbox · 回查 ${args}`,
      rows: [{ text: raw, tone: raw.startsWith("用法") ? "muted" : "warning" }],
      hint: "/aoa:inbox 查看最近任务    /aoa:inbox main 回查主会话",
    };
  }
  const rows: Row[] = [];
  for (const line of lines) {
    if (line.startsWith("调用 ")) {
      rows.push({ divider: true, label: line, text: "", tone: "brand" });
    } else if (line.startsWith("系统提示词 ")) {
      rows.push({ label: "Prompt", text: line });
    } else if (line.startsWith("上下文 ")) {
      rows.push({ label: "Context", text: line });
    } else if (line.startsWith("工具 ")) {
      rows.push({ label: "Tools", text: line, tone: "accent" });
    } else if (line.startsWith("#")) {
      rows.push({ label: "任务", text: line, tone: "brand" });
    } else if (line.startsWith("会话 ") || line.startsWith("Outbox")) {
      rows.push({ label: "投递", text: line, tone: "muted" });
    } else {
      rows.push({ label: "记录", text: line });
    }
  }
  return {
    title: `调用回查 · ${args}`,
    badge: "实际四大基石",
    badgeTone: "brand",
    rows,
    hint: "对照下次配置用 /aoa:agent main 或 /aoa:agent <子智能体>",
  };
}

export function appHubCard(params: {
  agentName: string;
  telegram: string;
  entries: readonly { id: string; available: boolean; active: boolean; failure?: string }[];
  views: ReadonlyMap<string, ConsoleApp>;
}): Card {
  const { agentName, telegram, entries, views } = params;
  const activeCount = entries.filter((e) => e.active && !e.failure).length;
  const tgOn =
    telegram !== "Telegram 已关闭" &&
    telegram !== "Telegram 未配置" &&
    !telegram.includes("未启动");
  const rows: Row[] = [
    { label: agentName, text: "本体对话 · 身份 · 目标 · 多会话 · 心跳", tone: "brand" },
    { label: "渠道", text: telegram, tone: tgOn ? "success" : "muted" },
    { divider: true, label: "已登记应用", text: "" },
    ...entries.map(({ id, available, active, failure }): Row => {
      const app = views.get(id);
      const label = appName(id);
      if (failure) return { label, text: "✕ 启动失败 · 数据未动", tone: "error", detail: failure };
      const text = !available
        ? "✕ 不可用 · 未安装"
        : active
          ? "● 已安装 · 已启用"
          : "○ 已安装 · 已停用，数据保留";
      const tone: CardTone = !available ? "warning" : active ? "success" : "muted";
      const detail = app
        ? [
            typeof app.summary === "string" ? app.summary : app.summary.text,
            [...app.actions, app.web].filter(Boolean).join("    "),
          ]
            .filter(Boolean)
            .join("\n")
        : undefined;
      return { label, text, tone, detail };
    }),
  ];
  return {
    title: "应用与渠道总览",
    badge: `${activeCount}/${entries.length} 已启用`,
    badgeTone: activeCount > 0 ? "success" : "muted",
    rows,
    hint: "网页打开用 /aoa:<应用> open    退出后用 just apps add|remove <应用> 增减，历史数据保留。",
  };
}

export type WaitingApprovalRow = {
  id: number;
  app: string;
  kind: string;
  pending_action: string | null;
};

export function approvalsCard(jobs: readonly WaitingApprovalRow[]): Card {
  return {
    title: "Permissions · 待审批操作",
    badge: `${jobs.length} 项待审批`,
    badgeTone: "warning",
    rows: jobs.map((job) => {
      const actionSummary = job.pending_action ? actionText(job.pending_action) : job.kind;
      const source = job.app ? `[${job.app}] ` : "";
      return {
        label: `#${job.id}`,
        text: `${source}${actionSummary}`,
        tone: "warning",
        detail: `/aoa:inbox ${job.id} approve 批准    /aoa:inbox ${job.id} deny 拒绝`,
      };
    }),
    hint: "本机逐次核对。批准仅放行本次任务中参数完全相同的动作。",
  };
}

export function hostPermissionsCard(params: {
  mainTools: string;
  waitingCount: number;
  appSections?: readonly { title: string; rows: Row[] }[];
}): Card {
  const { mainTools, waitingCount, appSections = [] } = params;
  const rows: Row[] = [
    { divider: true, label: "本体权限边界", text: "" },
    { label: "主 Agent", text: mainTools, tone: mainTools.includes("无工具") ? "muted" : "accent" },
    {
      label: "待审批队列",
      text: waitingCount > 0 ? `${waitingCount} 项待审批（/aoa:inbox 核对）` : "0 项待审批",
      tone: waitingCount > 0 ? "warning" : "success",
    },
  ];
  for (const section of appSections) {
    rows.push({ divider: true, label: section.title, text: "" }, ...section.rows);
  }
  return {
    title: "Permissions · 工具权限与审批",
    badge: waitingCount > 0 ? `${waitingCount} 项待审批` : "规则生效",
    badgeTone: waitingCount > 0 ? "warning" : "brand",
    rows,
    hint: "/aoa:inbox 核对待审批动作    /aoa:goals 查看长期授权",
  };
}

export function appStatsCard(id: string, raw: string, hasWeb: boolean): Card {
  const name = appName(id);
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return {
    title: `${name} · 状态概览`,
    badge: hasWeb ? "网页可用" : "统计概览",
    badgeTone: hasWeb ? "success" : "brand",
    rows: lines.length
      ? lines.map((text, index) => ({
          label: index === 0 ? "状态" : "详情",
          text,
          tone: index === 0 ? "accent" : undefined,
        }))
      : [{ label: "状态", text: "暂无统计数据。", tone: "muted" }],
    hint: hasWeb ? `/aoa:${id} open 打开 ${name} 应用网页` : `/aoa:app 查看全部应用与渠道`,
  };
}

export function memoryCard(coreNotes: Record<string, string>, appNotes: { label: string; text: string }[]): Card {
  const coreRows: Row[] = Object.entries(coreNotes).map(([label, text]) => ({
    label,
    text,
    tone: label === "name" ? "brand" : undefined,
  }));
  const rows: Row[] = [];
  if (coreRows.length) {
    rows.push({ divider: true, label: "本体长期记忆", text: "" }, ...coreRows);
  }
  if (appNotes.length) {
    rows.push({ divider: true, label: "应用偏好（推荐在应用网页管理）", text: "" }, ...appNotes);
  }
  if (!rows.length) {
    rows.push({ label: "记忆", text: "暂无记忆笔记。", tone: "muted" });
  }
  return {
    title: "Memory · 长期记忆",
    badge: `${coreRows.length + appNotes.length} 条`,
    badgeTone: "brand",
    rows,
    hint: "/name 设置共享昵称    /aoa:memory set 键 内容",
  };
}
