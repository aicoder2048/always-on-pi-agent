import { checkIdentityChoice } from "../core/identity.ts";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { checkRetired, mainPrompt, readModel, readText } from "../core/config.ts";
import { checkApp } from "../runtime/capabilities.ts";
import { appName, installed, loadApp } from "../runtime/registry.ts";
function checkPiVersion() {
  const pkg = "@earendil-works/pi-coding-agent";
  const want = JSON.parse(readFileSync("package.json", "utf8")).devDependencies[pkg];
  const install = `请运行 npm install -g ${pkg}@${want}`;
  let have: string;
  try {
    have = execFileSync("pi", ["--version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    throw new Error(`找不到 pi 命令。${install}`);
  }
  if (have !== want) throw new Error(`全局 pi 是 ${have}，本课需要 ${want}。${install}`);
}

try {
  checkRetired();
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
  mainPrompt(readText("core/prompts/main-agent.system.md"), "同学");
  for (const { id, active } of installed()) {
    if (!active) continue;
    // 应用自己的问题只停用它，宿主启动后还会说明，输入应用的命令也能看到原因。提示走 stderr，stdout 只有主模型。
    let problem = "无法加载";
    try {
      const app = loadApp(id);
      problem = "没有通过启动前检查";
      if (app) checkApp(app);
    } catch (error) {
      console.error(`${appName(id)} ${problem}，本次不启用。${error instanceof Error ? error.message : error}`);
    }
  }
  const model = readModel();
  checkIdentityChoice();
  console.log(model);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
