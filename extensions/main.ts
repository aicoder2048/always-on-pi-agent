import type { DatabaseSync } from "node:sqlite";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { agentName, mainPrompt, readModel } from "./config.ts";
import { bookBrowser } from "./book-browser.ts";
import { bookLayout } from "./book-grid.ts";
import { CommandEditor } from "./command-editor.ts";
import { memoryCard } from "./memory-card.ts";
import { outboxCard, permissionCard } from "./inspection.ts";
import { agentCard, completeAgent, inspectCommand } from "./agent.ts";
import { clean, renderCard, type Card } from "./cards.ts";
import { completeTimer, timerCard } from "./timers.ts";
import { notebook, quizCard, feedbackCard, pageSize } from "./learning.ts";
import {
  dashboard,
  heartbeatCard,
  heartbeatMs,
  origin,
  renderDashboard,
  renderFooter,
  renderHeader,
  renderStats,
  statsSnapshot,
} from "./dashboard.ts";
import { decide, enqueue, openDb, takeMail } from "./db.ts";
import { initialize, queueQuiz, tick } from "./loop.ts";
import { notes, remember, reviews, studyPlan, type Review } from "./memory.ts";
import type { Task } from "./prompts.ts";
import { addWord, parseWords } from "./words.ts";

type Round = { quiz: string; words: Review[]; gradeId?: number };

type Display = Card | string | ReturnType<typeof statsSnapshot>;

function complete(options: string[], prefix: string) {
  if (options.includes(prefix.trim())) return null;
  const matches = options.filter((value) => value.startsWith(prefix.trimStart()));
  return matches.length ? matches.map((value) => ({ value, label: value })) : null;
}

