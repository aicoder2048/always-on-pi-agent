import { checkIdentityChoice } from "../core/identity.ts";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { checkRetired, mainPrompt, readModel, readText } from "../core/config.ts";
import { installed, loadApp } from "../runtime/registry.ts";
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
    let app;
    try {
      app = loadApp(id);
    } catch (error) {
      // 宿主启动后会停用它并说明原因，不影响其他应用。
      console.error(`应用 ${id} 无法加载，本次不启用。${error}`);
    }
    app?.preflight?.();
  }
  const model = readModel();
  checkIdentityChoice();
  console.log(model);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
