import type { DatabaseSync } from "node:sqlite";
import type { Card } from "../channels/tui/cards.ts";
import { scopedDatabase } from "../runtime/storage.ts";
import { loadApp } from "../runtime/registry.ts";
import { agentName, mainPrompt, readModel, readText, workerPrompt, wordsEnabled } from "./config.ts";

import { notes as profile } from "./notes.ts";

export const inspectCommand = "agent";
const command = "/aoa:" + inspectCommand;
function roles() {
  const main = "主 Agent · " + agentName;
  return wordsEnabled() ? { main, worker: "子 Agent · 单词教练" } : { main };
}
const corners = { model: "模型", prompt: "提示词", context: "上下文", tools: "工具" };

export function completeAgent(prefix: string) {
  const agents = roles();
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
  const words = wordsEnabled();
  const rows: Card["rows"] = [
    { label: "main", text: words ? "前台 · 聊天、接收请求、安排任务" : "直接聊天" },
    { label: "worker", text: words ? "单词教练 · 出题、判题、更新进度" : "随 Words 停用" },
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
    hint: `下次调用的配置。例  ${command} main prompt`,
  };
}

export function agentCard(db: DatabaseSync, mainModel: string, args: string): Card {
  const [agent, corner, extra] = args.trim().toLowerCase().split(/\s+/);
  if (!agent) return guide();
  if (agent !== "main" && agent !== "worker") return guide("请选择 main 或 worker。");
  if (extra) return guide("只需输入角色和一项基石。");
  if (corner && !Object.hasOwn(corners, corner)) return guide("请选择下列四项之一。");

  const main = agent === "main";
  const words = wordsEnabled();
  if (!main && !words) return guide("Words 已停用。");
  const badge = roles()[agent] + " · 下次调用";
  const model = () => (main ? mainModel : readModel("worker-subagent"));
  const promptPath = main
    ? "core/prompts/main-agent.system.md"
    : "apps/words/prompts/worker-subagent.system.md";
  function prompt() {
    const text = readText(promptPath).trim();
    return main ? mainPrompt(text, profile(db).name) : workerPrompt(text);
  }

  if (!corner) {
    return {
      title: "四大基石",
      badge,
      rows: [
        { label: "model", text: model(), tone: "accent" },
        { label: "prompt", text: prompt().split("\n")[0] },
        { label: "context", text: main ? "学生名字、本次对话" : "学习特点、本轮任务和有关词汇" },
        {
          label: "tools",
          text: main
            ? words
              ? "enqueue_task"
              : "无"
            : [...loadApp("words")!.workerTools("grade"), ...loadApp("words")!.workerTools("chat_task")].join(
                " · ",
              ) || "无",
        },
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
      hint: main ? "core/models/main-agent.md" : "apps/words/models/worker-subagent.md",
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
    const { name, ...traits } = words ? loadApp("words")!.notes(scopedDatabase(db, "words")) : profile(db);
    if (main) {
      return {
        title: corners.context,
        badge,
        rows: [
          { label: "学生", text: name ?? "这位同学", tone: "accent" },
          { label: "对话", text: "本次会话中的聊天和工具结果" },
          ...(words ? [{ label: "交卷", text: "答案直接进入 Inbox，交给子 Agent 判题。" }] : []),
        ],
        hint: "用 /name 设置学生昵称，前台会把昵称填入系统提示词。",
      };
    }
    const { words: book, due, available } = loadApp("words")!.studyPlan(scopedDatabase(db, "words"));
    return {
      title: corners.context,
      badge,
      rows: [
        { label: "学生", text: `${name ?? "同学"} · ${Object.keys(traits).length} 条学习特点` },
        {
          label: "词表",
          text: `${book.length} 个词 · ${due} 个到期 · 今日可学新词 ${available}`,
          tone: "accent",
        },
        { label: "出题", text: "先复习到期词，再补新词。只传本组的词、释义、轮次和上次错误。" },
        { label: "判题", text: "原题、学生答案和本轮词义" },
        { label: "主动闲聊", text: "当前时间、昵称、兴趣和最近三条闲聊。不开放工具。" },
        { label: "其他请求", text: "学生原话、全册进度和相关词条（最多 40 条）" },
      ],
      hint: "每个任务开一个新会话，只装入这次需要的内容。",
    };
  }

  if (main) {
    if (!words) return { title: corners.tools, badge, rows: [{ text: "无 · Words 已停用" }] };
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
  return {
    title: corners.tools,
    badge,
    rows: [
      { label: "出题与闲聊", text: "无工具" },
      { label: "批改", text: loadApp("words")!.workerTools("grade").join(" · ") || "无" },
      { label: "学习请求", text: loadApp("words")!.workerTools("chat_task").join(" · ") || "无" },
      { label: "配置", text: "下列规则还须符合任务范围。" },
      ...loadApp("words")!.toolRules(),
    ],
    hint: "apps/words/tools/builtin.md · apps/words/tools/custom.md    /aoa:approvals 查看待批动作",
  };
}