export default function main(pi: ExtensionAPI) {
  const unit = process.env.AOA_UNIT === "minute" ? "minute" : "day";
  let db: DatabaseSync;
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
  pi.registerMessageRenderer<Card>("smalltalk", (message, _, theme) => {
    const card = message.details;
    if (!card) return;
    return { render: (width) => renderCard(card, theme, width), invalidate() {} };
  });
  function say(body: string) {
    pi.sendMessage<Card>(
      {
        customType: "smalltalk",
        content: `「${agentName}主动闲聊」${body}`,
        display: true,
        details: {
          title: `${agentName} · 闲聊`,
          badge: "Timer → Inbox → Worker → Outbox",
          rows: [{ text: body }],
          hint: "直接输入就能接着聊    /timer chat pause 暂停闲聊",
        },
      },
      { triggerTurn: false },
    );
  }
  function show(content: Display) {
    pi.appendEntry("coach", content);
  }
  function mainModel() {
    return ctx.model
      ? `${ctx.model.provider}/${ctx.model.id}:${pi.getThinkingLevel()}`
      : readModel("main-agent");
  }
  function paint() {
    const phase = round?.gradeId ? "grading" : round ? "answering" : "idle";
    const previous = view?.plan.bookTitle;
    view = dashboard(db, phase, tool, unit, Date.now(), round?.words);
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
      render: (width) => renderHeader(view, theme, width, tui.terminal.rows),
      invalidate() {},
    }));
    ctx.ui.setWidget("coach", (tui, theme) => {
      redraw = () => tui.requestRender();
      return {
        render: (width) => renderDashboard(view, theme, width, tui.terminal.rows),
        invalidate() {},
      };
    });
    ctx.ui.setFooter((_tui, theme) => ({
      render: (width) => renderFooter(view, theme, width, mainModel()),
      invalidate() {},
    }));
  }
  function busy() {
    return ctx.mode !== "tui" || !ctx.isIdle() || !!ctx.ui.getEditorText().trim();
  }
  function deliver() {
    const request = db
      .prepare("SELECT max(id) AS id FROM outbox WHERE kind='approval' AND status='unread'")
      .get();
    if (Number(request?.id) > lastApproval) {
      lastApproval = Number(request?.id);
      ctx.ui.notify("✋ 等你批准，输入 /approvals 查看。", "warning");
    }
    if (!round && !busy()) {
      const chat = db
        .prepare(
          `
        SELECT id, body FROM outbox WHERE kind='smalltalk' AND status='unread'
        AND EXISTS (SELECT 1 FROM timers WHERE id='smalltalk' AND paused=0)
        AND NOT EXISTS (SELECT 1 FROM inbox WHERE status IN ('pending','running','waiting'))
        AND NOT EXISTS (SELECT 1 FROM outbox WHERE status='unread' AND kind!='smalltalk')
        LIMIT 1
      `,
        )
        .get();
      if (chat) {
        say(String(chat.body));
        db.prepare("UPDATE outbox SET status='read' WHERE id=?").run(chat.id);
      }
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
          { answering: !!round, busy: busy(), chatSignal: chatStop.signal },
        )
          .catch(report)
          .finally(() => {
            running = undefined;
            tool = "";
          });
      }
      deliver();
      paint();
    } catch (error) {
      report(error);
    }
  }

  pi.on("session_start", (_, context) => {
    ctx = context;
    db = openDb();
    initialize(db, unit);
    const name = notes(db).name;
    if (name && !pi.getSessionName()) pi.setSessionName(name);
    const now = Date.now();
    db.prepare("INSERT OR REPLACE INTO heartbeat VALUES ('main', ?, '启动中', '', ?, 0, ?)").run(
      process.pid,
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
    refresh = setInterval(poll, 1000);
    poll();
    if (ctx.mode === "tui") mountDashboard();
  });
  pi.on("session_shutdown", async () => {
    clearInterval(refresh);
    clearInterval(pulse);
    redraw = undefined;
    stop.abort();
    await running;
    db.prepare("UPDATE heartbeat SET pid=NULL, state='已退出' WHERE name='main'").run();
    db.close();
    round = undefined;
  });
  pi.on("session_info_changed", (event) => {
    if (event.name && notes(db).name !== event.name) remember(db, "name", event.name);
  });
  pi.on("before_agent_start", (event) => ({
    systemPrompt: mainPrompt(event.systemPrompt, notes(db).name),
  }));

  function quiz(source: "command" | "chat") {
    if (round) return "请先完成本轮，或用 /done 退出。";
    const id = queueQuiz(db, source);
    if (id) return `出题任务 #${id} 已进入 Inbox。子 Agent 出题后，用 /outbox 查看。`;
    if (view.oldQuiz)
      return "还有旧词表的题。先用 /outbox 打开，答完或用 /done 跳过，再用 /quiz 练当前词表。";
    const { due, available, used, limit } = studyPlan(db);
    if (due || available) return "上一组还在处理中或等你查看。用 /status 看进度，/outbox 看输出。";
    return `暂无到期词。今日全库已学新词 ${used}/${limit}，本册今天没有可加的新词。用 /memory 查看今日记录。`;
  }
  pi.registerTool({
    name: "enqueue_task",
    label: "交给单词教练",
    description: "提交学生的原话。要求出题时设 quiz 为 true。",
    parameters: Type.Object({ request: Type.String({ minLength: 1 }), quiz: Type.Optional(Type.Boolean()) }),
    async execute(_, { request, quiz: isQuiz }) {
      const text = isQuiz
        ? quiz("chat")
        : `请求 #${enqueue(db, { kind: "chat_task", request })} 已进入 Inbox。`;
      return { content: [{ type: "text", text }], details: {} };
    },
  });

  function answer(text: string) {
    if (!round) return;
    if (round.gradeId) return ctx.ui.notify("已交卷，等教练批改完再回答。");
    round.gradeId = enqueue(db, { kind: "grade", quiz: round.quiz, words: round.words, answer: text });
    show({
      title: "已交卷",
      badge: `Inbox  #${round.gradeId} · grade`,
      rows: [
        { label: "你的答案", text },
        { label: "判题", text: "学生交卷 → Inbox → 子 Agent 判题 → Outbox", tone: "muted" },
      ],
      hint: "结果会自动显示，无需再次提交。",
    });
    paint();
  }
  pi.on("input", (event) => {
    if (!round || event.text.trimStart().startsWith("/")) return { action: "continue" };
    answer(event.text);
    return { action: "handled" };
  });
  pi.on("user_bash", (event) => {
    if (!round) return;
    answer((event.excludeFromContext ? "!!" : "!") + event.command);
    return { result: { output: "已作为答案处理", exitCode: 0, cancelled: false, truncated: false } };
  });

  function command(
    name: string,
    description: string,
    run: (args: string) => Display | void,
    getArgumentCompletions?: (
      prefix: string,
    ) => { value: string; label: string; description?: string }[] | null,
  ) {
    pi.registerCommand(name, {
      description,
      getArgumentCompletions,
      async handler(args) {
        try {
          const result = run(args.trim());
          if (result !== undefined) show(result);
          paint();
        } catch (error) {
          ctx.ui.notify(String(error), "error");
        }
      },
    });
  }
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
  command("heartbeat", "心跳概览 · 活性、频率与超时规则", () => heartbeatCard(db));
  command("hearbeat", "心跳概览 · /heartbeat 的别名", () => heartbeatCard(db));
  command("memory", "查看记忆、今日新词和本册错词", () => memoryCard(db));
  command("permissions", "查看主 Agent 和子 Agent 的工具权限", () => permissionCard(db));
  command("remember", "记下学习特点，例如 /remember likes 恐龙", (args) => {
    const match = args.match(/^(\S+)\s+(.+)$/);
    if (!match) return "用法 /remember likes 恐龙";
    remember(db, match[1], match[2]);
    return `记住了，${match[1]} = ${match[2]}`;
  });
  command("quiz", "先复习到期词，再学新词 · 答题时重看题目", () => {
    if (round && !round.gradeId) return quizCard(round.quiz, round.words.length);
    return quiz("command");
  });
  command(
    "outbox",
    "打开下一项输出 · list 只看未读清单",
    (args) => {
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
          round = { quiz: body, words: task.words };
          return quizCard(body, task.words.length);
        }
      }
      if (kind === "smalltalk") return say(body);
      if (kind === "feedback") return feedbackCard(body);
      if (kind === "approval") return approvals();
      return { title: "教练回复", badge: "Outbox", rows: [{ text: body }] };
    },
    (prefix) => complete(["list"], prefix),
  );
  command("done", "退出答题模式", () => {
    const grading = round?.gradeId;
    round = undefined;
    return grading
      ? "已退出。批改完成后，用 /outbox 查看结果。"
      : "已退出答题模式。输入 /quiz 练习当前词表。";
  });
  function waiting() {
    return db.prepare("SELECT id, pending_action FROM inbox WHERE status='waiting' ORDER BY id").all();
  }
  function approvals(): Display {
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
  command("approvals", "核对待批准的工具和参数", approvals);
  for (const name of ["approve", "deny"]) {
    command(
      name,
      name === "approve" ? "批准这个动作" : "拒绝这个动作",
      (args) => {
        if (!/^\d+$/.test(args)) return `用法 /${name} 任务号，请先用 /approvals 查编号。`;
        decide(db, Number(args), name === "approve");
        return name === "approve" ? `已批准，任务 #${args} 重新排队。` : `已拒绝任务 #${args}。`;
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
      timerCard(db, unit, args, () => {
        chatStop.abort();
        chatStop = new AbortController();
      }),
    completeTimer,
  );
  command(
    inspectCommand,
    "智能体 · 选择 main 或 worker 查看四大基石",
    (args) => agentCard(db, mainModel(), args),
    completeAgent,
  );
  command("status", "查看 Inbox 最近 8 个任务的来源与状态", () => {
    const jobs = db
      .prepare(
        `
      SELECT id, kind, json_extract(payload, '$.source') AS source, status, attempts, error
      FROM inbox ORDER BY id DESC LIMIT 8
    `,
      )
      .all();
    if (!jobs.length) return "Inbox 暂无记录。用 /quiz 开始第一组练习。";
    return {
      title: "Inbox · 任务记录",
      badge: "最新在前",
      rows: jobs.map((job) => ({
        label: `#${job.id}`,
        text: `${origin(String(job.kind), String(job.source))} · ${job.kind} · ${job.status} · ${job.attempts} 次`,
        tone: job.status === "failed" ? "error" : job.status === "waiting" ? "warning" : undefined,
        detail: job.error ? String(job.error) : undefined,
      })),
      hint: "判题由子 Agent 执行，结果经 Outbox 自动显示。",
    };
  });
}
