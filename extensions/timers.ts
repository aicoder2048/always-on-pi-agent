import type { DatabaseSync } from "node:sqlite";
import type { Card } from "./cards.ts";
import { expireSmalltalk, transaction } from "./db.ts";
import { ladder } from "./learning.ts";
import { studyPlan, type Unit } from "./memory.ts";

export function timerState(db: DatabaseSync, id: "review" | "smalltalk", now = Date.now()) {
  const row = db.prepare("SELECT paused, due, every_ms FROM timers WHERE id=?").get(id);
  if (!row) return { paused: true, clock: "未启动", text: "未启动" };
  const ms = Number(row.every_ms);
  const interval = ms % 3_600_000 === 0 ? `每 ${ms / 3_600_000} 小时` : `每 ${ms / 60_000} 分钟`;
  const frequency = id === "review" ? (ms === 86_400_000 ? "每天 19:00" : "每分钟") : interval;
  if (row.paused) return { paused: true, clock: "暂停", text: "已暂停 · " + frequency };
  const due = Number(row.due);
  const clock = new Date(due).toTimeString().slice(0, 8);
  const seconds = Math.ceil((due - now) / 1000);
  const minutes = Math.ceil(seconds / 60);
  const left =
    seconds >= 3600
      ? `${Math.floor(minutes / 60)} 小时${minutes % 60 ? " " + (minutes % 60) + " 分" : ""}后`
      : seconds > 60
        ? `${minutes} 分后`
        : seconds > 0
          ? `${seconds} 秒后`
          : "现在";
  return { paused: false, clock, text: `${frequency} · 下次 ${clock} · ${left}` };
}

export function timerCard(
  db: DatabaseSync,
  unit: Unit,
  args: string,
  cancelChat?: () => void,
): Card | string {
  const parts = args.trim().split(/\s+/);
  const id = parts[0] === "chat" ? "smalltalk" : "review";
  if (id === "smalltalk") parts.shift();
  const action = parts.join(" ");
  if (action && action !== "pause" && action !== "resume")
    return "用 /timer 查看。复习用 /timer pause 或 /timer resume，闲聊用 /timer chat pause 或 /timer chat resume。";
  if (action === "pause" && id === "smalltalk") {
    transaction(db, () => {
      db.exec("UPDATE timers SET paused=1 WHERE id='smalltalk'");
      expireSmalltalk(db);
    });
    cancelChat?.();
  } else if (action === "resume" && id === "smalltalk") {
    db.prepare("UPDATE timers SET paused=0, due=?+every_ms WHERE id='smalltalk' AND paused=1").run(
      Date.now(),
    );
  } else if (action) {
    db.prepare("UPDATE timers SET paused=? WHERE id=?").run(Number(action === "pause"), id);
  }
  const { due, available } = studyPlan(db);
  const review = timerState(db, "review");
  const chat = timerState(db, "smalltalk");
  return {
    title: "Timer · 定时安排",
    table: true,
    badge: unit === "day" ? "日常" : "演示",
    rows: [
      { label: "定时复习", text: review.text, tone: review.paused ? "muted" : "success" },
      { label: "复习间隔", text: ladder(unit) },
      { label: "到期时间", text: "上次判题时间 + 当前轮次的复习间隔" },
      {
        label: "本册计划",
        text: `到期 ${due} 词 · 可学新词 ${available} 个 · 先复习再补新词，每组最多 5 题。`,
      },
      { label: "主动闲聊", text: chat.text, tone: chat.paused ? "muted" : "success" },
      { label: "触发条件", text: "空闲时调用子 Agent。忙碌或有未读输出时跳过。" },
    ],
    hint: `/timer ${review.paused ? "resume 恢复" : "pause 暂停"}复习    /timer chat ${chat.paused ? "resume 恢复" : "pause 暂停"}闲聊`,
  };
}

export function completeTimer(prefix: string) {
  const input = prefix.trimStart();
  const chat = input.startsWith("chat ");
  const choices = chat ? ["pause", "resume"] : ["pause", "resume", "chat "];
  const items = choices
    .map((label) => ({
      label: label.trim(),
      value: (chat ? "chat " : "") + label,
      description: chat || label === "chat " ? "主动闲聊" : "定时复习",
    }))
    .filter((item) => item.value.startsWith(input) && item.value !== input);
  return items.length ? items : null;
}
