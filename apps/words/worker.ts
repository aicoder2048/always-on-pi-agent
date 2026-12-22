import { workerStore, checkTool, transaction, markWord } from "./database/access.ts";
import { queries } from "./database/queries.ts";
import { writeSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { permissions } from "./tools.ts";

import { workerTools } from "./worker-runner.ts";
import type { Task } from "./prompts.ts";
import { addWord, deleteWord } from "./words.ts";

function reply(text: string) {
  return { content: [{ type: "text" as const, text }], details: {} };
}

export default function worker(pi: ExtensionAPI) {
  const id = Number(process.env.AOA_JOB_ID);
  const attempt = Number(process.env.AOA_ATTEMPT);
  const unit = process.env.AOA_UNIT === "minute" ? "minute" : "day";
  const { store: db, close } = workerStore(process.env.AOA_DB);
  pi.on("session_shutdown", close);
  const job = queries.runningTask(db, id);
  const task: Task | undefined = job && JSON.parse(String(job.payload));
  function check(tool: string, input: unknown) {
    if (!task || !workerTools(task.kind).includes(tool)) return "deny";
    return checkTool(db, id, attempt, task.kind, { tool, input }, permissions()[tool]);
  }
  function commit<T>(tool: string, input: unknown, run: () => T) {
    return transaction(db, () => {
      if (check(tool, input) !== "allow") throw new Error("任务或授权已失效。");
      return run();
    });
  }
  let blocked = false;
  pi.on("tool_call", (event, ctx) => {
    const tool = event.toolName;
    const rule = check(tool, event.input);
    if (blocked || rule === "deny") {
      return { block: true, reason: "这个任务不能用这项工具。" };
    }
    if (rule === "allow") return;
    if (rule !== "ask") return { block: true, reason: "未启用这项工具。" };
    const action = { tool, input: event.input };

    blocked = true;
    writeSync(1, JSON.stringify({ type: "aoa_blocked", action }) + "\n");
    ctx.abort();
    return { block: true, reason: "等你批准", terminate: true };
  });

  const word = Type.String({ minLength: 1 });
  pi.registerTool({
    name: "add_word",
    label: "加词",
    description: "把英文单词或词组和中文释义加入词表。重复时合并释义。",
    parameters: Type.Object({ word, meanings: Type.Array(Type.String(), { minItems: 1 }) }),
    async execute(_, entry) {
      commit("add_word", entry, () => addWord(entry));
      return reply(`已保存 ${entry.word}。`);
    },
  });
  pi.registerTool({
    name: "delete_word",
    label: "删词",
    description: "从词表删除一个英文单词或词组，保留学习进度。",
    parameters: Type.Object({ word }),
    async execute(_, entry) {
      const { word } = entry;
      return reply(
        commit("delete_word", entry, () => deleteWord(word)) ? `已删除 ${word}。` : `词表里没有 ${word}。`,
      );
    },
  });
  pi.registerTool({
    name: "mark_word",
    label: "记录对错",
    description: "记录本轮一个词的对错。word 用词表里的原词，答错要填 mistake。",
    parameters: Type.Object({ word, correct: Type.Boolean(), mistake: Type.Optional(Type.String()) }),
    async execute(_, entry) {
      const { word, correct, mistake } = entry;
      const key = word.trim().toLowerCase();
      if (task?.kind !== "grade" || !task.words.some((item) => item.word.toLowerCase() === key)) {
        throw new Error(`${word} 不在本轮题目里。`);
      }
      if (!correct && !mistake?.trim()) throw new Error("请填写 mistake，写清学生错在哪儿。");
      return commit("mark_word", entry, () => {
        const saved = queries.saveMark(db, id, key, Number(correct));
        if (!saved.changes) {
          const row = queries.mark(db, id, key);
          return reply(`${word} 这轮已记为${row?.correct ? "答对" : "答错"}，不会重复记分。`);
        }
        markWord(db, key, correct, mistake, Date.now(), unit);
        return reply(`已记录 ${word} ${correct ? "答对" : "答错"}。`);
      });
    },
  });
}
