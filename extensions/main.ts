import type { DatabaseSync } from "node:sqlite";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text, visibleWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { allowedTools, permissions, readModel, readText, skillPaths } from "./config.ts";
import { dashboard, timerText } from "./dashboard.ts";
import { decide, enqueue, openDb, takeMail } from "./db.ts";
import { initialize, queueQuiz, tick } from "./loop.ts";
import { notes, remember, reviews, type Review } from "./memory.ts";
import type { Task } from "./prompts.ts";
import { addWord, parseWords, readWords } from "./words.ts";

type Round = { quiz: string; words: Review[]; gradeId?: number };

function progressTable(words: Review[]) {
  const rows = [
    ["单词", "轮次", "下次复习", "已掌握", "上次错误"],
    ...words.map((w) => [
      w.word,
      `${w.stage}/5`,
      w.mastered ? "—" : new Date(w.due).toLocaleString("zh-CN"),
      w.mastered ? "🎓" : "否",
      w.last_mistake ?? "—",
    ]),
  ];
  const widths = rows[0].map((_, i) => Math.max(...rows.map((row) => visibleWidth(row[i]))));
  return rows
    .map((row) => row.map((s, i) => s + " ".repeat(widths[i] - visibleWidth(s))).join("  "))
    .join("\n");
}

function pillars(db: DatabaseSync, model: string) {
  const now = Date.now();
  const words = reviews(db, now);
  const memo = notes(db);
  const preview = (role: string) => readText(`prompts/${role}.system.md`).split("\n").slice(0, 3).join("\n");
  return [
    `模型  主 ${model} · 子 ${readModel("worker-subagent")}`,
    "主提示词",
    preview("main-agent").replaceAll("{学生名字}", () => memo.name ?? "我"),
    "子提示词",
    preview("worker-subagent"),
    `上下文  ${words.length} 词 · 到期 ${words.filter((w) => !w.mastered && w.due <= now).length} · 笔记 ${Object.keys(memo).length} 条`,
    `工具  主 enqueue_task · 子 ${allowedTools().join(", ") || "无"}`,
    ...Object.entries(permissions()).map(([name, rule]) => `  ${name}: ${rule}`),
    `技能  ${skillPaths().join(", ") || "无"}`,
  ].join("\n");
}

