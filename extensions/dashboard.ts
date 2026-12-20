import type { DatabaseSync } from "node:sqlite";
import type { Word } from "./words.ts";
import type { Task } from "./prompts.ts";
import { agentName } from "./config.ts";
import { summary } from "./learning.ts";
import { intervals, notes, studyPlan, type Unit } from "./memory.ts";
export { renderDashboard, renderFooter, renderHeader } from "./dashboard-view.ts";

export type Heartbeat = {
  pid: number | null;
  state: string;
  detail: string;
  beat: number;
  beats: number;
  started: number;
};

export function heartbeat(db: DatabaseSync) {
  return db.prepare("SELECT * FROM heartbeat WHERE name='main'").get() as Heartbeat | undefined;
}

export function state(h: Heartbeat, now: number) {
  if (!h.pid) return "已退出";
  if (now - h.beat > 12_000) return "😵 晕倒了";
  return h.state;
}

export function timerText(db: DatabaseSync, now = Date.now()) {
  const timer = db.prepare("SELECT due, paused FROM timers WHERE id='review'").get();
  if (!timer || timer.paused) return "已暂停 · /timer resume 恢复";
  const due = Number(timer.due);
  const time = new Date(due).toTimeString().slice(0, 8);
  const seconds = Math.ceil((due - now) / 1000);
  const left = seconds > 60 ? `${Math.ceil(seconds / 60)} 分后` : `${seconds} 秒后`;
  return `下次检查 ${time} · ${seconds > 0 ? left : "现在"}`;
}

export function origin(kind: string, source: string) {
  if (kind === "grade") return "学生交卷 → 子 Agent 判题";
  if (kind === "chat_task") return "用户请求 → 子 Agent 执行";
  if (source === "timer") return "定时器 → 子 Agent 出题";
  if (source === "command") return "/quiz → 子 Agent 出题";
  if (source === "chat") return "用户请求 → 子 Agent 出题";
  return "子 Agent 出题";
}

type Phase = "idle" | "answering" | "grading";

const taskStates = new Map([
  ["pending", "排队中"],
  ["running", "执行中"],
  ["waiting", "待批准"],
  ["done", "已完成"],
  ["denied", "已拒绝"],
  ["failed", "失败"],
]);

function recentTasks(db: DatabaseSync) {
  return db
    .prepare(
      `
    SELECT id, kind, json_extract(payload, '$.source') AS source, status,
      strftime('%m-%d %H:%M', created / 1000, 'unixepoch', 'localtime') AS time
    FROM inbox ORDER BY id DESC LIMIT 3
  `,
    )
    .all()
    .map((row) => ({
      id: Number(row.id),
      time: String(row.time),
      source: origin(String(row.kind), String(row.source)),
      state: taskStates.get(String(row.status)) ?? String(row.status),
    }));
}

function outsideBook(quiz: Word[], book: Word[]) {
  return quiz.some(({ word, meanings }) => {
    const key = word.toLowerCase();
    const entry = book.find((item) => item.word.toLowerCase() === key);
    return !entry || !entry.meanings.some((meaning) => meanings.includes(meaning));
  });
}

