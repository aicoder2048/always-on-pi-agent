import {
  startCall,
  install,
  planningActive,
  endTrial,
  closeFailedGrades,
  restoreUnreadHints,
  trialActive,
  decide,
  enqueue,
  takeMail,
  transaction,
  notes,
  remember,
  reviews,
  studyPlan,
} from "./database/access.ts";
import { queries } from "./database/queries.ts";
import type { Words as WordsStore } from "./database/access.ts";
import { defineTool, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { agentName, mainPrompt, readModel, readText, workerName, workerPrompt } from "../../core/config.ts";
import { type Call } from "../../runtime/calls.ts";
import type { SubAgentSpec } from "../../runtime/capabilities.ts";
import { runPlanner, workerTools } from "./worker-runner.ts";
import { toolRules, permissionCard } from "./ui/inspection.ts";

import { complete, type Bridge } from "../../runtime/bridge.ts";
export * as sessions from "./database/words-session.ts";
export { renderStats } from "./ui/dashboard.ts";
export { runPlanner, workerTools };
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
import { describeOutput, outboxCard } from "./ui/inspection.ts";
import type { Card } from "../../channels/tui/cards.ts";
import { statsSnapshot } from "./ui/dashboard.ts";
import { nextReply, replyCard, replyMessage } from "./replies.ts";
import { chatBlocker } from "./smalltalk.ts";
import { timerCard } from "./timers.ts";
import { answerText, back, record, skip, startSheet, type Sheet } from "./ui/answer-sheet.ts";
import { questionCard, quizCard, feedbackCard } from "./ui/learning.ts";

import { checkTimers, initialize, queueQuiz, runWords } from "./loop.ts";
import { type Review } from "./database/memory.ts";
import type { Task } from "./prompts.ts";

type Round = { quizId: number; quiz: string; words: Review[]; sheet: Sheet; gradeId?: number };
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

export function mount(bridge: Bridge, multi: boolean) {
  const { pi, unit, show, paint, busy, report } = bridge;
  let db: WordsStore;
  let ctx: ExtensionContext;
  let identityVersion: string;
  let host: ReturnType<Bridge["getHost"]>;
  let signal: AbortSignal;
  let trial: { id: number; abort: AbortController } | undefined;
  let round: Round | undefined;
  let tool = "";
  let chatStop = new AbortController();
  let coaching: Promise<void> | undefined;
  let lastApproval = 0;
  let plan: ReturnType<typeof studyPlan>;
  function say(body: string) {
    pi.sendMessage<Card>(
      {
        customType: "smalltalk",
        content: `「${agentName}主动闲聊」${body}`,
        display: true,
        details: {
          title: `${agentName} · 闲聊`,
          badge: "Timer → Inbox → Worker → Outbox → TUI",
          rows: [{ text: body }],
          hint: "直接输入就能接着聊    /aoa:words open → 设置 → 暂停闲聊",
        },
      },
      { triggerTurn: false },
    );
  }
  // 教练回复同时显示给学生、写进主 Agent 的上下文，学生接着问时它接得上话。不触发新的模型调用。
  function reply(body: string) {
    pi.sendMessage<Card>(
      { customType: "reply", content: replyMessage(body), display: true, details: replyCard(body) },
      { triggerTurn: false },
    );
  }
  function legacyModel() {
    return ctx.model
      ? `${ctx.model.provider}/${ctx.model.id}:${pi.getThinkingLevel()}`
      : readModel("main-agent");
  }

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
  function notifyApproval() {
    const request = queries.latestApproval(db);
    if (Number(request?.id) > lastApproval) {
      lastApproval = Number(request?.id);
      ctx.ui.notify("✋ 等你批准，输入 /aoa:approvals 查看。", "warning");
    }
  }
  function legacyDeliver() {
    const answer = nextReply(db, host.activity());
    if (answer) {
      reply(answer.body);
      queries.readOutput(db, answer.id);
      return;
    }
    const chat = queries.smalltalk(db);
    if (chat && !chatBlocker(db, unit, host.activity(), Number(chat.id))) {
      say(String(chat.body));
      queries.readOutput(db, chat.id);
    }
    if (!round?.gradeId) return;
    const feedback = queries.feedback(db, round.gradeId);
    if (feedback) {
      show(feedbackCard(String(feedback.body)));
      queries.readOutput(db, feedback.id);
      round = undefined;
    } else {
      const job = queries.jobStatus(db, round.gradeId);
      if (job?.status === "failed" || job?.status === "denied") {
        round = undefined;
        ctx.ui.notify("批改未完成，请用 /aoa:outbox 查看原因。", "warning");
      }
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
  if (!multi) {
    let call: Call | undefined;
    pi.on("before_agent_start", (event) => {
      const systemPrompt = mainPrompt(event.systemPrompt, notes(db).name);
      const prompt = "prompt" in event && typeof event.prompt === "string" ? event.prompt : undefined;
      call = startCall(
        db,
        { role: "main", agent: "main", reference: "main", identity: identityVersion, context: "单会话历史" },
        { systemPrompt, prompt, model: legacyModel(), tools: ["enqueue_task"] },
      );
      return { systemPrompt };
    });
    pi.on("tool_execution_end", (event) => call?.tool(event.toolName, event.isError ? "失败" : "成功"));
    pi.on("agent_end", (event) => {
      const last = event.messages.findLast((m) => m.role === "assistant");
      call?.finish(last?.stopReason === "stop" ? "已返回" : "未完成");
      call = undefined;
    });
    pi.registerTool(
      enqueueTool((_, request, isQuiz) =>
        isQuiz ? quiz("chat") : `请求 #${enqueue(db, { kind: "chat_task", request })} 已进入 Inbox。`,
      ),
    );
  }
  function quiz(source: "command" | "chat") {
    if (round) return "请先完成本轮，或用 /aoa:words done 退出。";
    const id = queueQuiz(db, source);
    if (id) return `出题任务 #${id} 已进入 Inbox。子 Agent 出题后，用 /aoa:outbox 查看。`;
    return quizUnavailable();
  }
  function quizUnavailable() {
    const quiz = queries.unread(db).find((item) => item.kind === "quiz");
    if (quiz && describeOutput(db, "quiz", Number(quiz.job_id), plan.words).oldQuiz)
      return "还有旧词表的题。请先到练习页完成或退出旧练习。";
    const { due, available, used, limit } = studyPlan(db);
    if (due || available) return "上一组还在处理中或等你查看。用 /aoa:inbox 看进度，/aoa:outbox 看输出。";
    return `暂无到期词。今日全库已学新词 ${used}/${limit}，本册今天没有可加的新词。到学习进度页查看今日记录。`;
  }

  // 逐题作答：每次输入记下一题。答完最后一题自动交卷，没答完就显示下一题。
  function answer(text: string) {
    if (!round) return;
    if (round.gradeId) return ctx.ui.notify("已交卷，等教练批改完再回答。");
    try {
      round.sheet = record(round.sheet, text);
    } catch (error) {
      return ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
    }
    next(`第 ${round.sheet.index} 题 · ${round.sheet.answers[round.sheet.index - 1]}`);
  }
  function next(note?: string) {
    if (!round) return;
    if (round.sheet.done) return submit();
    show(questionCard(round.quiz, round.sheet, note));
    paint();
  }
  function submit() {
    if (!round) return;
    const text = answerText(round.sheet);
    round.gradeId = enqueue(db, {
      kind: "grade",
      quizId: round.quizId,
      quiz: round.quiz,
      words: round.words,
      answer: text,
    });
    show(submitted(text, round.gradeId));
    paint();
  }
  function submitted(text: string, id: number): Card {
    return {
      title: "已交卷",
      badge: `Inbox  #${id} · grade`,
      rows: [
        ...text.split("\n").map((line, i) => ({ label: i ? " " : "你的答案", text: line })),
        { label: "判题", text: "学生交卷 → Inbox → 子 Agent 判题 → Outbox", tone: "muted" as const },
      ],
      hint: "结果会自动显示，无需再次提交。",
    };
  }
  function answering() {
    if (!round) return "现在没有在答题。用 /aoa:outbox 打开练习题。";
    if (round.gradeId) return "已交卷，等教练批改完。";
  }
  const legacy = {
    round: () => round,
    status: () => "",
    model: legacyModel,
    activity: () => ({ answering: !!round, busy: busy() }),
    deliver: legacyDeliver,
    denied(id: number) {
      // 旧模式已在命令回执显示拒绝结果。
      queries.readDenial(db, id);
      return `已拒绝任务 #${id}。`;
    },
    input(text: string) {
      if (!round || text.trimStart().startsWith("/")) return false;
      answer(text);
      return true;
    },
    start() {},
    async close() {
      if (round && !round.gradeId) transaction(db, () => endTrial(db, round!.quizId, "abandoned"));
    },
    quiz() {
      if (round && !round.gradeId) return quizCard(round.quiz, round.words.length, round.sheet);
      return quiz("command");
    },
    outbox(args: string) {
      if (args === "list") return outboxCard(db, reviews(db));
      if (args) return "用 /aoa:outbox list 预览未读清单，用 /aoa:outbox 打开下一项。";
      if (round?.gradeId) return "子 Agent 正在批改，结果会自动显示。";
      if (round) return "正在答题。输入 /aoa:words quiz 重看本组题目，或 /aoa:words done 退出。";
      const output = takeMail(db);
      if (!output) return "Outbox 暂无新输出。用 /aoa:inbox 查看任务，或 /aoa:words quiz 请求出题。";
      const { job_id: id, body, kind } = output;
      if (kind === "quiz") {
        const job = queries.payload(db, id)!;
        const task: Task = JSON.parse(String(job.payload));
        if (task.kind === "quiz") {
          round = { quizId: id, quiz: body, words: task.words, sheet: startSheet(body, task.words.length) };
          const overview = quizCard(body, task.words.length, round.sheet);
          if (round.sheet.total <= 1) return overview;
          show(overview);
          return questionCard(body, round.sheet);
        }
      }
      if (kind === "smalltalk") return say(body);
      if (kind === "feedback") return feedbackCard(body);
      if (kind === "approval") return approvals();
      return reply(body);
    },
    completeOutbox: (prefix: string) => complete(["list"], prefix),
    skip() {
      const blocked = answering();
      if (blocked || !round) return blocked;
      round.sheet = skip(round.sheet);
      next(`第 ${round.sheet.index} 题 · 跳过`);
    },
    back() {
      const blocked = answering();
      if (blocked || !round) return blocked;
      const previous = back(round.sheet);
      if (typeof previous === "string") return previous;
      round.sheet = previous;
      paint();
      return questionCard(round.quiz, round.sheet);
    },
    done() {
      const grading = round?.gradeId;
      if (round && !grading) transaction(db, () => endTrial(db, round!.quizId, "abandoned"));
      round = undefined;
      return grading
        ? "已退出。批改完成后，用 /aoa:outbox 查看结果。"
        : "已退出答题模式。输入 /aoa:words quiz 练习当前词表。";
    },
  };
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
    start(database: WordsStore, context: ExtensionContext, identity: string, abort: AbortSignal) {
      db = database;
      ctx = context;
      identityVersion = identity;
      signal = abort;
      install(db);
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
    inputTarget() {
      if (multi) return;
      const round = host.round();
      if (!round) return;
      if (round.gradeId) return "练习已交卷，等待批改";
      if (round.sheet.whole) return "练习 · 全部答案";
      return `练习 · 第 ${round.sheet.index + 1}/${round.sheet.total} 题 · 回车提交`;
    },
    poll,
    legacy,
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
    hooks: { quizUnavailable, submitted, approvals, enqueueTool },
    restore: () => transaction(db, () => restoreUnreadHints(db)),
    interrupt(planning: Map<number, AbortController>) {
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
