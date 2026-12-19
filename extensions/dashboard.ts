import type { DatabaseSync } from "node:sqlite";
import { readModel } from "./config.ts";
import { notes, reviews } from "./memory.ts";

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
  if (!timer || timer.paused) return "已暂停，输入 /timer resume 恢复";
  const due = Number(timer.due);
  const time = new Date(due).toLocaleTimeString("zh-CN", { hour12: false });
  const seconds = Math.ceil((due - now) / 1000);
  const left = seconds > 60 ? `${Math.ceil(seconds / 60)} 分后` : `${seconds} 秒后`;
  return `${time} · ${seconds > 0 ? left : "现在"}`;
}

export function dashboard(db: DatabaseSync, answering: boolean, tool: string, mainModel: string) {
  const h = heartbeat(db)!;
  const now = Date.now();
  const words = reviews(db, now);
  const due = words.filter((w) => !w.mastered && w.due <= now).length;
  const learned = words.filter((w) => w.mastered).length;
  const count = db.prepare("SELECT count(*) AS n FROM inbox WHERE status=?");
  const waiting = Number(count.get("waiting")!.n);
  const running = Number(count.get("running")!.n);
  const pending = Number(count.get("pending")!.n);
  const unread = Number(db.prepare("SELECT count(*) AS n FROM outbox WHERE status='unread'").get()!.n);
  const name = notes(db).name ?? "我";
  let status = "💤 睡觉中";
  if (waiting) status = "✋ 等你批准";
  else if (running) status = "⚙️ 干活中" + (tool ? ` · ${tool}` : "");
  else if (answering) status = "✏️ 答题中";
  else if (unread) status = "📮 有信";
  if (status !== h.state || tool !== h.detail) {
    db.prepare("UPDATE heartbeat SET state=?, detail=? WHERE name='main'").run(status, tool);
  }
  const seconds = Math.floor((now - h.started) / 1000);
  const uptime = seconds < 60 ? `${seconds}秒` : `${Math.floor(seconds / 60)}分`;
  return [
    `╭─ ✦ ${name}的常驻智能体   ${state({ ...h, state: status }, now)} · 运行 ${uptime}`,
    `│ 单词 ${words.length} 个 · 到期 ${due} · 已掌握 🎓 ${learned}    下次检查 ${timerText(db, now)}`,
    `│ 模型  主 ${mainModel} · 子 ${readModel("worker-subagent")}`,
    `╰─ 📮 ${unread} 封未读   ✋ ${waiting} 等批准   ⚙️ ${running} 执行中   排队 ${pending}    ${h.beats % 2 ? "♥" : "♡"} 心跳 ${h.beats}`,
  ];
}
