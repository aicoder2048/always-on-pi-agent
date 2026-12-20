import type { DatabaseSync } from "node:sqlite";
import type { Card, Row } from "./cards.ts";
import { permissions } from "./config.ts";
import type { Task } from "./prompts.ts";
import type { Word } from "./words.ts";

export function toolRules(): Row[] {
  const rules = Object.entries(permissions());
  const group = (rule: string) =>
    rules
      .filter(([, value]) => value === rule)
      .map(([key]) => key)
      .join(" · ") || "无";
  return [
    { label: "放行 allow", text: group("allow"), tone: "success" },
    { label: "审批 ask", text: group("ask"), tone: "warning" },
    { label: "禁用 deny", text: group("deny"), tone: "muted" },
  ];
}

export function permissionCard(db: DatabaseSync): Card {
  const waiting = db.prepare("SELECT COUNT(*) AS n FROM inbox WHERE status='waiting'").get()!.n;
  return {
    title: "权限 · 工具使用规则",
    badge: `${waiting} 项待审批`,
    rows: [
      { label: "主 Agent", text: "enqueue_task · 接收请求，提交到 Inbox" },
      { label: "子 Agent", text: "下次执行任务时按以下规则使用工具" },
      { label: "主动闲聊", text: "只生成文字，不开放任何工具。" },
      ...toolRules(),
    ],
    hint: "/approvals 核对待审批动作    每次批准只对同一任务的同一组参数有效",
  };
}

export function outsideBook(quiz: Word[], book: Word[]) {
  return quiz.some(({ word, meanings }) => {
    const key = word.toLowerCase();
    const entry = book.find((item) => item.word.toLowerCase() === key);
    return !entry || !entry.meanings.some((meaning) => meanings.includes(meaning));
  });
}

export function describeOutput(db: DatabaseSync, kind: string, jobId: number, book: Word[]) {
  if (kind === "quiz") {
    const job = db.prepare("SELECT payload FROM inbox WHERE id=?").get(jobId)!;
    const task: Task = JSON.parse(String(job.payload));
    if (task.kind === "quiz") {
      const oldQuiz = outsideBook(task.words, book);
      return {
        name: oldQuiz ? "旧词表练习题" : "练习题",
        text: oldQuiz ? `${task.words.length} 道旧题` : `${task.words.length} 题待答`,
        oldQuiz,
      };
    }
  }
  if (kind === "smalltalk") return { name: "主动闲聊", text: "主动闲聊", oldQuiz: false };
  const name = kind === "approval" ? "审批请求" : kind === "feedback" ? "批改结果" : "教练回复";
  return { name, text: name, oldQuiz: false };
}

export function outboxCard(db: DatabaseSync, book: Word[]): Card {
  const unread = db
    .prepare(
      `
    SELECT kind, job_id, strftime('%m-%d %H:%M', created/1000, 'unixepoch', 'localtime') AS time
    FROM outbox WHERE status='unread' ORDER BY id
  `,
    )
    .all();
  const rows = unread.map((item, i) => {
    const output = describeOutput(db, String(item.kind), Number(item.job_id), book);
    return {
      label: i ? `第 ${i + 1} 项` : "下一项",
      text: item.kind === "quiz" ? output.name + " · " + output.text : output.name,
      detail: String(item.time),
    };
  });
  return {
    title: "Outbox · 待查看",
    badge: `${rows.length} 项未读`,
    rows: rows.length ? rows : [{ text: "暂时没有新输出。" }],
    hint: rows.length ? "仅预览，未标记已读    /outbox 打开下一项" : "/status 查看任务    /quiz 请求练习",
  };
}
