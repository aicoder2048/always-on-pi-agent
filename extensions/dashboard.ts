import type { DatabaseSync } from "node:sqlite";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { clean, fit, type Palette } from "./cards.ts";
import { ladder, summary } from "./learning.ts";
import { notes, reviews, type Unit } from "./memory.ts";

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

export function dashboard(db: DatabaseSync, phase: Phase, tool: string, unit: Unit, now = Date.now()) {
  const h = heartbeat(db)!;
  const words = reviews(db, now);
  const book = summary(words, now);
  const memo = notes(db);
  const earliest = Math.min(...words.filter((w) => !w.mastered).map((w) => w.due));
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
  const output = db.prepare("SELECT kind FROM outbox WHERE status='unread' ORDER BY id").all();
  const first = output[0]?.kind;
  const next =
    first === "quiz"
      ? "练习题"
      : first === "approval"
        ? "审批请求"
        : first === "feedback"
          ? "批改结果"
          : "回复";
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
  let hint: string;
  if (approval)
    hint = `/approvals 核对任务 #${approval.id}    /approve ${approval.id} 批准    /deny ${approval.id} 拒绝`;
  else if (phase === "answering") hint = "回车交卷    /quiz 重看题目    /done 退出";
  else if (phase === "grading") hint = "交卷已进入 Inbox，子 Agent 批改后自动展示    /status 查看";
  else if (first) hint = `/outbox 查看${next}    /status 查看任务来源`;
  else if (job) hint = "任务处理中    /status 查看进度";
  else if (!book.total) hint = "/add apple: 苹果    或在终端运行 just words 选择词表";
  else if (book.due) hint = "/quiz 现在出题    /progress 看进度    /agent 四大基石";
  else if (book.learned === book.total) hint = "本册全部掌握！   /add 加词    /progress 看进度";
  else hint = "/progress 下次复习    /timer 定时检查    /agent 四大基石";
  const seconds = Math.floor((now - h.started) / 1000);
  return {
    title: `${memo.name ?? "我"}的常驻智能体`,
    noteCount: Object.keys(memo).length,
    nextDue,
    status: state({ ...h, state: status }, now),
    uptime: seconds < 60 ? `${seconds}秒` : `${Math.floor(seconds / 60)}分`,
    pulse: `${h.beats % 2 ? "♥" : "♡"} ${h.beats}`,
    unit,
    book,
    flow,
    timer,
    waiting,
    pending: pending.length,
    running: !!current,
    hint,
    unread: output.length,
    next,
  };
}

export function renderDashboard(d: ReturnType<typeof dashboard>, theme: Palette, width: number) {
  const fg = theme.fg.bind(theme);
  const bold = (s: string) => theme.bold(fg("accent", s));
  const dim = (s: string) => fg("muted", s);
  const compact = width < 76;
  const w = Math.max(1, Math.min(108, width) - 2);
  const row = (s: string) => truncateToWidth(" " + s, Math.min(108, width), "…");
  function split(left: string, right: string) {
    const room = w - visibleWidth(right);
    return row(room < 12 ? left : fit(left, room - 1) + " " + right);
  }
  const b = d.book;
  const length = compact ? 7 : 14;
  const filled = b.goal ? Math.round((length * b.steps) / b.goal) : 0;
  const bar = fg("success", "█".repeat(filled)) + fg("borderMuted", "░".repeat(length - filled));
  const mode = d.unit === "day" ? "按天" : "按分钟";
  const status = fg(d.waiting || d.status.includes("晕倒") ? "warning" : "success", "● " + d.status);
  const left = (label: string) => bold(fit(label, 9));
  const permission = d.waiting ? fg("warning", `${d.waiting} 项等你批准`) : dim("无待审批");
  const out = d.unread ? fg("success", `${d.unread} 项待查看 · ${d.next}`) : dim("暂无新输出");
  const timing = d.nextDue
    ? "最早到期 " + d.nextDue
    : d.unit === "day"
      ? "每天 19 点检查"
      : "每分钟检查到期词";
  const clock = d.timer.includes("已暂停") ? d.timer : d.timer + (compact ? "" : dim("    " + timing));
  const memory = compact
    ? `${d.noteCount} 条笔记 · ${b.active} 词学习中`
    : `${d.noteCount} 条笔记   ${ladder(d.unit)}`;
  const flow = compact && !d.running && !d.pending && !d.waiting ? "请求 · 定时 · 交卷 → 子 Agent" : d.flow;
  const counts = compact ? `排队 ${d.pending}` : `排队 ${d.pending} · 执行 ${Number(d.running)}`;
  const hint = d.hint
    .split(/ {2,}/)
    .reduce(
      (text, part) =>
        text && visibleWidth(text + part) + 4 > w - 2 ? text : [text, part].filter(Boolean).join("    "),
      "",
    );
  const countsWord = width >= 86 ? dim(`新词 ${b.fresh}  学习中 ${b.active}   `) : "";
  const lines = [
    split(
      bold("◆ " + clean(d.title)) + "   " + status,
      dim(`${mode}  ${compact ? "" : "运行 " + d.uptime + "   "}`) +
        fg("success", (compact ? "" : "心跳 ") + d.pulse),
    ),
    split(
      left("单词本") +
        bar +
        theme.bold(` ${b.percent}%`) +
        (compact ? "" : `  轮次 ${b.steps}/${b.goal}`) +
        `  掌握 ${b.learned}/${b.total}`,
      countsWord + fg("warning", `到期 ${b.due}`),
    ),
    split(left("Inbox") + flow, dim(counts)),
    row(left("Timer") + clock),
    row(left("Memory") + memory),
    row(left("权限") + permission + (compact ? "   " : "        ") + bold("Outbox → 你") + "  " + out),
    row(fg("borderMuted", "─".repeat(w))),
    row(bold("› ") + hint.replace(/\/[a-z]+(?: \d+)?/g, (cmd) => bold(cmd))),
  ];
  return lines;
}
