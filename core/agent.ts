import type { DatabaseSync } from "node:sqlite";
import type { Card } from "../channels/tui/cards.ts";
import { lastPromptCard, lastPromptsDigestCard } from "../channels/tui/views.ts";
import { allLastPrompts, lastPrompt } from "../runtime/calls.ts";
import type { LiveApp } from "../runtime/app-api.ts";
import { agentName, mainPrompt, readText } from "./config.ts";
import { loadMemoryBaseline } from "./memory.ts";
import { notes as profile } from "./notes.ts";

export const inspectCommand = "agent";
const command = "/aoa:" + inspectCommand;
const promptPath = "core/prompts/main-agent.system.md";

const corners = {
  model: "模型",
  prompt: "系统提示词",
  context: "上下文",
  tools: "工具",
  last: "最近 Prompt（用户+系统）",
} as const;

export type AgentOverview = {
  id: string;
  kind: "main" | "sub";
  app?: string;
  role: string;
  title: string;
  model: string;
  tools: string;
  hasLastPrompt: boolean;
  lastCallId?: number;
  lastStarted?: number;
};

type Apps = readonly Pick<LiveApp, "id" | "toolUses" | "prompt" | "agents">[];
const subAgents = (apps: Apps, mainModel: string) => apps.flatMap((app) => app.agents?.(mainModel) ?? []);
const mainTools = (apps: Apps) => apps.flatMap((app) => Object.entries(app.toolUses ?? {}));
export const toolNames = (apps: Apps) => mainTools(apps).map(([name]) => name).join(" · ");

/** 主智能体下次调用的系统提示词。会话与 /aoa:agent 共用，看到的就是发出的。 */
export function systemPrompt(db: DatabaseSync, apps: Apps, opts?: { tools?: boolean }) {
  const base = mainPrompt(readText(promptPath), profile(db).name, {
    prompts: apps.flatMap((app) => app.prompt?.() ?? []),
    tools: mainTools(apps).length > 0 || !!opts?.tools,
  });
  const baseline = loadMemoryBaseline(db);
  return baseline ? `${base}\n\n## 长期记忆\n${baseline}` : base;
}

function rolesMap(apps: Apps): Record<string, string> {
  const map: Record<string, string> = {
    main: "主智能体 · " + agentName,
  };
  for (const sub of subAgents(apps, "")) {
    map[sub.id] = `子智能体 · ${sub.title}`;
  }
  return map;
}

export function completeAgent(prefix: string, apps: Apps) {
  const agents = rolesMap(apps);
  const levelOne: Record<string, string> = {
    ...agents,
    last: "汇总主/子智能体最近 Prompt",
  };
  const [agent, corner, extra] = prefix.trimStart().toLowerCase().split(/\s+/);
  if (extra !== undefined) return null;
  if (agent === "last") return null;
  if (corner !== undefined && !Object.hasOwn(agents, agent)) return null;
  if (corner === undefined && Object.hasOwn(levelOne, agent)) return null;
  if (corner && Object.hasOwn(corners, corner)) return null;
  const items = Object.entries(corner === undefined ? levelOne : corners)
    .filter(([key]) => key.startsWith(corner ?? agent))
    .map(([key, description]) => ({
      label: key,
      value: corner === undefined ? (key === "last" ? "last" : key + " ") : agent + " " + key,
      description,
    }));
  return items.length ? items : null;
}

export function listAgents(db: DatabaseSync, mainModel: string, apps: Apps): AgentOverview[] {
  const mainLast = lastPrompt(db, "main");
  const main: AgentOverview = {
    id: "main",
    kind: "main",
    role: "Main Agent",
    title: `主智能体 · ${agentName}`,
    model: mainModel,
    tools: toolNames(apps) || "无工具",
    hasLastPrompt: !!mainLast,
    lastCallId: mainLast?.call_id,
    lastStarted: mainLast?.started,
  };
  const subs: AgentOverview[] = subAgents(apps, mainModel).map((sub) => {
    const rec = lastPrompt(db, sub.id);
    return {
      id: sub.id,
      kind: "sub",
      app: sub.app,
      role: sub.role,
      title: sub.title,
      model: sub.model,
      tools: sub.toolsSummary,
      hasLastPrompt: !!rec,
      lastCallId: rec?.call_id,
      lastStarted: rec?.started,
    };
  });
  return [main, ...subs];
}

