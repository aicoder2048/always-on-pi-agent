import {
  install,
  planningActive,
  closeFailedGrades,
  restoreUnreadHints,
  trialActive,
  decide,
  transaction,
  notes,
  remember,
  studyPlan,
  startCall,
  type Planner,
} from "./database/access.ts";
import { queries } from "./database/queries.ts";
import type { Words as WordsStore } from "./database/access.ts";
import { defineTool, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { readModel, readText, workerName, workerPrompt } from "../../core/config.ts";
import type { SubAgentSpec } from "../../runtime/capabilities.ts";
import { runPlanner, workerTools } from "./worker-runner.ts";
import { toolRules, permissionCard } from "./ui/inspection.ts";

import type { Bridge } from "../../runtime/bridge.ts";
export * as sessions from "./database/words-session.ts";
export { renderStats } from "./ui/dashboard.ts";
export { workerTools };
export { notes, preferences, studyPlan } from "./database/access.ts";
export { toolRules, permissionCard };
export { timerState } from "./timers.ts";
export const id = "words";
export const version = 1;
export const capabilities = ["jobs", "mail", "files", "tts", "model", "tools", "telegram", "web"];
export const channels = ["tui", "web", "telegram"];
export { jobKinds } from "./database/access.ts";

export const agentRoles = [
  {
    id: "worker",
    app: "words",
    role: "Quizzer / Grader / Smalltalker",
    title: `单词教练 · ${workerName}`,
    summary: "出题（Quizzer）、判题（Grader）、主动闲聊（Smalltalker）与词表管理",
  },
] as const;

export function describeAgents(store: WordsStore): SubAgentSpec[] {
  const promptPath = "apps/words/prompts/worker-subagent.system.md";
  let promptText = "单词教练子智能体";
  try {
    promptText = workerPrompt(readText(promptPath).trim());
  } catch {
    // Fallback when prompt template is unavailable in minimal test workspaces
  }
  let model = "未配置";
  try {
    model = readModel("worker-subagent");
  } catch {
    // Fallback when model config is unavailable
  }
  const { name, ...traits } = notes(store);
  let bookSummary = "词表待初始化";
  try {
    const { words: book, due, available } = studyPlan(store);
    bookSummary = `${book.length} 个词 · ${due} 个到期 · 今日可学新词 ${available}`;
  } catch {
    // Fallback when words.txt is absent
  }
  let gradeTools: string[] = [];
  let chatTools: string[] = [];
  let rules: ReturnType<typeof toolRules> = [];
  try {
    gradeTools = workerTools("grade");
    chatTools = workerTools("chat_task");
    rules = toolRules();
  } catch {
    // Fallback when tool configs are unavailable
  }
  const allTools = [...gradeTools, ...chatTools];
  return [
    {
      ...agentRoles[0],
      model,
      modelHint: "apps/words/models/worker-subagent.md",
      promptPath,
      promptParagraphs: promptText.split(/\r?\n\s*\r?\n/).map((p) => p.trim()).filter(Boolean),
      contextSummary: "学习特点、本轮任务和有关词汇",
      contextRows: [
        { label: "学生", text: `${name ?? "同学"} · ${Object.keys(traits).length} 条学习特点` },
        { label: "词表", text: bookSummary, tone: "accent" },
        { label: "出题", text: "先复习到期词，再补新词。只传本组的词、释义、轮次和上次错误。" },
        { label: "判题", text: "原题、学生答案和本轮词义" },
        { label: "主动闲聊", text: "当前时间、昵称、兴趣和最近三条闲聊。不开放工具。" },
        { label: "其他请求", text: "学生原话、全册进度和相关词条（最多 40 条）" },
      ],
      contextHint: "每个任务开一个新会话，只装入这次需要的内容。",
      toolsSummary: allTools.join(" · ") || "无",
      toolsRows: [
        { label: "出题与闲聊", text: "无工具" },
        { label: "批改", text: gradeTools.join(" · ") || "无" },
        { label: "学习请求", text: chatTools.join(" · ") || "无" },
        { label: "配置", text: "下列规则还须符合任务范围。" },
        ...rules,
      ],
      toolsHint: "apps/words/tools/builtin.md · apps/words/tools/custom.md    /aoa:approvals 查看待批动作",
    },
  ];
}
import { describeOutput } from "./ui/inspection.ts";
import type { Card } from "../../channels/tui/cards.ts";
import { statsSnapshot } from "./ui/dashboard.ts";
import { timerCard } from "./timers.ts";
import { checkTimers, initialize, runWords } from "./loop.ts";

export function enqueueTool(dispatch: (callId: string, request: string, quiz: boolean) => string) {
  return defineTool({
    name: "enqueue_task",
    label: "交给单词教练",
    description: "只提交与单词学习任务有关的原话。要求出题时设 quiz 为 true。",
    parameters: Type.Object({ request: Type.String({ minLength: 1 }), quiz: Type.Optional(Type.Boolean()) }),
    async execute(callId, { request, quiz }, signal) {
      signal?.throwIfAborted();
      return { content: [{ type: "text", text: dispatch(callId, request, !!quiz) }], details: {} };
    },
  });
}

export function mount(bridge: Bridge) {
  const { unit, show, report } = bridge;
  let db: WordsStore;
  let ctx: ExtensionContext;
  let host: ReturnType<Bridge["getHost"]>;
  let signal: AbortSignal;
  let identity: { document: string; version: string };
  const planning = new Map<number, AbortController>();
  let trial: { id: number; abort: AbortController } | undefined;
  let tool = "";
  let chatStop = new AbortController();
  let coaching: Promise<void> | undefined;
  let lastApproval = 0;
  let plan: ReturnType<typeof studyPlan>;
  function refresh() {
    const previous = plan?.bookTitle;
    plan = studyPlan(db);
    if (ctx.mode === "tui" && previous && previous !== plan.bookTitle) {
      show({
        title: "已切换词库",
        badge: `共 ${plan.words.length} 词`,
        rows: [{ text: `${previous} → ${plan.bookTitle}`, tone: "success" }],
        hint: "/aoa:words open → 词库与学习进度",
      });
    }
  }
  const planner: Planner = async (prompt, id) => {
    const abort = new AbortController();
    planning.set(id, abort);
    try {
      return await runPlanner(prompt, host.model(), identity.document, {
        signal: AbortSignal.any([signal, abort.signal]),
        onRequest: (request) =>
          startCall(
            db,
            {
              role: "planner",
              agent: "planner",
              app: "words",
              reference: "E" + id,
              identity: identity.version,
              context: `E${id} · 父目标和该题证据`,
            },
            request,
          ),
      });
    } finally {
      planning.delete(id);
    }
  };
  function notifyApproval() {
    const request = queries.latestApproval(db);
    if (Number(request?.id) > lastApproval) {
      lastApproval = Number(request?.id);
      ctx.ui.notify("✋ 等你批准，输入 /aoa:approvals 查看。", "warning");
    }
  }
  function poll() {
    const activity = host.activity();
    checkTimers(db, unit, activity);
    if (!coaching) {
      coaching = runWords(
        db,
        unit,
        signal,
        (name) => {
          tool = name;
        },
        {
          ...activity,
          chatSignal: chatStop.signal,
          onTrial(id, abort) {
            trial = { id, abort };
          },
        },
      )
        .catch(report)
        .finally(() => {
          coaching = undefined;
          trial = undefined;
          tool = "";
        });
    }
    notifyApproval();
  }
  function quizUnavailable() {
    const quiz = queries.unread(db).find((item) => item.kind === "quiz");
    if (quiz && describeOutput(db, "quiz", Number(quiz.job_id), plan.words).oldQuiz)
      return "还有旧词表的题。请先到练习页完成或退出旧练习。";
    const { due, available, used, limit } = studyPlan(db);
    if (due || available) return "上一组还在处理中或等你查看。用 /aoa:inbox 看进度，/aoa:outbox 看输出。";
    return `暂无到期词。今日全库已学新词 ${used}/${limit}，本册今天没有可加的新词。到学习进度页查看今日记录。`;
  }

  function waiting() {
    return queries.approvals(db);
  }
  function approvals(): Card | string {
    const jobs = waiting();
    if (!jobs.length) return "没有待批准的任务。";
    return {
      title: "权限 · 等你批准",
      badge: `${jobs.length} 项`,
      rows: jobs.map((job) => {
        const action = JSON.parse(String(job.pending_action));
        return {
          label: `#${job.id}`,
          text: `${action.tool}  ${JSON.stringify(action.input)}`,
          tone: "warning",
          detail: `/aoa:approvals approve ${job.id} 批准  /aoa:approvals deny ${job.id} 拒绝`,
        };
      }),
      hint: "只批准本次任务中参数完全相同的动作。",
    };
  }
  return {
    start(database: WordsStore, context: ExtensionContext, abort: AbortSignal, profile: typeof identity) {
      db = database;
      ctx = context;
      signal = abort;
      identity = profile;
      install(db, planner);
      initialize(db, unit);
    },
    attach() {
      host = bridge.getHost();
    },
    refresh,
    summary() {
      const { due, available } = plan;
      return {
        text: [`待复习 ${due} 词 · 可学新词 ${available} 个`, tool].filter(Boolean).join(" · "),
      };
    },
    poll,
    close: () => coaching,
    stats: () => statsSnapshot(db, unit),
    approvals,
    waiting,
    decide(id: number, approve: boolean) {
      decide(db, id, approve);
      if (approve) return `已批准，任务 #${id} 重新排队。`;
      transaction(db, () => closeFailedGrades(db));
      return host.denied(id);
    },
    remember: (key: string, text: string) => remember(db, key, text),
    hooks: { quizUnavailable, approvals, enqueueTool },
    restore: () => transaction(db, () => restoreUnreadHints(db)),
    interrupt() {
      if (trial && !trialActive(db, trial.id)) trial.abort.abort();
      for (const [id, abort] of planning) {
        if (!planningActive(db, id)) abort.abort();
      }
    },
    timer(args: string) {
      return timerCard(db, unit, args, {
        ...host.activity(),
        cancelChat() {
          chatStop.abort();
          chatStop = new AbortController();
        },
      });
    },
  };
}
