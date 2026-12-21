import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
  ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { answerText, back, record, skip, startSheet, type Sheet } from "./answer-sheet.ts";
import { clean, type Card } from "./cards.ts";
import { agentName, mainPrompt, readModel, readText } from "./config.ts";
import { enqueue, transaction } from "./db.ts";
import { describeOutput } from "./inspection.ts";
import { feedbackCard, questionCard, quizCard } from "./learning.ts";
import { queueQuiz } from "./loop.ts";
import { notes, reviews, type Review, type Unit } from "./memory.ts";
import type { Task } from "./prompts.ts";
import { replyCard, replyMessage } from "./replies.ts";
import { chatBlocker } from "./smalltalk.ts";
import {
  createPiRuntime,
  openSessionManager,
  pendingSessions,
  type Attempt,
  type Runtime,
  type Preview,
} from "./sessions/index.ts";

type Display = string | Card;
type Round = {
  job: number;
  session: number;
  quiz: string;
  words: Review[];
  sheet: Sheet;
  gradeId?: number;
  detached: boolean;
};
type Mail = {
  id: number;
  job_id: number | null;
  kind: "quiz" | "feedback" | "info" | "smalltalk" | "approval";
  body: string;
  payload: string | null;
};
export type HostOptions = {
  db: DatabaseSync;
  unit: Unit;
  ctx: ExtensionContext;
  pi: ExtensionAPI;
  show(content: Display): void;
  paint(): void;
  busy(): boolean;
  quizUnavailable(): string;
  submitted(text: string, id: number): Card;
  approvals(): Display;
  enqueueTool(dispatch: (callId: string, request: string, quiz: boolean) => string): ToolDefinition;
  runtime?: Runtime;
  modelRuntime?: ModelRuntime;
};

function install(db: DatabaseSync) {
  transaction(db, () => {
    // 正常退出前记录还没有输出的定时任务。异常退出时，停用检查也要覆盖这批任务。
    db.exec("CREATE TABLE IF NOT EXISTS coach_schema(version INTEGER PRIMARY KEY, active INTEGER NOT NULL)");
    const schema = db.prepare("SELECT version FROM coach_schema").get();
    if (schema) {
      if (schema.version !== 1) throw new Error("会话练习数据库版本不兼容。");
      db.exec("UPDATE coach_schema SET active=1");
      return;
    }
    db.exec(`
      INSERT INTO coach_schema VALUES (1,1);
      CREATE TABLE coach_dispatches(
        source_key TEXT PRIMARY KEY, job_id INTEGER NOT NULL UNIQUE REFERENCES inbox(id)
      );
      CREATE TABLE coach_rounds(
        quiz_id INTEGER PRIMARY KEY REFERENCES inbox(id), session_id INTEGER NOT NULL,
        quiz TEXT NOT NULL, words TEXT NOT NULL, sheet TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('answering','grading','detached','completed','failed','abandoned','hidden')),
        grade_id INTEGER UNIQUE REFERENCES inbox(id)
      );
      CREATE UNIQUE INDEX coach_active_round ON coach_rounds((1))
        WHERE status IN ('answering','grading','detached');
    `);
  });
}

export function assertCanDisable(db: DatabaseSync) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='coach_dispatches'").get()) return;
  const pending = pendingSessions(db).map((id) => `会话 ${id}`);
  for (const row of db
    .prepare(
      `
    SELECT quiz_id,session_id FROM coach_rounds WHERE status IN ('answering','grading','detached')
  `,
    )
    .all())
    pending.push(`会话 ${row.session_id} 的练习 #${row.quiz_id}`);
  for (const row of db
    .prepare(
      `
    SELECT id AS job_id FROM inbox
    WHERE (status IN ('pending','running','waiting') OR id IN (SELECT job_id FROM outbox WHERE status='unread'))
    AND ((SELECT active FROM coach_schema) OR id IN (SELECT job_id FROM coach_dispatches))
  `,
    )
    .all())
    pending.push(`任务 #${row.job_id}`);
  if (pending.length) throw new Error(`请用 AOA_SESSIONS=on just aoa 处理完再停用。\n${pending.join("、")}`);
}

