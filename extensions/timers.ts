import type { DatabaseSync } from "node:sqlite";
import type { Card } from "./cards.ts";
import { expireSmalltalk, transaction } from "./db.ts";
import { ladder } from "./learning.ts";
import { studyPlan, type Unit } from "./memory.ts";
import { chatBlocker, chatSettings, type ChatActivity } from "./smalltalk.ts";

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

type ChatControls = ChatActivity & { cancelChat?: () => void };

function configureChat(db: DatabaseSync, unit: Unit, action: string, controls: ChatControls) {
  if (!action) return;
  if (action === "pause") {
    transaction(db, () => {
      db.exec("UPDATE timers SET paused=1 WHERE id='smalltalk'");
      expireSmalltalk(db);
    });
    controls.cancelChat?.();
  } else if (action === "resume") {
    db.prepare("UPDATE timers SET paused=0, due=?+every_ms WHERE id='smalltalk' AND paused=1").run(
      Date.now(),
    );
  } else if (action === "strict" || action === "relaxed") {
    db.prepare("UPDATE chat_settings SET policy=? WHERE unit=?").run(action, unit);
  } else if (action === "now") {
    const reason = chatBlocker(db, unit, controls);
    if (reason) return reason;
    db.prepare("UPDATE timers SET due=? WHERE id='smalltalk'").run(Date.now());
  } else if (action === "every" || action.startsWith("every ")) {
    const match = /^every ([1-9]\d*)([mh])$/.exec(action);
    const ms = match ? Number(match[1]) * (match[2] === "m" ? 60_000 : 3_600_000) : null;
    if (action !== "every default" && (!ms || ms > 86_400_000))
      return "请输入 1 分钟到 24 小时的整数间隔，例如 /timer chat every 5m、2h 或 default。";
    transaction(db, () => {
      db.prepare("UPDATE chat_settings SET interval_ms=? WHERE unit=?").run(ms, unit);
      const { interval } = chatSettings(db, unit);
      db.prepare("UPDATE timers SET every_ms=?, due=? WHERE id='smalltalk'").run(
        interval,
        Date.now() + interval,
      );
    });
  } else {
    return "用 /timer chat 查看闲聊设置。可选 now、relaxed、strict、every、pause 或 resume。";
  }
}

export function timerCard(
  db: DatabaseSync,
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
      return "用 /timer 查看。复习用 /timer pause 或 /timer resume，闲聊用 /timer chat。";
    db.prepare("UPDATE timers SET paused=? WHERE id='review'").run(Number(command === "pause"));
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
        { label: "调整条件", text: "/timer chat relaxed 放宽    /timer chat strict 恢复严格" },
        { label: "调整间隔", text: "/timer chat every 5m、2h 或 default（恢复默认）" },
      ],
      hint: `/timer chat ${chat.paused ? "resume 恢复" : "pause 暂停"}    /timer chat now 现在试聊`,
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
    hint: `/timer ${review.paused ? "resume 恢复" : "pause 暂停"}复习    /timer chat 调整闲聊`,
  };
}

const reviewActions = { pause: "暂停复习", resume: "恢复复习", "chat ": "调整主动闲聊" };
const chatActions = {
  pause: "暂停闲聊",
  resume: "恢复闲聊",
  relaxed: "有未读练习也可聊",
  strict: "有未读输出就跳过",
  "every ": "设置间隔",
  now: "现在试聊",
};
const intervals = {
  "1m": "每分钟",
  "5m": "每 5 分钟",
  "30m": "每 30 分钟",
  "2h": "每 2 小时",
  default: "恢复默认间隔",
};

export function completeTimer(prefix: string) {
  const input = prefix.trimStart();
  const path = input.startsWith("chat every ") ? "chat every " : input.startsWith("chat ") ? "chat " : "";
  const choices = path === "chat every " ? intervals : path ? chatActions : reviewActions;
  const items = Object.entries(choices)
    .map(([label, description]) => ({ label: label.trim(), value: path + label, description }))
    .filter((item) => item.value.startsWith(input) && item.value.trimEnd() !== input);
  return items.length ? items : null;
}