function guide(mainModel: string, apps: Apps, error?: string): Card {
  const subs = subAgents(apps, mainModel);
  const rows: Card["rows"] = [
    { divider: true, label: "主智能体 (Main Agent)", text: "" },
    {
      label: "main",
      text: toolNames(apps) ? "思考、交流、规划与协调（可派单给子智能体）" : "思考、交流与规划（纯本体直接对话）",
      tone: "brand",
    },
    { divider: true, label: "功能性子智能体 (Functional Sub-agents)", text: "" },
    ...(subs.length
      ? subs.map((sub) => ({
          label: sub.id,
          text: `${sub.title}（${sub.role}）· ${sub.summary}`,
        }))
      : [{ label: "子智能体", text: "无活跃子智能体（按需启用应用后自动接入）", tone: "muted" as const }]),
    { divider: true, label: "查看维度", text: "" },
    {
      label: "基石与输入",
      text: Object.entries(corners)
        .map(([key, title]) => `${key} ${title}`)
        .join("  ·  "),
    },
  ];
  if (error) rows.unshift({ text: error, tone: "warning" });
  return {
    title: "智能体层 · 四大基石",
    badge: `1 主 + ${subs.length} 子`,
    badgeTone: "brand",
    rows,
    hint: `例 ${command} main last 查看最近真实 Prompt    ${command} last 汇总全部    ${command} main prompt`,
  };
}

function modelCard(active: string, badge: string, hint: string): Card {
  const [name, level = "默认"] = active.split(":");
  const slash = name.indexOf("/");
  const provider = slash < 0 ? "默认" : name.slice(0, slash);
  const id = name.slice(slash + 1);
  return {
    title: corners.model,
    badge,
    rows: [
      { label: "服务商", text: provider },
      { label: "模型", text: id, tone: "accent" },
      { label: "思考级别", text: level },
    ],
    hint,
  };
}

function lastSummaryText(db: DatabaseSync, agentId: string): string {
  const rec = lastPrompt(db, agentId);
  if (!rec) return "尚无真实调用记录";
  const time = new Date(rec.started).toLocaleTimeString("zh-CN", { hour12: false });
  return `最近调用 #${rec.call_id} · ${time} · ${command} ${agentId} last`;
}

