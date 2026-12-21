import { checkIdentityChoice } from "../extensions/identity.ts";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { agentName, mainPrompt, readModel, permissions, readText, workerPrompt, wordsEnabled } from "../extensions/config.ts";
import { readWords } from "../extensions/words.ts";
import { render } from "../extensions/prompts.ts";
import { dailyLimit } from "../extensions/memory.ts";

function checkPiVersion() {
  const pkg = "@earendil-works/pi-coding-agent";
  const want = JSON.parse(readFileSync("package.json", "utf8")).devDependencies[pkg];
  const install = `请运行 npm install -g ${pkg}@${want}`;
  let have: string;
  try {
    have = execFileSync("pi", ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    throw new Error(`找不到 pi 命令。${install}`);
  }
  if (have !== want) throw new Error(`全局 pi 是 ${have}，本课需要 ${want}。${install}`);
}

try {
  checkPiVersion();
  if (process.env.AOA_UNIT && !["minute", "day"].includes(process.env.AOA_UNIT)) {
    throw new Error("AOA_UNIT 只能设置为 minute（分钟）或 day（天）。");
  }
  if (existsSync("context/memory.db")) {
    const db = new DatabaseSync("context/memory.db", { readOnly: true });
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='heartbeat'").get()) {
      const current = db.prepare("SELECT pid FROM heartbeat WHERE name='main'").get();
      if (current?.pid) {
        let running = true;
        try {
          process.kill(Number(current.pid), 0);
        } catch {
          running = false;
        }
        if (running) throw new Error(`教练已经启动（PID ${current.pid}）。请先用 /quit 退出。`);
      }
    }
    db.close();
  }
  mainPrompt(readText("prompts/main-agent.system.md"), "同学");
  if (wordsEnabled()) checkWords();
  const model = readModel("main-agent");
  checkIdentityChoice();
  console.log(model);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}

function checkWords() {
  dailyLimit();
  readWords();
  permissions();
  readModel("worker-subagent");
  workerPrompt(readText("prompts/worker-subagent.system.md"));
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
    const path = `prompts/worker-subagent.${kind}.user.md`;
    render(readText(path), fields, path);
  }
}
