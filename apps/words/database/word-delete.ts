import type { DatabaseSync } from "node:sqlite";
import { enqueue, mail, transaction, type Job } from "../../../runtime/app-api.ts";
import { checkTool, mail as wordsMail, transaction as wordsTransaction, type Words } from "./access.ts";
import { queries } from "./queries.ts";
import { permissions } from "../tools.ts";
import { checkBookRevision, deleteWord, readWords } from "../words.ts";

export type DeleteTask = { kind: "word_delete"; word: string; revision: string };

function action(task: DeleteTask) {
  return { tool: "delete_word", input: { word: task.word, bookRevision: task.revision } };
}

export function requestDelete(db: DatabaseSync, word: string, revision: string) {
  return transaction(db, () => {
    checkBookRevision(revision);
    if (!readWords().some((entry) => entry.word === word)) throw new Error("词表里没有这个词。");
    const rule = permissions().delete_word;
    if (rule === "deny") throw new Error("当前工具规则禁止删除单词。");
    const task: DeleteTask = { kind: "word_delete", word, revision };
    const existing = db
      .prepare(
        `SELECT id,status FROM inbox WHERE app='words' AND kind='word_delete'
      AND payload=? AND status IN ('pending','running','waiting')`,
      )
      .get(JSON.stringify(task));
    if (existing) return { id: Number(existing.id), waiting: existing.status === "waiting" };
    const id = enqueue(db, "words", task);
    if (rule === "ask") {
      const pending = JSON.stringify(action(task));
      queries.waitApproval(db, pending, null, Date.now(), id);
      mail(db, id, "approval", `任务 #${id} 等你批准：${pending}\n/aoa:alwayson inbox approve ${id} 或 /aoa:alwayson inbox deny ${id}`, "words");
    }
    return { id, waiting: rule === "ask" };
  });
}

export function executeDelete(db: Words, job: Job, task: DeleteTask) {
  wordsTransaction(db, () => {
    const rule = checkTool(db, job.id, job.attempts, task.kind, action(task), permissions().delete_word);
    if (rule === "ask") {
      const pending = JSON.stringify(action(task));
      queries.waitApproval(db, pending, null, Date.now(), job.id);
      return wordsMail(db, job.id, "approval", `任务 #${job.id} 等你批准：${pending}`);
    }
    if (rule === "deny") throw new Error("删除授权已失效。");
    checkBookRevision(task.revision);
    if (!deleteWord(task.word)) throw new Error("词表里没有这个词。");
    queries.finish(db, null, Date.now(), job.id);
    wordsMail(db, job.id, "info", `已删除 ${task.word}，原有学习成绩保留。`);
  });
}
