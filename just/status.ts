import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { heartbeat, heartbeatTimeoutMs, state } from "../extensions/dashboard.ts";

const path = "context/memory.db";
if (!existsSync(path)) {
  console.log("还没有心跳记录，请先运行 just aoa。");
  process.exit(0);
}
const db = new DatabaseSync(path, { readOnly: true });
const h = heartbeat(db);
db.close();
if (!h) {
  console.log("没有常驻智能体，请先运行 just aoa。");
} else {
  const now = Date.now();
  console.log(
    `${state(h, now)} · PID ${h.pid ?? "无"} · 上次心跳在 ${Math.floor((now - h.beat) / 1000)} 秒前 · 共 ${h.beats} 次`,
  );
  if (process.argv.includes("--freeze") && h.pid) {
    console.log(`在另一个终端运行 kill -STOP ${h.pid} 暂停 Pi。它自己的面板也会停住。
等 ${Math.floor(heartbeatTimeoutMs / 1000) + 1} 秒后运行 just status，观察 😵。
运行 kill -CONT ${h.pid} 恢复，再运行 just status。`);
  }
}
