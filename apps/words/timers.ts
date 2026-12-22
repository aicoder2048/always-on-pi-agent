import { expireSmalltalk, transaction, studyPlan } from "./database/access.ts";
import { queries } from "./database/queries.ts";
import type { Words as WordsStore } from "./database/access.ts";
import type { Card } from "../../channels/tui/cards.ts";

import { ladder } from "./ui/learning.ts";
import { type Unit } from "./database/memory.ts";
import { chatBlocker, chatSettings, type ChatActivity } from "./smalltalk.ts";

function schedule(db: WordsStore, id: "review" | "smalltalk") {
  const row = queries.timer(db, id);
  return row && { paused: Boolean(row.paused), due: Number(row.due), interval: Number(row.every_ms) };
}

export function timerSettings(db: WordsStore, unit: Unit) {
  const review = schedule(db, "review");
  const chat = schedule(db, "smalltalk");
  return {
    unit,
    review: review ?? { paused: true, due: null, interval: null },
    chat: { paused: chat?.paused ?? true, due: chat?.due ?? null, ...chatSettings(db, unit) },
  };
}

export function timerState(db: WordsStore, id: "review" | "smalltalk", now = Date.now()) {
  const row = schedule(db, id);
  if (!row) return { paused: true, clock: "未启动", text: "未启动" };
  const ms = row.interval;
  const interval = ms % 3_600_000 === 0 ? `每 ${ms / 3_600_000} 小时` : `每 ${ms / 60_000} 分钟`;
  const frequency = id === "review" ? (ms === 86_400_000 ? "每天 19:00" : "每分钟") : interval;
  if (row.paused) return { paused: true, clock: "暂停", text: "已暂停 · " + frequency };
  const due = row.due;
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

type ChatControls = ChatActivity & { cancelChat?: () => void };

function configureChat(db: WordsStore, unit: Unit, action: string, controls: ChatControls) {
  if (!action) return;
  if (action === "pause") {
    transaction(db, () => {
      queries.pauseChat(db);
      expireSmalltalk(db);
    });
    controls.cancelChat?.();
  } else if (action === "resume") {
    queries.resumeChat(db, Date.now());
  } else if (action === "strict" || action === "relaxed") {
    queries.policy(db, action, unit);
  } else if (action === "now") {
    const reason = chatBlocker(db, unit, controls);
    if (reason) return reason;
    queries.chatDue(db, Date.now());
  } else if (action === "every" || action.startsWith("every ")) {
    const match = /^every ([1-9]\d*)([mh])$/.exec(action);
    const ms = match ? Number(match[1]) * (match[2] === "m" ? 60_000 : 3_600_000) : null;
    if (action !== "every default" && (!ms || ms > 86_400_000)) return "请输入 1 分钟到 24 小时的整数间隔。";
    transaction(db, () => {
      queries.setInterval(db, ms, unit);
      const { interval } = chatSettings(db, unit);
      queries.reschedule(db, interval, Date.now() + interval);
    });
  } else {
    return "请在 Words 网页的设置中调整闲聊。";
  }
}

export function timerCard(
  db: WordsStore,
  unit: Unit,
  args: string,
  controls: ChatControls = {},
): Card | string {
  const [command, ...rest] = args.trim().split(/\s+/);
  if (command === "chat") {
    const error = configureChat(db, unit, rest.join(" "), controls);
    if (error) return error;
  } else if (command) {
    if (rest.length || (command !== "pause" && command !== "resume"))
      return "请在 Words 网页的设置中暂停或恢复复习及闲聊。";
    queries.pauseReview(db, Number(command === "pause"));
  }
  const chat = timerState(db, "smalltalk");
  const { policy, custom } = chatSettings(db, unit);
  const badge = unit === "day" ? "日常" : "演示";
  const rule = policy === "relaxed" ? "宽松 · 有未读练习也可聊，其他未读仍跳过" : "严格 · 有未读输出就跳过";
  if (command === "chat") {
    const reason = chatBlocker(db, unit, controls);
    return {
      title: "Timer · 主动闲聊",
      table: true,
      badge,
      rows: [
        { label: "频率", text: chat.text, detail: custom ? "自定义" : "默认" },
        { label: "触发条件", text: rule },
        {
          label: "当前状态",
          text:
            reason ??
            (rest[0] === "now" ? "已安排立即试聊，请暂时留空输入框。" : "空闲 · 到点时调用子 Agent"),
          tone: reason ? "warning" : "success",
        },
        { label: "调整条件", text: "设置中选择宽松或严格" },
        { label: "调整间隔", text: "设置中填写分钟数或恢复默认" },
      ],
      hint: "用 /aoa:words open 打开网页设置",
    };
  }
  const { due, available } = studyPlan(db);
  const review = timerState(db, "review");
  return {
    title: "Timer · 定时安排",
    table: true,
    badge,
    rows: [
      { label: "定时复习", text: review.text, tone: review.paused ? "muted" : "success" },
      { label: "复习间隔", text: ladder(unit) },
      { label: "到期时间", text: "上次判题时间 + 当前轮次的复习间隔" },
      {
        label: "本册计划",
        text: `到期 ${due} 词 · 可学新词 ${available} 个 · 先复习再补新词，每组最多 5 题。`,
      },
      { label: "主动闲聊", text: chat.text, tone: chat.paused ? "muted" : "success" },
      { label: "触发条件", text: rule },
    ],
    hint: "用 /aoa:words open 打开网页设置",
  };
}