// just 在启动旧模式前执行此文件，避免 Pi 先领取仍属于会话的任务。
if (import.meta.main) {
  const db = new DatabaseSync("context/memory.db", { readOnly: true });
  try {
    assertCanDisable(db);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  } finally {
    db.close();
  }
}

function completions(values: string[], prefix: string) {
  const matches = values.filter((v) => v.startsWith(prefix.trimStart()) && v !== prefix.trim());
  return matches.length ? matches.map((value) => ({ value, label: value })) : null;
}

function card(title: string, text: string): Card {
  return { title, rows: [{ text }] };
}

function jobRef(job: number) {
  return `job:${job}`;
}

export async function openSessionHost(opts: HostOptions) {
  const { db, ctx, pi, unit, show } = opts;
  const runtime =
    opts.runtime ??
    (await createPiRuntime({
      cwd: process.cwd(),
      modelRuntime: opts.modelRuntime,
      configure(attempt) {
        if (!ctx.model) throw new Error(`请先设置${agentName}模型。`);
        return {
          model: ctx.model,
          thinkingLevel: pi.getThinkingLevel(),
          systemPrompt: mainPrompt(readText("prompts/main-agent.system.md"), notes(db).name),
          tools: [opts.enqueueTool((callId, request, quiz) => dispatch(attempt, callId, request, quiz))],
        };
      },
    }));
  install(db);
  const sm = openSessionManager({ db, root: resolve("context/sessions"), runtime });
  let target: number | undefined;
  let stream: (Attempt & { text: string; visible: boolean }) | undefined;
  let closed: Promise<void> | undefined;

  function selected() {
    return sm.snapshot().selectedId;
  }
  function active(): Round | undefined {
    const row = db
      .prepare("SELECT * FROM coach_rounds WHERE status IN ('answering','grading','detached')")
      .get();
    if (!row) return;
    return {
      job: Number(row.quiz_id),
      session: Number(row.session_id),
      quiz: String(row.quiz),
      words: JSON.parse(String(row.words)),
      sheet: JSON.parse(String(row.sheet)),
      gradeId: Number(row.grade_id) || undefined,
      detached: row.status === "detached",
    };
  }
  function round() {
    const r = active();
    return r && !r.detached && r.session === selected() ? r : undefined;
  }
  function activity() {
    const { running, queued } = sm.snapshot();
    return { busy: !!(running || queued || target || opts.busy()), answering: !!active() };
  }
  function link(key: string, job: number, session: number) {
    db.prepare("INSERT INTO coach_dispatches VALUES (?,?)").run(key, job);
    sm.bind(jobRef(job), session);
  }
  function newQuiz(key: string, session?: number) {
    const r = active();
    if (r) return `会话 ${r.session} 有未完成的练习。用 /thread open ${r.session} 返回。`;
    const job = queueQuiz(db, session ? "chat" : "command");
    if (!job) {
      const pending = db
        .prepare(
          `
        SELECT id FROM inbox WHERE kind IN ('quiz','grade') AND status IN ('pending','running','waiting')
        UNION SELECT job_id FROM outbox WHERE kind='quiz' AND status='unread' LIMIT 1
      `,
        )
        .get();
      const owner = pending && sm.lookup(jobRef(Number(pending.id)));
      return owner ? `会话 ${owner} 的练习还在处理中或等你打开。用 /outbox 查看。` : opts.quizUnavailable();
    }
    const id = session ?? sm.ensure(jobRef(job), "单词练习", "quiz");
    link(key, job, id);
    if (!session) sm.select(id);
    return `出题任务 #${job} 已进入 Inbox。子 Agent 出题后，用 /outbox 查看。`;
  }
  function dispatch(attempt: Attempt, callId: string, request: string, quiz: boolean) {
    const running = sm.snapshot().running;
    if (closed || running?.runId !== attempt.runId || running.sessionId !== attempt.sessionId)
      throw new Error("本次运行已结束。");
    const key = `tool:${attempt.eventId}:${callId}`;
    return transaction(db, () => {
      const old = db.prepare("SELECT job_id FROM coach_dispatches WHERE source_key=?").get(key);
      if (old) return `任务 #${old.job_id} 已进入 Inbox。`;
      if (quiz) return newQuiz(key, attempt.sessionId);
      const job = enqueue(db, { kind: "chat_task", request });
      link(key, job, attempt.sessionId);
      return `请求 #${job} 已进入 Inbox。`;
    });
  }
  function quiz() {
    const r = round();
    if (r && !r.gradeId) return quizCard(r.quiz, r.words.length, r.sheet);
    const before = selected();
    const result = transaction(db, () => newQuiz(`command:${randomUUID()}`));
    if (selected() !== before) divider();
    return result;
  }
  function edit(change: (sheet: Sheet) => string | Sheet): Display {
    const r = round();
    if (!r) return "现在没有在答题。用 /outbox 打开练习题。";
    if (r.gradeId) return "已交卷，等教练批改完。";
    const sheet = change(r.sheet);
    if (typeof sheet === "string") return sheet;
    const grade = transaction(db, () => {
      const saved = db
        .prepare("UPDATE coach_rounds SET sheet=? WHERE quiz_id=? AND status='answering'")
        .run(JSON.stringify(sheet), r.job);
      if (!saved.changes) throw new Error("本轮答题已结束。");
      if (!sheet.done) return;
      const answer = answerText(sheet);
      const job = enqueue(db, { kind: "grade", words: r.words, quiz: r.quiz, answer });
      link(`grade:${r.job}`, job, r.session);
      db.prepare("UPDATE coach_rounds SET status='grading',grade_id=? WHERE quiz_id=?").run(job, r.job);
      return { answer, job };
    });
    if (grade) return opts.submitted(grade.answer, grade.job);
    const note =
      sheet.index > r.sheet.index ? `第 ${sheet.index} 题 · ${sheet.answers[sheet.index - 1]}` : undefined;
    return questionCard(r.quiz, sheet, note);
  }
  function done() {
    const r = round();
    if (!r) return "现在没有在答题。";
    db.prepare("UPDATE coach_rounds SET status=? WHERE quiz_id=?").run(
      r.gradeId ? "detached" : "abandoned",
      r.job,
    );
    return r.gradeId ? "已退出。批改完成后，用 /outbox 查看结果。" : "已退出答题模式。";
  }

  function input(text: string) {
    if (closed) throw new Error("会话已关闭。");
    // Pi 已先执行注册的命令。剩下的斜杠输入不能交给宿主模型。
    if (text.trimStart().startsWith("/")) {
      ctx.ui.notify("未识别的命令，请用 /thread 查看会话。", "warning");
      return true;
    }
    const before = selected();
    const answer = round() ? edit((sheet) => record(sheet, text)) : undefined;
    if (answer === undefined) {
      transaction(db, () => {
        const id = target ?? before ?? sm.ensure(`topic:${randomUUID()}`, "聊天");
        if (before !== id) sm.select(id);
        sm.accept({ id, key: `input:${randomUUID()}`, kind: "input", text });
      });
    }
    try {
      if (selected() !== before) divider();
      show(answer ?? card("你", text));
      opts.paint();
    } catch (error) {
      ctx.ui.notify(`已保存。请用 /thread open ${selected()} 重画。\n${error}`, "error");
    }
    return true;
  }

  function unread() {
    return db
      .prepare(
        `
      SELECT o.id,o.job_id,o.kind,o.body,i.payload FROM outbox o LEFT JOIN inbox i ON o.job_id=i.id
      WHERE o.status='unread' ORDER BY o.id
    `,
      )
      .all() as Mail[];
  }
  function owner(mail: Mail) {
    if (!mail.job_id || !mail.payload) return;
    const ref = jobRef(mail.job_id);
    const bound = sm.lookup(ref);
    if (bound) return bound;
    const task: Task = JSON.parse(mail.payload);
    const title =
      task.kind === "smalltalk"
        ? "闲聊"
        : task.kind === "quiz" && task.source === "timer"
          ? "定时复习"
          : `历史任务 #${mail.job_id}`;
    return transaction(db, () => {
      db.prepare("INSERT OR IGNORE INTO coach_dispatches VALUES (?,?)").run(ref, mail.job_id);
      return sm.ensure(ref, title, task.kind);
    });
  }
  function context(mail: Mail) {
    if (mail.kind === "smalltalk") return `「${agentName}主动闲聊」${mail.body}`;
    if (mail.kind === "feedback" && mail.payload) {
      const task: Task = JSON.parse(mail.payload);
      if (task.kind === "grade")
        return replyMessage(`原题\n${task.quiz}\n学生作答\n${task.answer}\n批改\n${mail.body}`);
    }
    return replyMessage(mail.body);
  }
  function open(mail: Mail, manual: boolean) {
    const { id, job_id, kind, body, payload } = mail;
    const session = owner(mail);
    const switchTo = manual && kind !== "approval" && session;
    const preview = switchTo && switchTo !== selected() ? sm.preview(switchTo) : [];
    const practice = transaction(db, () => {
      if (!db.prepare("UPDATE outbox SET status='read' WHERE id=? AND status='unread'").run(id).changes)
        throw new Error("这项输出已经读过了。");
      if (switchTo) sm.select(switchTo);
      if (!session || kind === "approval") return;
      if (kind === "quiz") {
        const task: Task = JSON.parse(payload!);
        if (task.kind !== "quiz") throw new Error("找不到原题单。");
        if (active()) throw new Error("请先完成上一组练习。");
        const sheet = startSheet(body, task.words.length);
        db.prepare(
          `
          INSERT INTO coach_rounds(quiz_id,session_id,quiz,words,sheet,status) VALUES (?,?,?,?,?,'answering')
        `,
        ).run(job_id, session, body, JSON.stringify(task.words), JSON.stringify(sheet));
        return { sheet, count: task.words.length };
      }
      sm.accept({ id: session, key: `outbox:${id}`, kind: "context", text: context(mail) });
      if (kind === "feedback")
        db.prepare("UPDATE coach_rounds SET status='completed' WHERE grade_id=?").run(job_id);
    });
    if (switchTo) {
      divider();
      displayHistory(switchTo, preview);
    }
    if (!session) return show(card("历史输出 · 仅供查看", body));
    if (practice) {
      show(quizCard(body, practice.count, practice.sheet));
      if (practice.sheet.total > 1) show(questionCard(body, practice.sheet));
    } else if (kind === "approval") show(opts.approvals());
    else if (kind === "feedback") show(feedbackCard(body));
    else if (kind === "smalltalk") {
      show({
        ...card(`${agentName} · 闲聊`, body),
        badge: "Timer → Inbox → Worker → Outbox → TUI",
        hint: "直接输入就能接着聊    /timer chat pause 暂停闲聊",
      });
      if (!manual) target = session;
    } else show(replyCard(body));
  }
  function outbox(args: string): Display | void {
    const items = unread();
    if (!items.length) return "Outbox 暂无新输出。用 /status 查看任务。";
    if (args === "list") {
      const book = reviews(db);
      return {
        title: "Outbox · 待查看",
        rows: items.map((m) => {
          const session = owner(m);
          const desc = session ? describeOutput(db, m.kind, m.job_id!, book) : undefined;
          return {
            label: `#${m.id}`,
            text: session ? `会话 ${session} · ${desc!.name}` : "历史输出 · 仅供查看",
            detail: m.kind === "quiz" ? desc?.text : undefined,
          };
        }),
        hint: "/outbox open 输出编号    /outbox 打开下一项",
      };
    }
    const number = args.match(/^open\s+(\d+)$/);
    if (args && !number) return "用法 /outbox list 或 /outbox open 输出编号";
    const mail = number ? items.find((m) => m.id === Number(number[1])) : items[0];
    if (!mail) return "没有这项未读输出。";
    open(mail, true);
  }
  let lastReminder = 0;
  function reconcile() {
    db.exec(`
      UPDATE coach_rounds SET status=CASE
        WHEN (SELECT status FROM inbox WHERE id=grade_id)!='done' THEN 'failed'
        WHEN status='detached' THEN 'hidden'
        ELSE 'completed' END
      WHERE status IN ('grading','detached')
      AND grade_id IN (SELECT id FROM inbox WHERE status IN ('done','failed','cancelled','denied'));
    `);
  }
  function deliver() {
    reconcile();
    const items = unread().map((mail) => ({ mail, session: owner(mail) }));
    const current = selected();
    const state = activity();
    const newMail = new Set<number>();
    for (const { session, mail } of items) {
      if (session && session !== current && mail.kind !== "smalltalk" && mail.id > lastReminder) {
        newMail.add(session);
        lastReminder = mail.id;
      }
    }
    for (const id of newMail) {
      const count = items.filter((item) => item.session === id).length;
      ctx.ui.notify(`会话 ${id} 有 ${count} 项未读。用 /outbox list 查看。`, "info");
    }
    if (state.busy) return;
    const answering = round();
    const next = items.find(({ mail, session }) => {
      if (!session) return false;
      if (mail.kind === "smalltalk") return !chatBlocker(db, unit, state, mail.id);
      if (session !== current || answering) return false;
      if (mail.kind === "feedback")
        return !db
          .prepare("SELECT 1 FROM coach_rounds WHERE grade_id=? AND status='hidden'")
          .get(mail.job_id);
      return mail.kind === "info";
    });
    if (next) open(next.mail, false);
  }

  function threads(): Card {
    const counts = new Map<number, number>();
    for (const item of unread()) {
      const id = owner(item);
      if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    const { selectedId, sessions } = sm.snapshot();
    const r = active();
    return {
      title: "会话 · ▶ 当前",
      rows: sessions.length
        ? sessions.map((s) => {
            const parts = [
              new Date(s.updatedAt).toLocaleString("zh-CN"),
              `${s.unread + (counts.get(s.id) ?? 0)} 项未读`,
            ];
            if (s.storage === "unavailable") parts.push("历史不可用，请恢复备份或新建会话");
            if (s.interrupted) parts.push(`中断 · 请检查后 /thread resolve ${s.interrupted}`);
            if (r?.session === s.id)
              parts.push(r.gradeId ? "批改中" : `第 ${r.sheet.index + 1}/${r.sheet.total} 题`);
            return {
              label: `${s.id === selectedId ? "▶ " : ""}${s.id}`,
              text: s.title,
              detail: parts.join(" · "),
            };
          })
        : [{ text: "输入消息或用 /quiz 开始。" }],
      hint: "/thread new [标题]    /thread open 编号    /thread stop",
    };
  }
  function status() {
    const { selectedId, sessions } = sm.snapshot();
    const session = sessions.find((s) => s.id === (target ?? selectedId));
    if (!session) return "/thread new 开始新话题";
    const label = `${session.id} · ${session.title}`;
    if (target)
      return (
        `下一条回复给 ${label}` +
        (selectedId ? `，继续原话题用 /thread open ${selectedId}` : "，换话题用 /thread new")
      );
    if (session.storage === "unavailable") return `${label} · 请恢复历史或 /thread new`;
    if (session.interrupted) return `${label} · 已暂停，检查后 /thread resolve ${session.interrupted}`;
    return label;
  }
  function renderStream() {
    ctx.ui.setWidget(
      "thread-stream",
      stream?.visible ? [`${agentName} · ${clean(stream.text) || "思考中…"}`] : undefined,
    );
  }
  function divider() {
    target = undefined;
    if (stream) stream.visible = stream.sessionId === selected();
    renderStream();
    show(`━━━━  ${status()}  ━━━━`);
  }
  function displayHistory(id: number, preview: Preview[]) {
    for (const item of preview) {
      const heading = item.role === "assistant" ? agentName : item.role === "user" ? "你" : "历史输出";
      show(card(heading, item.text));
      if (item.role === "assistant") sm.seen(id, item.eventId);
    }
    const interrupted = sm.snapshot().sessions.find((s) => s.id === id)?.interrupted;
    if (interrupted) {
      const jobs = db
        .prepare("SELECT job_id FROM coach_dispatches WHERE source_key LIKE ?")
        .all(`tool:${interrupted}:%`)
        .map((row) => `#${row.job_id}`);
      show(
        `运行中断。已创建任务 ${jobs.join("、") || "无"}。检查后用 /thread resolve ${interrupted} 继续，需要重做时再输入。`,
      );
    }
  }
  function restore(id: number) {
    const preview = sm.preview(id);
    sm.select(id);
    divider();
    displayHistory(id, preview);
    const r = round();
    if (r && !r.gradeId)
      show(r.sheet.whole ? quizCard(r.quiz, r.words.length, r.sheet) : questionCard(r.quiz, r.sheet));
  }
  function cancel(id = selected()) {
    const run = sm.snapshot().running;
    if (!run || run.sessionId !== id) return false;
    sm.cancel(run.runId);
    return true;
  }
  function thread(args: string): Display | void {
    if (!args) return threads();
    const next = args.match(/^new(?:\s+(.+))?$/);
    if (next) {
      const name = clean(next[1] || "聊天").trim() || "聊天";
      return restore(sm.ensure(`topic:${randomUUID()}`, name));
    }
    const open = args.match(/^open\s+(\d+)$/);
    if (open) return restore(Number(open[1]));
    const stop = args.match(/^stop(?:\s+(\d+))?$/);
    if (stop)
      return cancel(stop[1] ? Number(stop[1]) : selected())
        ? "正在停止本次运行。"
        : "这个会话没有运行中的请求。";
    const resume = args.match(/^resolve\s+(\d+)$/);
    if (resume) {
      const event = Number(resume[1]);
      const { selectedId, sessions } = sm.snapshot();
      if (!sessions.some((s) => s.id === selectedId && s.interrupted === event))
        return "请先打开中断的会话，检查已有结果。";
      sm.resolve(event);
      return "已解除暂停。原请求不会自动重试。";
    }
    return "用法 /thread new [标题]、/thread open 编号、/thread stop [编号]、/thread resolve 事件编号";
  }
  const unsubscribe = sm.subscribe((event) => {
    if (closed) return;
    if (event.type === "start")
      stream = { ...event, text: "", visible: event.sessionId === selected() && !target };
    else if (event.type === "delta") {
      if (stream?.runId !== event.runId) return;
      stream.text = (stream.text + event.text).slice(-150);
    } else {
      stream = undefined;
      renderStream();
      if (event.sessionId !== selected() || target) {
        const notice =
          event.type === "completed" ? "有新回复" : event.type === "failed" ? "运行失败" : "运行中断";
        ctx.ui.notify(`会话 ${event.sessionId} ${notice}。/thread open ${event.sessionId}`, "info");
      } else if (event.type === "completed") {
        show(card(agentName, event.text));
        sm.seen(event.sessionId, event.eventId);
      } else {
        const tip = event.type === "interrupted" ? ` 用 /thread open ${event.sessionId} 检查并恢复。` : "";
        show(card("运行未完成", event.text + tip));
      }
      opts.paint();
      return;
    }
    if (stream.visible) renderStream();
  });
  return {
    round,
    activity,
    deliver,
    denied(id: number) {
      // 后台话题的拒绝结果仍留在 Outbox。
      const mail = unread().findLast((item) => item.job_id === id && item.kind === "info");
      if (mail && owner(mail) === selected()) return open(mail, false);
      return `已拒绝任务 #${id}。`;
    },
    input,
    quiz,
    outbox,
    thread,
    status,
    cancel,
    done,
    skip: () => edit(skip),
    back: () => edit(back),
    completeThread(prefix: string) {
      const { sessions, running } = sm.snapshot();
      return completions(
        [
          "new ",
          "open ",
          "stop",
          ...sessions.map((s) => `open ${s.id}`),
          ...sessions.filter((s) => s.interrupted).map((s) => `resolve ${s.interrupted}`),
          ...(running ? [`stop ${running.sessionId}`] : []),
        ],
        prefix,
      );
    },
    completeOutbox: (prefix: string) => completions(["list", ...unread().map((m) => `open ${m.id}`)], prefix),
    model: () =>
      ctx.model ? `${ctx.model.provider}/${ctx.model.id}:${pi.getThinkingLevel()}` : readModel("main-agent"),
    start() {
      reconcile();
      const { selectedId, sessions } = sm.snapshot();
      if (selectedId && sessions.some((s) => s.id === selectedId && s.storage !== "unavailable"))
        restore(selectedId);
      else show(threads());
    },
    close() {
      if (closed) return closed;
      unsubscribe();
      target = undefined;
      closed = sm.close().then(() => {
        reconcile();
        transaction(db, () =>
          db.exec(`
            INSERT OR IGNORE INTO coach_dispatches
              SELECT 'job:'||id,id FROM inbox WHERE status IN ('running','pending','waiting')
              OR id IN (SELECT job_id FROM outbox WHERE status='unread');
            UPDATE coach_schema SET active=0;
          `),
        );
      });
      ctx.ui.setWidget("thread-stream", undefined);
      return closed;
    },
  };
}
