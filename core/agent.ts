import type { DatabaseSync } from "node:sqlite";
import type { Card } from "../channels/tui/cards.ts";
import { lastPromptCard, lastPromptsDigestCard } from "../channels/tui/views.ts";
import { allLastPrompts, lastPrompt } from "../runtime/calls.ts";
import type { SubAgentRoleMeta, SubAgentSpec } from "../runtime/capabilities.ts";
import { installed, loadApp } from "../runtime/registry.ts";
import { scopedDatabase } from "../runtime/storage.ts";
import { agentName, mainPrompt, readText, wordsEnabled } from "./config.ts";
import { notes as profile } from "./notes.ts";

export const inspectCommand = "agent";
const command = "/aoa:" + inspectCommand;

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

function discoverSubAgentRoles(): SubAgentRoleMeta[] {
  const result: SubAgentRoleMeta[] = [];
  for (const entry of installed()) {
    if (!entry.active) continue;
    const app = loadApp(entry.id);
    if (!app) continue;
    if (app.agentRoles?.length) {
      result.push(...app.agentRoles);
    } else if (app.agents) {
      for (const spec of app.agents()) {
        result.push({
          id: spec.id,
          app: spec.app,
          role: spec.role,
          title: spec.title,
          summary: spec.summary,
        });
      }
    }
  }
  return result;
}

function discoverSubAgents(db: DatabaseSync, mainModel: string): SubAgentSpec[] {
  const result: SubAgentSpec[] = [];
  for (const entry of installed()) {
    if (!entry.active) continue;
    const app = loadApp(entry.id);
    if (!app) continue;
    if (app.describeAgents) {
      result.push(...app.describeAgents(scopedDatabase(db, entry.id), mainModel));
    } else if (app.agents) {
      result.push(...app.agents());
    }
  }
  return result;
}

function inactiveAppHint(agent: string): string | undefined {
  const inactive = new Set(installed().filter((e) => !e.active).map((e) => e.id));
  if (agent === "worker" && inactive.has("words")) return "Words 已停用。";
  if (agent === "researcher" && inactive.has("news")) return "News 已停用。";
  if (inactive.has(agent)) return `${agent[0].toUpperCase() + agent.slice(1)} 已停用。`;
  return undefined;
}

function rolesMap(): Record<string, string> {
  const map: Record<string, string> = {
    main: "主智能体 · " + agentName,
  };
  for (const sub of discoverSubAgentRoles()) {
    map[sub.id] = `子智能体 · ${sub.title}`;
  }
  return map;
}

export function completeAgent(prefix: string) {
  const agents = rolesMap();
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

export function listAgents(db: DatabaseSync, mainModel: string): AgentOverview[] {
  const words = wordsEnabled();
  const mainLast = lastPrompt(db, "main");
  const main: AgentOverview = {
    id: "main",
    kind: "main",
    role: "Main Agent",
    title: `主智能体 · ${agentName}`,
    model: mainModel,
    tools: words ? "enqueue_task" : "无工具",
    hasLastPrompt: !!mainLast,
    lastCallId: mainLast?.call_id,
    lastStarted: mainLast?.started,
  };
  const subs: AgentOverview[] = discoverSubAgents(db, mainModel).map((sub) => {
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

function guide(db: DatabaseSync, mainModel: string, error?: string): Card {
  const words = wordsEnabled();
  const subs = discoverSubAgents(db, mainModel);
  const rows: Card["rows"] = [
    { divider: true, label: "主智能体 (Main Agent)", text: "" },
    {
      label: "main",
      text: words ? "思考、交流、规划与协调（可派单给子智能体）" : "思考、交流与规划（纯本体直接对话）",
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

export function agentCard(db: DatabaseSync, mainModel: string, args: string): Card {
  const [agent, corner, extra] = args.trim().toLowerCase().split(/\s+/);
  if (!agent) return guide(db, mainModel);

  const subs = discoverSubAgents(db, mainModel);
  const roleTitles: Record<string, string> = {
    main: `主智能体 · ${agentName}`,
    planner: "自主试验规划器 (Planner)",
    ...Object.fromEntries(subs.map((sub) => [sub.id, `${sub.title} (${sub.role})`])),
  };

  if (agent === "last") {
    if (corner) return guide(db, mainModel, "查看指定角色请用 /aoa:agent <角色> last。");
    return lastPromptsDigestCard(
      allLastPrompts(db),
      ["main", ...subs.map((s) => s.id)],
      roleTitles,
    );
  }

  if (agent === "planner") {
    if (extra || (corner && corner !== "last")) {
      return guide(db, mainModel, "查看规划器最近输入请用 /aoa:agent planner last。");
    }
    return lastPromptCard("planner", roleTitles.planner, lastPrompt(db, "planner"));
  }

  if (extra) return guide(db, mainModel, "只需输入角色和一项基石。");
  if (corner && !Object.hasOwn(corners, corner)) return guide(db, mainModel, "请选择下列查看维度之一。");

  if (agent === "main") {
    const words = wordsEnabled();
    const badge = `主智能体 · ${agentName} · 下次调用`;
    const promptPath = "core/prompts/main-agent.system.md";
    const prompt = () => mainPrompt(readText(promptPath).trim(), profile(db).name);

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
          { label: "tools", text: words ? "enqueue_task" : "无" },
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
          ...(words ? [{ label: "交卷", text: "答案直接进入 Inbox，交给子 Agent 判题。" }] : []),
        ],
        hint: "用 /name 设置称呼，主智能体会把昵称填入系统提示词。",
      };
    }
    if (!words) return { title: corners.tools, badge, rows: [{ text: "无 · 当前无启用的主工具" }] };
    return {
      title: corners.tools,
      badge,
      rows: [
        { label: "放行 allow", text: "enqueue_task", tone: "success" },
        { label: "用途", text: "把请求交给 Inbox，等待子 Agent 执行。" },
      ],
      hint: "justfile · --tools enqueue_task",
    };
  }

  const sub = subs.find((item) => item.id === agent);
  if (!sub) {
    const disabled = inactiveAppHint(agent);
    if (disabled) return guide(db, mainModel, disabled);
    const available = ["main", ...subs.map((s) => s.id)].join(" / ");
    return guide(db, mainModel, `请选择 ${available} 或 last。`);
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
