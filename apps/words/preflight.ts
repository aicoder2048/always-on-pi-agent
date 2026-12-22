import { permissions } from "./tools.ts";
import { existsSync } from "node:fs";
import { agentName, readText } from "../../runtime/app-api.ts";
import { mainFragment, workerModel, workerPrompt } from "./config.ts";
import { readWords } from "./words.ts";
import { render } from "./prompts.ts";
import { dailyLimit } from "./database/memory.ts";

export function checkWords() {
  dailyLimit();
  readWords(
    existsSync("context/apps/words/words.txt") ? "context/apps/words/words.txt" : "context/words.txt",
  );
  permissions();
  workerModel();
  mainFragment();
  workerPrompt(readText("apps/words/prompts/worker-subagent.system.md"));
  const common = { now: "时间", name: "同学", notes: "学习特点" };
  const stats = ["total", "learned", "active", "fresh", "percent", "due", "used", "limit", "available"];
  const samples: Record<string, Record<string, string>> = {
    quiz: { ...common, due_words: "到期词" },
    grade: { ...common, quiz: "原题", answer: "答案", words: "本轮词" },
    smalltalk: { now: common.now, name: common.name, agent: agentName, likes: "兴趣", recent: "最近闲聊" },
    chat_task: {
      ...common,
      ...Object.fromEntries(stats.map((key) => [key, "0"])),
      scope: "词表范围",
      words: "相关词条",
      request: "学生的请求",
    },
  };
  for (const [kind, fields] of Object.entries(samples)) {
    const path = `apps/words/prompts/worker-subagent.${kind}.user.md`;
    render(readText(path), fields, path);
  }
}
