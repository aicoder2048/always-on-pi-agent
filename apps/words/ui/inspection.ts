import { queries } from "../database/queries.ts";
import type { Words as WordsStore } from "../database/access.ts";
import type { Card, Row } from "../../../runtime/app-api.ts";
import { permissions } from "../tools.ts";
import type { Task } from "../prompts.ts";
import type { Word } from "../words.ts";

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

export function permissionCard(db: WordsStore): Card {
  const waiting = queries.waitingCount(db)!.n;
  return {
    title: "权限 · 工具使用规则",
    badge: `${waiting} 项待审批`,
    rows: [
      { label: "主 Agent", text: "enqueue_task · 接收请求，提交到 Inbox" },
      { label: "子 Agent", text: "下次执行任务时按以下规则使用工具" },
      { label: "主动闲聊", text: "只生成文字，不开放任何工具。" },
      ...toolRules(),
    ],
    hint: "/aoa:alwayson inbox 核对待审批动作    每次批准只对同一任务的同一组参数有效",
  };
}

export function outsideBook(quiz: Word[], book: Word[]) {
  return quiz.some(({ word, meanings }) => {
    const key = word.toLowerCase();
    const entry = book.find((item) => item.word.toLowerCase() === key);
    return !entry || !entry.meanings.some((meaning) => meanings.includes(meaning));
  });
}

export function describeOutput(db: WordsStore, kind: string, jobId: number, book: Word[]) {
  if (kind === "quiz") {
    const job = queries.payload(db, jobId)!;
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
