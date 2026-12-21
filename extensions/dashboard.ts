import type { DatabaseSync } from "node:sqlite";
import { timerState } from "./timers.ts";
import type { Card } from "./cards.ts";
import type { Word } from "./words.ts";
import { describeOutput, outsideBook } from "./inspection.ts";
import { agentName, wordsEnabled } from "./config.ts";
import { summary } from "./learning.ts";
import { intervals, notes, studyPlan, type Review, type Unit } from "./memory.ts";
export { renderDashboard, renderFooter, renderHeader, renderStats } from "./dashboard-view.ts";

export const heartbeatMs = 3_000;
export const heartbeatTimeoutMs = 12_000;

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
  if (now - h.beat > heartbeatTimeoutMs) return "😵 晕倒了";
  return h.state;
}

export function heartbeatCard(db: DatabaseSync, now = Date.now()): Card {
  const h = heartbeat(db);
  const clock = (time: number) => new Date(time).toTimeString().slice(0, 8);
  const title = `${agentName} · 心跳`;
  const badge = `快照 ${clock(now)}`;
  if (!h?.pid) {
    return { title, badge, table: true, rows: [{ label: "状态", text: h ? state(h, now) : "暂无记录" }] };
  }
  const age = Math.max(0, now - h.beat);
  const overdue = age > heartbeatTimeoutMs;
  const chat = wordsEnabled() ? timerState(db, "smalltalk", now).text + " · /timer chat" : "随 Words 停用";
  const health = overdue ? "心跳超时 · " : h.beats ? "心跳正常 · " : "";
  const seconds = Math.max(0, Math.floor((now - h.started) / 1000));
  const elapsed = seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
  return {
    title,
    badge,
    table: "paired",
    rows: [
      {
        label: "当前状态",
        text: `${health}${state(h, now)} · PID ${h.pid}`,
        tone: overdue ? "warning" : "success",
      },
      {
        label: "上次心跳",
        text: h.beats ? `${clock(h.beat)} · ${Math.floor(age / 1000)} 秒前` : "等待首次心跳",
      },
      { label: "本次运行", text: `累计 ${h.beats} 次 · 已运行 ${elapsed}` },
      {
        label: "活性检测",
        text: `主循环每 ${heartbeatMs / 1000} 秒写入 SQLite，超过 ${heartbeatTimeoutMs / 1000} 秒未更新即超时`,
      },
      { label: "面板指示", text: "♥ 和 ♡ 随心跳交替，心跳不调用模型。" },
      { label: "主动闲聊", text: chat },
    ],
    hint: "界面卡住时，在另一终端运行 just status 查看心跳。",
  };
}

export function origin(kind: string, source: string) {
  if (kind === "smalltalk") return "定时器 → 子 Agent 主动闲聊";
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
  ["cancelled", "已取消"],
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

function learningMetrics(words: Review[], now: number) {
  const rounds = intervals.map(() => 0);
  for (const word of words) {
    if (!word.fresh && !word.mastered) rounds[word.stage]++;
  }
  return { book: summary(words, now), rounds };
}

export function statsSnapshot(db: DatabaseSync, unit: Unit, now = Date.now()) {
  const { words, bookTitle, used, limit } = studyPlan(db, now);
  return {
    title: `学习概览 · ${new Date(now).toTimeString().slice(0, 8)}`,
    unit,
    plan: { bookTitle, used, limit },
    ...learningMetrics(words, now),
  };
}

export function dashboard(
  db: DatabaseSync,
  phase: Phase,
  tool: string,
  unit: Unit,
  now = Date.now(),
  answering?: Word[],
  sheet?: { index: number; total: number; whole?: boolean },
) {
  const h = heartbeat(db)!;
  const plan = studyPlan(db, now);
  const { words, limit, available } = plan;
  const { book, rounds } = learningMetrics(words, now);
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
  const first = output[0];
  const preview = first ? describeOutput(db, String(first.kind), Number(first.job_id), words) : undefined;
  const next = preview?.name;
  const oldQuiz = preview?.oldQuiz;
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
    : "用户请求 · 定时出题与闲聊 · 交卷判题 → 子 Agent";
  const timer = timerState(db, "review", now);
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
        hint: "/done 跳过旧题，再用 /quiz 练新词表    回车提交本题",
      };
    if (phase === "answering")
      return {
        headline:
          sheet && !sheet.whole ? `正在答第 ${Math.min(sheet.index + 1, sheet.total)} / ${sheet.total} 题` : "正在答题",
        detail: sheet?.whole ? "按题号一次输入全部答案，按回车交卷。" : "回车提交本题，答完最后一题自动交卷。",
        hint: sheet?.whole ? "回车交卷    /quiz 看全部题目    /done 退出" : "/skip 跳过    /back 上一题    /quiz 看全部题目    /done 退出",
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
        hint: "/outbox 打开旧练习题    /done 跳过    /quiz 练新词表",
      };
    if (first)
      return {
        headline: `${next}已就绪`,
        detail: first.kind === "info" ? "空闲时会自动显示，也可以输入 /outbox 查看。" : `输入 /outbox 查看${next}。`,
        hint: `/outbox 查看${next}`,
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
        hint: "/quiz 现在出题",
      };
    if (book.learned === book.total)
      return {
        headline: "整本词都掌握了",
        detail: "输入 /add 添加新词。",
        hint: "本册全部掌握！   /add 加词",
      };
    if (book.fresh)
      return {
        headline: limit ? "今天的新词计划已完成" : "当前只复习旧词",
        detail: nextDue ? `下次复习 · ${nextDue}` : limit ? "明天再来学新词。" : "暂无到期词。",
        hint: "/progress 看学习计划",
      };
    return {
      headline: `下次复习 · ${nextDue}`,
      detail: "输入 /progress 查看每个词的计划。",
      hint: "/progress 下次复习",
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
    plan,
    book,
    rounds,
    flow,
    timer,
    chat: timerState(db, "smalltalk", now),
    waiting,
    pending: pending.length,
    running: !!current,
    sheet: phase === "answering" ? sheet : undefined,
    ...guidance(),
    unread: output.length,
    preview: preview?.text,
    next,
    oldQuiz,
  };
}