export default function main(pi: ExtensionAPI) {
  const unit = process.env.AOA_UNIT === "minute" ? "minute" : "day";
  let db: DatabaseSync;
  let ctx: ExtensionContext;
  let round: Round | undefined;
  let tool = "";
  let stop: AbortController;
  let pulse: NodeJS.Timeout;
  let refresh: NodeJS.Timeout;
  let running: Promise<void> | undefined;
  let lastApproval = 0;
  let lastError = "";

  pi.registerEntryRenderer<string>("coach", (entry) => new Text(entry.data ?? "", 1, 0));
  function show(text: string) {
    pi.appendEntry("coach", text);
  }
  function mainModel() {
    return ctx.model
      ? `${ctx.model.provider}/${ctx.model.id}:${pi.getThinkingLevel()}`
      : readModel("main-agent");
  }
  function paint() {
    const lines = dashboard(db, !!round, tool, mainModel());
    lines[0] = ctx.ui.theme.fg("accent", lines[0]);
    if (round) lines.push(round.gradeId ? "✏️ 批改中（输入 /done 退出）" : "✏️ 答题中（输入 /done 退出）");
    ctx.ui.setWidget("coach", lines);
  }
  function deliver() {
    const request = db
      .prepare("SELECT max(id) AS id FROM outbox WHERE kind='approval' AND status='unread'")
      .get();
    if (Number(request?.id) > lastApproval) {
      lastApproval = Number(request?.id);
      ctx.ui.notify("✋ 等你批准，输入 /approvals 查看。", "warning");
    }
    if (!round?.gradeId) return;
    const feedback = db
      .prepare("SELECT id, body FROM outbox WHERE job_id=? AND kind='feedback' AND status='unread'")
      .get(round.gradeId);
    if (feedback) {
      show(String(feedback.body));
      db.prepare("UPDATE outbox SET status='read' WHERE id=?").run(feedback.id);
      round = undefined;
    } else {
      const job = db.prepare("SELECT status FROM inbox WHERE id=?").get(round.gradeId);
      if (job?.status === "failed" || job?.status === "denied") {
        round = undefined;
        ctx.ui.notify("批改未完成，请用 /mail 查看原因。", "warning");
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
          { answering: !!round },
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
    }, 3000);
    refresh = setInterval(poll, 1000);
    poll();
  });
  pi.on("session_shutdown", async () => {
    clearInterval(refresh);
    clearInterval(pulse);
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
    systemPrompt: event.systemPrompt.replaceAll("{学生名字}", () => notes(db).name ?? "我"),
  }));

  function quiz() {
    if (round) return "请先完成本轮，或用 /done 退出。";
    const id = queueQuiz(db);
    return id
      ? `已经交给单词教练了，任务 #${id}。等 📮 亮起后输入 /mail。`
      : "没有到期词，或已有题目在排队或等你收信。";
  }
  pi.registerTool({
    name: "enqueue_task",
    label: "交给单词教练",
    description: "提交学生的原话。要求出题时设 quiz 为 true。",
    parameters: Type.Object({ request: Type.String({ minLength: 1 }), quiz: Type.Optional(Type.Boolean()) }),
    async execute(_, { request, quiz: isQuiz }) {
      const text = isQuiz
        ? quiz()
        : `已经交给单词教练了，任务 #${enqueue(db, { kind: "chat_task", request })}。`;
      return { content: [{ type: "text", text }], details: {} };
    },
  });

  function answer(text: string) {
    if (!round) return;
    if (round.gradeId) return ctx.ui.notify("已交卷，等教练批改完再回答。");
    round.gradeId = enqueue(db, { kind: "grade", quiz: round.quiz, words: round.words, answer: text });
    show(`已交卷  ${text}`);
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

  function command(name: string, description: string, run: (args: string) => string) {
    pi.registerCommand(name, {
      description,
      async handler(args) {
        try {
          show(run(args.trim()));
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
  command(
    "words",
    "查看单词库",
    () =>
      readWords()
        .map((w) => `${w.word}: ${w.meanings.join("、")}`)
        .join("\n") || "词表为空，用 /add 加词。",
  );
  command("progress", "查看每个词的复习进度", () => progressTable(reviews(db)));
  command("remember", "记下学习特点，例如 /remember likes 恐龙", (args) => {
    const match = args.match(/^(\S+)\s+(.+)$/);
    if (!match) return "用法 /remember likes 恐龙";
    remember(db, match[1], match[2]);
    return `记住了，${match[1]} = ${match[2]}`;
  });
  command("quiz", "现在出题", quiz);
  command("mail", "读最早的未读信件", () => {
    if (round) return "请先完成本轮，或用 /done 退出。";
    const mail = takeMail(db);
    if (!mail) return "暂无未读信件。";
    if (mail.kind === "quiz") {
      const job = db.prepare("SELECT payload FROM inbox WHERE id=?").get(mail.job_id)!;
      const task: Task = JSON.parse(String(job.payload));
      if (task.kind === "quiz") round = { quiz: mail.body, words: task.words };
    }
    return mail.body;
  });
  command("done", "退出答题模式", () => {
    round = undefined;
    return "已退出答题模式。";
  });
  command(
    "approvals",
    "查看等待批准的动作",
    () =>
      db
        .prepare("SELECT id, pending_action FROM inbox WHERE status='waiting' ORDER BY id")
        .all()
        .map((row) => `#${row.id}  ${row.pending_action}  /approve ${row.id} 或 /deny ${row.id}`)
        .join("\n") || "没有待批准的任务。",
  );
  for (const name of ["approve", "deny"]) {
    command(name, name === "approve" ? "批准这个动作" : "拒绝这个动作", (args) => {
      if (!/^\d+$/.test(args)) return `用法 /${name} 任务号，请先用 /approvals 查编号。`;
      decide(db, Number(args), name === "approve");
      return name === "approve" ? `已批准，任务 #${args} 重新排队。` : `已拒绝任务 #${args}。`;
    });
  }
  command("timer", "查看、暂停或恢复检查", (args) => {
    if (args === "pause" || args === "resume") {
      db.prepare("UPDATE timers SET paused=? WHERE id='review'").run(Number(args === "pause"));
    } else if (args) return "用法 /timer、/timer pause 或 /timer resume";
    return "下次检查  " + timerText(db);
  });
  for (const name of ["pillars", "基石"]) command(name, "查看五大基石", () => pillars(db, mainModel()));
  command(
    "status",
    "最近 8 个任务",
    () =>
      db
        .prepare("SELECT id, kind, status, attempts, error FROM inbox ORDER BY id DESC LIMIT 8")
        .all()
        .map((row) => `#${row.id} ${row.kind} · ${row.status} · 执行 ${row.attempts} 次  ${row.error ?? ""}`)
        .join("\n") || "还没有任务。",
  );
}
