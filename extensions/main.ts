import { openIdentity } from "./identity.ts";
import {
  endTrial,
  closeFailedGrades,
  installGoals,
  goalsCommand,
  goalSummary,
  history,
  restoreUnreadHints,
  trialActive,
} from "./goals.ts";
import { runPlanner } from "./worker-runner.ts";
import { callHistory, startCall, type Call } from "./calls.ts";
import type { DatabaseSync } from "node:sqlite";
import { defineTool, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { agentName, configureIdentity, mainPrompt, readModel, wordsEnabled } from "./config.ts";
import { bookBrowser } from "./book-browser.ts";
import { bookLayout } from "./book-grid.ts";
import { CommandEditor } from "./command-editor.ts";
import { memoryCard } from "./memory-card.ts";
import { outboxCard, permissionCard } from "./inspection.ts";
import { agentCard, completeAgent, inspectCommand } from "./agent.ts";
import { clean, fit, renderCard, type Card } from "./cards.ts";
import { nextReply, replyCard, replyMessage } from "./replies.ts";
import { chatBlocker } from "./smalltalk.ts";
import { completeTimer, timerCard } from "./timers.ts";
import { answerText, back, record, skip, startSheet, type Sheet } from "./answer-sheet.ts";
import { notebook, questionCard, quizCard, feedbackCard, pageSize } from "./learning.ts";
import {
  dashboard,
  heartbeat,
  heartbeatCard,
  heartbeatMs,
  origin,
  renderDashboard,
  renderFooter,
  renderHeader,
  renderStats,
  statsSnapshot,
} from "./dashboard.ts";
import { decide, enqueue, takeMail, transaction } from "./db.ts";
import { initialize, queueQuiz, tick } from "./loop.ts";
import { notes, remember, reviews, studyPlan, type Review } from "./memory.ts";
import type { Task } from "./prompts.ts";
import { addWord, parseWords } from "./words.ts";

type Round = { quizId: number; quiz: string; words: Review[]; sheet: Sheet; gradeId?: number };

type Display = Card | string | ReturnType<typeof statsSnapshot>;

function complete(options: string[], prefix: string) {
  if (options.includes(prefix.trim())) return null;
  const matches = options.filter((value) => value.startsWith(prefix.trimStart()));
  return matches.length ? matches.map((value) => ({ value, label: value })) : null;
}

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

type Host = Awaited<ReturnType<typeof import("./session-host.ts").openSessionHost>>;

export default function main(pi: ExtensionAPI) {
  const sessions = process.env.AOA_SESSIONS === "on";
  const words = wordsEnabled();
  if (!words && !sessions) throw new Error("停用 Words 需要 AOA_SESSIONS=on。");
  let host: Host | typeof legacy;
  let ready = false;
  let detach: (() => void) | undefined;
  let target = "";
  let beats = 0;
  const unit = process.env.AOA_UNIT === "minute" ? "minute" : "day";
  let db: DatabaseSync;
  let workspace: ReturnType<typeof openIdentity>;
  let lastBeat = "";
  const pending = new Set<Promise<string>>();
  let trial: { id: number; abort: AbortController } | undefined;
  const planning = new Map<number, AbortController>();
  let ctx: ExtensionContext;
  let round: Round | undefined;
  let tool = "";
  let stop: AbortController;
  let chatStop = new AbortController();
  let pulse: NodeJS.Timeout;
  let refresh: NodeJS.Timeout;
  let running: Promise<void> | undefined;
  let lastApproval = 0;
  let lastError = "";
  let view: ReturnType<typeof dashboard>;
  let redraw: (() => void) | undefined;

  pi.registerEntryRenderer<Display>("coach", (entry, { expanded }, theme) => {
    const content = entry.data;
    if (!content || typeof content === "string") return new Text(clean(content ?? ""), 1, 0);
    if ("book" in content) return { render: (width) => renderStats(content, theme, width), invalidate() {} };
    return { render: (width) => renderCard(content, theme, width, expanded), invalidate() {} };
  });
  for (const type of ["smalltalk", "reply"]) {
    pi.registerMessageRenderer<Card>(type, (message, _, theme) => {
      const card = message.details;
      if (!card) return;
      return { render: (width) => renderCard(card, theme, width), invalidate() {} };
    });
  }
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
          hint: "直接输入就能接着聊    /timer chat pause 暂停闲聊",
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
  function show(content: Display) {
    pi.appendEntry("coach", content);
  }
  function legacyModel() {
    return ctx.model
      ? `${ctx.model.provider}/${ctx.model.id}:${pi.getThinkingLevel()}`
      : readModel("main-agent");
  }
  function paint() {
    target = host.status();
    if (!words) {
      beats = heartbeat(db)?.beats ?? 0;
      redraw?.();
      return;
    }
    const round = host.round();
    const phase = round?.gradeId ? "grading" : round ? "answering" : "idle";
    const previous = view?.plan.bookTitle;
    view = dashboard(db, phase, tool, unit, Date.now(), round?.words, round?.sheet);
    if (ctx.mode === "tui" && previous && previous !== view.plan.bookTitle) {
      show({
        title: "已切换词库",
        badge: `共 ${view.book.total} 词`,
        rows: [{ text: `${previous} → ${view.plan.bookTitle}`, tone: "success" }],
        hint: "/words 查看词表    /progress 查看复习计划",
      });
    }
    redraw?.();
  }
  function mountDashboard() {
    ctx.ui.setEditorComponent(
      (tui, theme, keybindings) => new CommandEditor(tui, theme, keybindings, { embedWorkingStatus: true }),
    );
    ctx.ui.setHeader((tui, theme) => ({
      render: (width) =>
        words
          ? renderHeader(view, theme, width, tui.terminal.rows)
          : [theme.bold(fit(`  ${clean(agentName)} · Words 已停用    /app    /thread    /heartbeat`, width))],
      invalidate() {},
    }));
    ctx.ui.setWidget("coach", (tui, theme) => {
      redraw = () => tui.requestRender();
      return {
        render: (width) => {
          const lines = words ? renderDashboard(view, theme, width, tui.terminal.rows) : [];
          if (target) {
            for (const line of wrapTextWithAnsi(clean(target), Math.max(1, width - 4)))
              lines.push("  " + theme.fg("accent", theme.bold(line)));
          }
          return lines;
        },
        invalidate() {},
      };
    });
    ctx.ui.setFooter((_tui, theme) => ({
      render: (width) =>
        words
          ? renderFooter(view, theme, width, host.model())
          : [fit(`  ♥ ${beats}    ${host.model()}`, width)],
      invalidate() {},
    }));
  }
  function busy() {
    return ctx.mode !== "tui" || !ctx.isIdle() || !!ctx.ui.getEditorText().trim();
  }
  function notifyApproval() {
    const request = db
      .prepare("SELECT max(id) AS id FROM outbox WHERE kind='approval' AND status='unread'")
      .get();
    if (Number(request?.id) > lastApproval) {
      lastApproval = Number(request?.id);
      ctx.ui.notify("✋ 等你批准，输入 /approvals 查看。", "warning");
    }
  }
  function legacyDeliver() {
    const answer = nextReply(db, host.activity());
    if (answer) {
      reply(answer.body);
      db.prepare("UPDATE outbox SET status='read' WHERE id=?").run(answer.id);
      return;
    }
    const chat = db
      .prepare("SELECT id, body FROM outbox WHERE kind='smalltalk' AND status='unread' LIMIT 1")
      .get();
    if (chat && !chatBlocker(db, unit, host.activity(), Number(chat.id))) {
      say(String(chat.body));
      db.prepare("UPDATE outbox SET status='read' WHERE id=?").run(chat.id);
    }
    if (!round?.gradeId) return;
    const feedback = db
      .prepare("SELECT id, body FROM outbox WHERE job_id=? AND kind='feedback' AND status='unread'")
      .get(round.gradeId);
    if (feedback) {
      show(feedbackCard(String(feedback.body)));
      db.prepare("UPDATE outbox SET status='read' WHERE id=?").run(feedback.id);
      round = undefined;
    } else {
      const job = db.prepare("SELECT status FROM inbox WHERE id=?").get(round.gradeId);
      if (job?.status === "failed" || job?.status === "denied") {
        round = undefined;
        ctx.ui.notify("批改未完成，请用 /outbox 查看原因。", "warning");
      }
    }
  }
  function report(error: unknown) {
    const message = String(error);
    if (message !== lastError) ctx.ui.notify(message, "error");
    lastError = message;
  }
  function poll() {
    try {
      if (!running) {
        running = tick(
          db,
          unit,
          stop.signal,
          (name) => {
            tool = name;
          },
          {
            ...host.activity(),
            chatSignal: chatStop.signal,
            onTrial(id, abort) {
              trial = { id, abort };
            },
          },
        )
          .catch(report)
          .finally(() => {
            running = undefined;
            trial = undefined;
            tool = "";
          });
      }
      if (words) notifyApproval();
      host.deliver();
      paint();
    } catch (error) {
      report(error);
    }
  }

  pi.on("session_start", async (_, context) => {
    ctx = context;
    try {
      workspace = openIdentity();
      db = workspace.db;
      configureIdentity(workspace.identity);
      const last = db.prepare("SELECT beat FROM heartbeat WHERE name='main'").get()?.beat;
      lastBeat = last ? new Date(Number(last)).toLocaleString("zh-CN") : "无";
      if (!sessions) (await import("./session-host.ts")).assertCanDisable(db);
      installGoals(db, workspace.identity.agentId);
      initialize(db, unit);
      if (sessions) {
        const { openSessionHost } = await import("./session-host.ts");
        host = await openSessionHost({
          db,
          unit,
          ctx,
          pi,
          show,
          paint,
          busy,
          quizUnavailable,
          submitted,
          approvals,
          identityVersion: workspace.identity.version,
          enqueueTool,
        });
      } else host = legacy;
    } catch (error) {
      workspace?.close();
      configureIdentity(undefined);
      ctx.ui.notify(String(error), "error");
      ctx.shutdown();
      return;
    }
    const name = notes(db).name;
    if (name && !pi.getSessionName()) pi.setSessionName(name);
    const now = Date.now();
    db.prepare("INSERT OR REPLACE INTO heartbeat VALUES ('main', ?, ?, '', ?, 0, ?)").run(
      process.pid,
      words ? "启动中" : "待命 · Words 已停用",
      now,
      now,
    );
    stop = new AbortController();
    pulse = setInterval(() => {
      try {
        db.prepare("UPDATE heartbeat SET beat=?, beats=beats+1 WHERE name='main'").run(Date.now());
      } catch (error) {
        report(error);
      }
    }, heartbeatMs);
    ready = true;
    paint();
    if (ctx.mode === "tui") {
      mountDashboard();
      if ("cancel" in host) {
        const stopRun = host.cancel;
        detach = ctx.ui.onTerminalInput((data) => {
          if (data === "\x1b" && stopRun()) return { consume: true };
        });
      }
    }
    refresh = setInterval(poll, 1000);
    if (ctx.mode === "tui")
      show(
        `${agentName} · ${workspace.identity.agentId.slice(0, 8)} · 上次心跳 ${lastBeat} · ${goalSummary(db)}\n/identity  /goals  /history  /app`,
      );
    host.start();
    poll();
  });
  pi.on("session_shutdown", async () => {
    if (!ready) return;
    ready = false;
    detach?.();
    clearInterval(refresh);
    clearInterval(pulse);
    redraw = undefined;
    stop.abort();
    try {
      const [shutdown] = await Promise.allSettled([host.close(), running, ...pending]);
      if (shutdown.status === "rejected") throw shutdown.reason;
    } finally {
      try {
        db.prepare("UPDATE heartbeat SET pid=NULL, state='已退出' WHERE name='main'").run();
      } finally {
        workspace.close();
        configureIdentity(undefined);
      }
      round = undefined;
    }
  });
  pi.on("session_info_changed", (event) => {
    if (ready && event.name && notes(db).name !== event.name) remember(db, "name", event.name);
  });
  if (sessions) {
    function keepHost() {
      ctx.ui.notify("请用 /thread new 或 /thread open 编号 切换会话。", "warning");
      return { cancel: true };
    }
    pi.on("session_before_switch", keepHost);
    pi.on("session_before_fork", keepHost);
    pi.on("session_before_tree", keepHost);
    command(
      "thread",
      "列出会话 · new 新建 · open 切换 · stop 停止 · resolve 确认中断",
      (args) => {
        if ("thread" in host) return host.thread(args);
      },
      (prefix) => (ready && "completeThread" in host ? host.completeThread(prefix) : null),
    );
  } else {
    let call: Call | undefined;
    pi.on("before_agent_start", (event) => {
      const systemPrompt = mainPrompt(event.systemPrompt, notes(db).name);
      call = startCall(
        db,
        { role: "main", reference: "main", identity: workspace.identity.version, context: "单会话历史" },
        { systemPrompt, model: legacyModel(), tools: ["enqueue_task"] },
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
    if (round) return "请先完成本轮，或用 /done 退出。";
    const id = queueQuiz(db, source);
    if (id) return `出题任务 #${id} 已进入 Inbox。子 Agent 出题后，用 /outbox 查看。`;
    return quizUnavailable();
  }
  function quizUnavailable() {
    if (view.oldQuiz)
      return "还有旧词表的题。先用 /outbox 打开，答完或用 /done 跳过，再用 /quiz 练当前词表。";
    const { due, available, used, limit } = studyPlan(db);
    if (due || available) return "上一组还在处理中或等你查看。用 /status 看进度，/outbox 看输出。";
    return `暂无到期词。今日全库已学新词 ${used}/${limit}，本册今天没有可加的新词。用 /memory 查看今日记录。`;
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
    if (!round) return "现在没有在答题。用 /outbox 打开练习题。";
    if (round.gradeId) return "已交卷，等教练批改完。";
  }
  function input(text: string) {
    if (!ready) return true;
    try {
      return host.input(text);
    } catch (error) {
      ctx.ui.setEditorText(text);
      ctx.ui.notify(String(error), "error");
      return true;
    }
  }
  pi.on("input", (event) => {
    return { action: input(event.text) ? "handled" : "continue" };
  });
  pi.on("user_bash", (event) => {
    if (!input((event.excludeFromContext ? "!!" : "!") + event.command)) return;
    return { result: { output: "已作为输入处理", exitCode: 0, cancelled: false, truncated: false } };
  });

  function command(
    name: string,
    description: string,
    run: (args: string) => Display | void | Promise<string>,
    getArgumentCompletions?: (
      prefix: string,
    ) => { value: string; label: string; description?: string }[] | null,
  ) {
    pi.registerCommand(name, {
      description,
      getArgumentCompletions,
      async handler(args) {
        if (!ready) return;
        try {
          const result = await run(args.trim());
          if (!ready) return;
          if (result !== undefined) show(result);
          paint();
        } catch (error) {
          ctx.ui.notify(String(error), "error");
        }
      },
    });
  }
  command("identity", "查看本地身份、登记方式和生效版本", () => {
    const { agentId, registeredAt, origin, document, version } = workspace.identity;
    return [
      agentId,
      `${origin === "created" ? "新建" : "V1 首次登记"} · ${new Date(registeredAt).toLocaleString("zh-CN")}`,
      `上次心跳 ${lastBeat} · 身份版本 ${version}`,
      document,
      goalSummary(db),
    ].join("\n");
  });
  command("history", "回查反馈、原题与试验结果 · /history E1", (args) => history(db, args));
  command("goals", "查看目标与授权 · new / grant / feedback / pause / resume / cancel", async (args) => {
    const work = goalsCommand(
      db,
      args,
      async (prompt, id) => {
        const abort = new AbortController();
        planning.set(id, abort);
        const { document, version } = workspace.identity;
        try {
          return await runPlanner(prompt, host.model(), document, {
            signal: AbortSignal.any([stop.signal, abort.signal]),
            onRequest: (request) =>
              startCall(
                db,
                {
                  role: "planner",
                  reference: "E" + id,
                  identity: version,
                  context: `E${id} · 父目标和该题证据`,
                },
                request,
              ),
          });
        } finally {
          planning.delete(id);
        }
      },
      words,
    );
    pending.add(work);
    try {
      if (trial && !trialActive(db, trial.id)) trial.abort.abort();
      for (const [id, abort] of planning) {
        if (!db.prepare("SELECT 1 FROM goal_feedback WHERE id=? AND phase='planning'").get(id)) abort.abort();
      }
      return await work;
    } finally {
      pending.delete(work);
    }
  });
  command("heartbeat", "心跳概览 · 活性、频率与超时规则", () => heartbeatCard(db));
  command("hearbeat", "心跳概览 · /heartbeat 的别名", () => heartbeatCard(db));
  command("app", "查看已安装的应用和本次可用的能力", () => ({
    title: "应用与能力",
    rows: [
      { label: agentName, text: "直接聊天 · 会话 · 心跳" },
      { label: "Words", text: words ? "已安装 · 已启用" : "已安装 · 已停用，练习和进度保留" },
      { label: "当前工具", text: words ? "enqueue_task · 工具审批见 /permissions" : "无" },
    ],
    hint: words
      ? "退出后用 AOA_WORDS=off just aoa 停用 Words。"
      : "退出后用 AOA_WORDS=on just aoa 恢复练习。",
  }));
  command("permissions", "查看本次可用的工具权限", () =>
    words ? permissionCard(db) : "主 Agent 无工具。Words 已停用，原审批保留。",
  );
  const legacy = {
    round: () => round,
    status: () => "",
    model: legacyModel,
    activity: () => ({ answering: !!round, busy: busy() }),
    deliver: legacyDeliver,
    denied(id: number) {
      // 旧模式已在命令回执显示拒绝结果。
      db.prepare(
        "UPDATE outbox SET status='read' WHERE id=(SELECT max(id) FROM outbox WHERE job_id=? AND kind='info')",
      ).run(id);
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
      if (args) return "用 /outbox list 预览未读清单，用 /outbox 打开下一项。";
      if (round?.gradeId) return "子 Agent 正在批改，结果会自动显示。";
      if (round) return "正在答题。输入 /quiz 重看本组题目，或 /done 退出。";
      const output = takeMail(db);
      if (!output) return "Outbox 暂无新输出。用 /status 查看任务，或 /quiz 请求出题。";
      const { job_id: id, body, kind } = output;
      if (kind === "quiz") {
        const job = db.prepare("SELECT payload FROM inbox WHERE id=?").get(id)!;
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
        ? "已退出。批改完成后，用 /outbox 查看结果。"
        : "已退出答题模式。输入 /quiz 练习当前词表。";
    },
  };
  function waiting() {
    return db.prepare("SELECT id, pending_action FROM inbox WHERE status='waiting' ORDER BY id").all();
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
          detail: `/approve ${job.id} 批准  /deny ${job.id} 拒绝`,
        };
      }),
      hint: "只批准本次任务中参数完全相同的动作。",
    };
  }
  if (words) {
    command("add", "加词，例如 /add look after: 照顾", (args) => {
      const entries = parseWords(args, "/add");
      if (entries.length !== 1) return "一次加一个词，例如 /add look after: 照顾";
      addWord(entries[0]);
      return `已保存 ${entries[0].word}，输入 /words 查看。`;
    });
    for (const tab of ["words", "progress"] as const) {
      pi.registerCommand(tab, {
        description: (tab === "words" ? "单词本" : "复习进度与记忆法") + " · ← → 翻页，Tab 切换",
        getArgumentCompletions(prefix) {
          const size =
            ctx.mode === "tui"
              ? bookLayout(process.stdout.columns, process.stdout.rows, tab).pageSize
              : pageSize;
          const count = Math.max(1, Math.ceil(view.book.total / size));
          return complete(
            Array.from({ length: count }, (_, i) => String(i + 1)),
            prefix,
          );
        },
        async handler(args, context) {
          try {
            if (context.mode !== "tui") return show(notebook(studyPlan(db), unit, tab, args.trim()));
            paint();
            await context.ui.custom<void>(
              (tui, theme, _, done) => bookBrowser(tui, theme, done, () => view.plan, unit, tab, args.trim()),
              { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%" } },
            );
          } catch (error) {
            context.ui.notify(String(error), "error");
          }
        },
      });
    }
    command("stats", "学习概览 · 查看本册进度、今日新词和轮次分布", () => statsSnapshot(db, unit));
    command("memory", "查看记忆、今日新词和本册错词", () => memoryCard(db));
    command("remember", "记下学习特点，例如 /remember likes 恐龙", (args) => {
      const match = args.match(/^(\S+)\s+(.+)$/);
      if (!match) return "用法 /remember likes 恐龙";
      remember(db, match[1], match[2]);
      return `记住了，${match[1]} = ${match[2]}`;
    });
    command("quiz", "先复习到期词，再学新词 · 答题时重看题目", () => host.quiz());
    command(
      "outbox",
      "打开下一项输出 · list 只看未读清单",
      (args) => {
        if (args !== "list") transaction(db, () => restoreUnreadHints(db));
        return host.outbox(args);
      },
      (prefix) => (ready ? host.completeOutbox(prefix) : null),
    );
    command("skip", "答题时跳过当前这题", () => host.skip());
    command("back", "答题时回到上一题重答", () => host.back());
    command("done", "退出答题模式", () => host.done());
    command("approvals", "核对待批准的工具和参数", approvals);
    for (const name of ["approve", "deny"]) {
      command(
        name,
        name === "approve" ? "批准这个动作" : "拒绝这个动作",
        (args) => {
          if (!/^\d+$/.test(args)) return `用法 /${name} 任务号，请先用 /approvals 查编号。`;
          decide(db, Number(args), name === "approve");
          if (name === "approve") return `已批准，任务 #${args} 重新排队。`;
          transaction(db, () => closeFailedGrades(db));
          return host.denied(Number(args));
        },
        (prefix) =>
          complete(
            waiting().map((job) => String(job.id)),
            prefix,
          ),
      );
    }
    command(
      "timer",
      "查看定时安排 · pause / resume 控制复习，chat 控制主动闲聊",
      (args) =>
        timerCard(db, unit, args, {
          ...host.activity(),
          cancelChat() {
            chatStop.abort();
            chatStop = new AbortController();
          },
        }),
      completeTimer,
    );
  }
  command(
    inspectCommand,
    "智能体 · 选择 main 或 worker 查看四大基石",
    (args) => {
      const card = agentCard(db, host.model(), args);
      if (target && /^main\s+context$/i.test(args))
        card.rows.unshift({ label: "会话", text: target }, { label: "模型", text: host.model() });
      return card;
    },
    completeAgent,
  );
  command("status", "查看任务 · 任务号、main 或 E1 回查实际调用", (args) => {
    const resolve = args.match(/^resolve (\d+) confirm$/);
    if (resolve && words) {
      const result = db
        .prepare(
          "UPDATE inbox SET status='failed',error='监护人已核对，不再重试',updated=? WHERE id=? AND kind='chat_task' AND status='unknown'",
        )
        .run(Date.now(), resolve[1]);
      return result.changes ? "已核对，不再重试。" : "没有这项待核对的操作。";
    }
    if (args) return callHistory(db, args);
    const jobs = db
      .prepare(
        `
      SELECT id, kind, json_extract(payload, '$.source') AS source, status, attempts, error
      FROM inbox ORDER BY id DESC LIMIT 8
    `,
      )
      .all();
    if (!jobs.length) return words ? "Inbox 暂无记录。用 /quiz 开始第一组练习。" : "Inbox 暂无记录。";
    return {
      title: "Inbox · 任务记录",
      badge: "最新在前",
      rows: jobs.map((job) => ({
        label: `#${job.id}`,
        text: `${origin(String(job.kind), String(job.source))} · ${job.kind} · ${job.status} · ${job.attempts} 次`,
        tone: job.status === "failed" ? "error" : job.status === "waiting" ? "warning" : undefined,
        detail: job.status === "unknown" ? String(job.error) : undefined,
      })),
      hint: words ? "判题由子 Agent 执行，结果经 Outbox 自动显示。" : "Words 已停用，历史任务仅供查看。",
    };
  });
}
