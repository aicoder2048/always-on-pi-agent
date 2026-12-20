import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { agentName, readModel, permissions, readText } from "../extensions/config.ts";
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
  dailyLimit();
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
  readWords();
  permissions();
  readModel("worker-subagent");
  for (const role of ["main-agent", "worker-subagent"]) readText(`prompts/${role}.system.md`);
  const common = { now: "时间", name: "同学", notes: "学习特点" };
  for (const kind of ["quiz", "grade", "smalltalk"]) {
    const path = `prompts/worker-subagent.${kind}.user.md`;
    const fields: Record<string, string> =
      kind === "smalltalk"
        ? { now: common.now, name: common.name, agent: agentName, likes: "兴趣", recent: "最近闲聊" }
        : kind === "quiz"
          ? { ...common, due_words: "到期词" }
          : { ...common, quiz: "原题", answer: "答案", words: "本轮词" };
    render(readText(path), fields, path);
  }
  console.log(readModel("main-agent"));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