export function agentCard(
  db: DatabaseSync,
  mainModel: string,
  args: string,
  apps: Apps,
  opts?: { tools?: boolean },
): Card {
  const [agent, corner, extra] = args.trim().toLowerCase().split(/\s+/);
  if (!agent) return guide(mainModel, apps);

  const subs = subAgents(apps, mainModel);
  const roleTitles: Record<string, string> = {
    main: `主智能体 · ${agentName}`,
    planner: "自主试验规划器 (Planner)",
    classifier: "Telegram 意图分类器 (Classifier)",
    ...Object.fromEntries(subs.map((sub) => [sub.id, `${sub.title} (${sub.role})`])),
  };

  if (agent === "last") {
    if (corner) return guide(mainModel, apps, "查看指定角色请用 /aoa:agent <角色> last。");
    return lastPromptsDigestCard(
      allLastPrompts(db),
      ["main", ...subs.map((s) => s.id)],
      roleTitles,
    );
  }

  if (agent === "planner" || agent === "classifier") {
    if (extra || (corner && corner !== "last")) {
      return guide(mainModel, apps, `查看最近输入请用 /aoa:agent ${agent} last。`);
    }
    return lastPromptCard(agent, roleTitles[agent], lastPrompt(db, agent));
  }

  if (extra) return guide(mainModel, apps, "只需输入角色和一项基石。");
  if (corner && !Object.hasOwn(corners, corner)) return guide(mainModel, apps, "请选择下列查看维度之一。");

  if (agent === "main") {
    const tools = mainTools(apps);
    const badge = `主智能体 · ${agentName} · 下次调用`;
    const prompt = () => systemPrompt(db, apps, opts);

    if (corner === "last") {
      return lastPromptCard("main", `主智能体 · ${agentName} (Main Agent)`, lastPrompt(db, "main"));
    }
    if (!corner) {
      return {
        title: "四大基石",
        subtitle: `主智能体 (Main Agent) · ${lastSummaryText(db, "main")}`,
        badge,
        rows: [
          { label: "model", text: mainModel, tone: "accent" },
          { label: "prompt", text: prompt().split("\n")[0] },
          { label: "context", text: "学生名字、本次对话" },
          { label: "tools", text: toolNames(apps) || "无" },
        ],
        hint: `${command} main model | prompt | context | tools | last`,
      };
    }
    if (corner === "model") return modelCard(mainModel, badge, "core/models/main-agent.md");
    if (corner === "prompt") {
      const paragraphs = prompt().split(/\r?\n/).filter(Boolean);
      return {
        title: "系统提示词",
        collapsible: true,
        badge,
        rows: paragraphs.map((text, i) => ({ label: String(i + 1).padStart(2, "0"), text: text.trim() })),
        hint: promptPath,
      };
    }
    if (corner === "context") {
      const name = profile(db).name;
      return {
        title: corners.context,
        badge,
        rows: [
          { label: "学生", text: name ?? "这位同学", tone: "accent" },
          { label: "对话", text: "本次会话中的聊天和工具结果" },
          ...apps.filter((app) => app.prompt).map(({ id }) => ({ label: "应用", text: `${id} 提供的提示词片段` })),
        ],
        hint: "用 /name 设置称呼，主智能体会把昵称填入系统提示词。",
      };
    }
    if (!tools.length) return { title: corners.tools, badge, rows: [{ text: "无 · 当前无启用的主工具" }] };
    return {
      title: corners.tools,
      badge,
      rows: tools.flatMap(([name, usage]) => [
        { label: "放行 allow", text: name, tone: "success" as const },
        { label: "用途", text: usage },
      ]),
      hint: "由已启用的应用和 core/tools/main-agent.md 里的扩展提供。另有长期记忆工具，和读任务结果的 task_result",
    };
  }

  const sub = subs.find((item) => item.id === agent);
  if (!sub) {
    const available = ["main", ...subs.map((s) => s.id)].join(" / ");
    return guide(mainModel, apps, `没有子智能体 ${agent}，所属应用可能已停用。请选择 ${available} 或 last。`);
  }

  const badge = `子智能体 · ${sub.title} · 下次调用`;
  if (corner === "last") {
    return lastPromptCard(sub.id, `${sub.title} (${sub.role})`, lastPrompt(db, sub.id));
  }
  if (!corner) {
    return {
      title: "四大基石",
      subtitle: `功能性子智能体 (${sub.role}) · ${lastSummaryText(db, sub.id)}`,
      badge,
      rows: [
        { label: "model", text: sub.model, tone: "accent" },
        { label: "prompt", text: sub.promptParagraphs[0]?.split(/\r?\n/)[0] ?? sub.summary },
        { label: "context", text: sub.contextSummary },
        { label: "tools", text: sub.toolsSummary },
      ],
      hint: `${command} ${sub.id} model | prompt | context | tools | last`,
    };
  }
  if (corner === "model") return modelCard(sub.model, badge, sub.modelHint);
  if (corner === "prompt") {
    return {
      title: "系统提示词",
      collapsible: true,
      badge,
      rows: sub.promptParagraphs.map((text, i) => ({
        label: String(i + 1).padStart(2, "0"),
        text: text.trim(),
      })),
      hint: sub.promptPath,
    };
  }
  if (corner === "context") {
    return {
      title: corners.context,
      badge,
      rows: sub.contextRows.map((row) => ({ ...row })),
      hint: sub.contextHint,
    };
  }
  return {
    title: corners.tools,
    badge,
    rows: sub.toolsRows.map((row) => ({ ...row })),
    hint: sub.toolsHint,
  };
}
