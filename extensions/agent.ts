import type { DatabaseSync } from "node:sqlite";
import type { Card } from "./cards.ts";
import { agentName, allowedTools, mainPrompt, permissions, readModel, readText } from "./config.ts";
import { notes, studyPlan } from "./memory.ts";

export const inspectCommand = "agent";
const command = "/" + inspectCommand;
const agents = { main: "主 Agent · " + agentName, worker: "子 Agent · 单词教练" };
const corners = { model: "模型", prompt: "提示词", context: "上下文", tools: "工具" };

export function completeAgent(prefix: string) {
  const [agent, corner, extra] = prefix.trimStart().toLowerCase().split(/\s+/);
  if (extra !== undefined || (corner !== undefined && !Object.hasOwn(agents, agent))) return null;
  if (corner === undefined && Object.hasOwn(agents, agent)) return null;
  if (corner && Object.hasOwn(corners, corner)) return null;
  const items = Object.entries(corner === undefined ? agents : corners)
    .filter(([key]) => key.startsWith(corner ?? agent))
    .map(([key, description]) => ({
      label: key,
      value: corner === undefined ? key + " " : agent + " " + key,
      description,
    }));
  return items.length ? items : null;
}

function guide(error?: string): Card {
  const rows: Card["rows"] = [
    { label: "main", text: "前台 · 聊天、接收请求、安排任务" },
    { label: "worker", text: "单词教练 · 出题、判题、更新进度" },
    {
      label: "四项",
      text: Object.entries(corners)
        .map(([key, title]) => `${key} ${title}`)
        .join("  ·  "),
    },
  ];
  if (error) rows.unshift({ text: error, tone: "warning" });
  return {
    title: "四大基石",
    rows,
    hint: `${command} 后按空格和 Tab 选角色，再选一项。例  ${command} worker tools`,
  };
}

export function agentCard(db: DatabaseSync, mainModel: string, args: string): Card {
  const [agent, corner, extra] = args.trim().toLowerCase().split(/\s+/);
  if (!agent) return guide();
  if (agent !== "main" && agent !== "worker") return guide("请选择 main 或 worker。");
  if (extra) return guide("只需输入角色和一项基石。");
  if (corner && !Object.hasOwn(corners, corner)) return guide("请选择下列四项之一。");

  const main = agent === "main";
  const role = main ? "main-agent" : "worker-subagent";
  const badge = agents[agent];
  const model = () => (main ? mainModel : readModel("worker-subagent"));
  const promptPath = `prompts/${role}.system.md`;
  function prompt() {
    const text = readText(promptPath).trim();
    return main ? mainPrompt(text, notes(db).name) : text;
  }

  if (!corner) {
    return {
      title: "四大基石",
      badge,
      rows: [
        { label: "model", text: model(), tone: "accent" },
        { label: "prompt", text: prompt().split("\n")[0] },
        { label: "context", text: main ? "学生名字、本次对话" : "学习特点、本轮任务和有关词汇" },
        { label: "tools", text: main ? "enqueue_task" : allowedTools().join(" · ") || "无" },
      ],
      hint: `${command} ${agent} model | prompt | context | tools`,
    };
  }

  if (corner === "model") {
    const active = model();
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
      hint: `models/${role}.md`,
    };
  }

  if (corner === "prompt") {
    const paragraphs = prompt()
      .split(main ? /\r?\n/ : /\r?\n\s*\r?\n/)
      .filter(Boolean);
    return {
      title: "系统提示词",
      collapsible: true,
      badge,
      rows: paragraphs.map((text, i) => ({ label: String(i + 1).padStart(2, "0"), text: text.trim() })),
      hint: promptPath,
    };
  }

  if (corner === "context") {
    const { name, ...traits } = notes(db);
    if (main) {
      return {
        title: corners.context,
        badge,
        rows: [
          { label: "学生", text: name ?? "这位同学", tone: "accent" },
          { label: "对话", text: "本次会话中的聊天和工具结果" },
          { label: "交卷", text: "答案直接进入 Inbox，交给子 Agent 判题。" },
        ],
        hint: "用 /name 设置学生昵称，前台会把昵称填入系统提示词。",
      };
    }
    const { words, due, available } = studyPlan(db);
    return {
      title: corners.context,
      badge,
      rows: [
        { label: "学生", text: `${name ?? "同学"} · ${Object.keys(traits).length} 条学习特点` },
        {
          label: "词表",
          text: `${words.length} 个词 · ${due} 个到期 · 今日可学新词 ${available}`,
          tone: "accent",
        },
        { label: "出题", text: "先复习到期词，再补新词。只传本组的词、释义、轮次和上次错误。" },
        { label: "判题", text: "原题、学生答案和本轮词义" },
        { label: "其他请求", text: "学生原话、全册进度和相关词条（最多 40 条）" },
      ],
      hint: "每个任务开一个新会话，只装入这次需要的内容。",
    };
  }

  if (main) {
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
  const rules = Object.entries(permissions());
  const group = (rule: string) =>
    rules
      .filter(([, value]) => value === rule)
      .map(([key]) => key)
      .join(" · ") || "无";
  return {
    title: corners.tools,
    badge,
    rows: [
      { label: "放行 allow", text: group("allow"), tone: "success" },
      { label: "审批 ask", text: group("ask"), tone: "warning" },
      { label: "禁用 deny", text: group("deny"), tone: "muted" },
    ],
    hint: "tools/builtin.md · tools/custom.md    /approvals 查看待批动作",
  };
}