export function dashboard(
  db: DatabaseSync,
  phase: Phase,
  tool: string,
  unit: Unit,
  now = Date.now(),
  answering?: Word[],
) {
  const h = heartbeat(db)!;
  const { bookTitle, words, used, limit, available } = studyPlan(db, now);
  const book = summary(words, now);
  const memo = notes(db);
  const earliest = words.reduce(
    (time, w) => (w.fresh || w.mastered ? time : Math.min(time, w.due)),
    Infinity,
  );
  const queue = db
    .prepare(
      `
    SELECT id, kind, json_extract(payload, '$.source') AS source, status
    FROM inbox WHERE status IN ('waiting', 'running', 'pending')
    ORDER BY status='running' DESC, id
  `,
    )
    .all();
  const approval = queue.find((job) => job.status === "waiting");
  const current = queue.find((job) => job.status === "running");
  const pending = queue.filter((job) => job.status === "pending");
  const waiting = queue.filter((job) => job.status === "waiting").length;
  const output = db.prepare("SELECT kind, job_id FROM outbox WHERE status='unread' ORDER BY id").all();
  const first = output[0]?.kind;
  const nextJob = output[0]?.job_id;
  let next = first === "approval" ? "审批请求" : first === "feedback" ? "批改结果" : "回复";
  let oldQuiz = false;
  if (first === "quiz") {
    const job = db.prepare("SELECT payload FROM inbox WHERE id=?").get(nextJob)!;
    const quiz: Task = JSON.parse(String(job.payload));
    oldQuiz = quiz.kind === "quiz" && outsideBook(quiz.words, words);
    next = oldQuiz ? "旧词表练习题" : "练习题";
  }
  let status = "待命";
  if (waiting) status = "等你批准";
  else if (current) status = "执行中" + (tool ? ` · ${tool}` : "");
  else if (phase === "answering") status = "答题中";
  else if (phase === "grading") status = "待批改";
  else if (first) status = "有新输出";
  if (status !== h.state || tool !== h.detail) {
    db.prepare("UPDATE heartbeat SET state=?, detail=? WHERE name='main'").run(status, tool);
  }
  const job = current ?? pending[0] ?? approval;
  const flow = job
    ? `#${job.id}  ${origin(String(job.kind), String(job.source))}`
    : "用户请求 · 定时出题 · 交卷判题 → 子 Agent";
  const timer = timerText(db, now);
  const dueAt = Number.isFinite(earliest) && earliest > now ? new Date(earliest) : undefined;
  const nextDue =
    dueAt &&
    (dueAt.toDateString() === new Date(now).toDateString()
      ? dueAt.toTimeString().slice(0, 8)
      : `${dueAt.getMonth() + 1} 月 ${dueAt.getDate()} 日`);
  function guidance() {
    if (approval)
      return {
        headline: "有操作需要你批准",
        detail: "先用 /approvals 核对工具和参数。",
        hint: `/approvals 核对任务 #${approval.id}    /approve ${approval.id} 批准    /deny ${approval.id} 拒绝`,
      };
    if (phase === "answering" && answering && outsideBook(answering, words))
      return {
        headline: "正在答旧词表的题",
        detail: "可以继续作答，也可以跳过这组题。",
        hint: "/done 跳过旧题，再用 /quiz 练新词表    回车提交旧题",
      };
    if (phase === "answering")
      return {
        headline: "正在答题",
        detail: "用 | 分隔答案，按回车一起提交。",
        hint: "回车交卷    /quiz 重看题目    /done 退出",
      };
    if (phase === "grading")
      return {
        headline: "已交卷",
        detail: "批改完成后，订正卡会自动出现。",
        hint: "交卷已进入 Inbox，子 Agent 批改后自动展示    /status 查看",
      };
    if (oldQuiz)
      return {
        headline: "旧词表练习题已就绪",
        detail: "可以做完旧题，也可以跳过。",
        hint: `/outbox 打开旧练习题 #${nextJob}    /done 跳过    /quiz 练新词表`,
      };
    if (first)
      return {
        headline: `${next}已就绪`,
        detail: `输入 /outbox 查看任务 #${nextJob} 的输出。`,
        hint: `/outbox 查看${next}    /status 查看任务来源`,
      };
    if (job)
      return {
        headline: "教练正在处理任务",
        detail: "输入 /status 查看处理进度。",
        hint: "任务处理中    /status 查看进度",
      };
    if (!book.total)
      return {
        headline: "先添加一个单词",
        detail: "试试 /add apple: 苹果",
        hint: "/add apple: 苹果    或在终端运行 just words 选择词表",
      };
    if (book.due || available)
      return {
        headline: `到期复习 ${book.due} 词 · 可学新词 ${available} 个`,
        detail: "/quiz 先复习再学新词，每组最多 5 题。",
        hint: "/quiz 现在出题    /progress 看进度    /agent 四大基石",
      };
    if (book.learned === book.total)
      return {
        headline: "整本词都掌握了",
        detail: "输入 /add 添加新词。",
        hint: "本册全部掌握！   /add 加词    /progress 看进度",
      };
    if (book.fresh)
      return {
        headline: limit ? "今天的新词计划已完成" : "当前只复习旧词",
        detail: nextDue ? `下次复习 · ${nextDue}` : limit ? "明天再来学新词。" : "暂无到期词。",
        hint: "/progress 看学习计划    /timer 定时检查    /agent 四大基石",
      };
    return {
      headline: `下次复习 · ${nextDue}`,
      detail: "输入 /progress 查看每个词的计划。",
      hint: "/progress 下次复习    /timer 定时检查    /agent 四大基石",
    };
  }
  const seconds = Math.floor((now - h.started) / 1000);
  return {
    title: `${agentName} · ${memo.name ?? "我"}的常驻智能体`,
    noteCount: Object.keys(memo).length,
    nextDue,
    status: state({ ...h, state: status }, now),
    uptime: seconds < 60 ? `${seconds}秒` : `${Math.floor(seconds / 60)}分`,
    pulse: `${h.beats % 2 ? "♥" : "♡"} ${h.beats}`,
    unit,
    recent: recentTasks(db),
    bookTitle,
    book,
    daily: { used, limit, available },
    rounds: intervals.map((_, i) => words.filter((word) => !word.fresh && word.stage === i).length),
    flow,
    timer,
    waiting,
    pending: pending.length,
    running: !!current,
    ...guidance(),
    unread: output.length,
    nextJob,
    next,
    oldQuiz,
  };
}
