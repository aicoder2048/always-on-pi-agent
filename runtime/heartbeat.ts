import type { DatabaseSync } from "node:sqlite";
import { agentName } from "../core/config.ts";
import type { Card } from "../channels/tui/cards.ts";
import { scopedDatabase } from "./storage.ts";
import { installed, loadApp } from "./registry.ts";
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

export function setHeartbeatState(db: DatabaseSync, state: string, detail: string) {
  db.prepare("UPDATE heartbeat SET state=?, detail=? WHERE name='main'").run(state, detail);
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
  const words = loadApp("words");
  const chat = words
    ? words.timerState(scopedDatabase(db, "words"), "smalltalk", now).text + " · /aoa:timer"
    : undefined;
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
      ...(chat ? [{ label: "主动闲聊", text: chat }] : []),
      ...(installed().some((entry) => entry.active) ? [] : [{ label: "应用定时器", text: "已停用" }]),
    ],
    hint: "界面卡住时，在另一终端运行 just status 查看心跳。",
  };
}

export function origin(kind: string, source: string) {
  if (kind === "news") return "News · 调研";
  if (kind === "smalltalk") return "定时器 → 子 Agent 主动闲聊";
  if (kind === "word_delete") return "Words 网页 → 删除单词";
  if (kind === "grade") return "学生交卷 → 子 Agent 判题";
  if (kind === "chat_task") return "用户请求 → 子 Agent 执行";
  if (source === "timer") return "定时器 → 子 Agent 出题";
  if (source === "command") return "练习请求 → 子 Agent 出题";
  if (source === "chat") return "用户请求 → 子 Agent 出题";
  return kind === "quiz" ? "子 Agent 出题" : "应用任务";
}
