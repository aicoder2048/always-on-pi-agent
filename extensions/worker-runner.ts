import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { allowedTools, readModel, readText, skillPaths, workerPrompt } from "./config.ts";
import type { Action } from "./db.ts";
import type { Unit } from "./memory.ts";

type Result = { text: string; stderr: string; blocked?: Action };

type WorkerOptions = {
  id: number;
  grants: Action[];
  unit: Unit;
  signal: AbortSignal;
  onTool?: (name: string) => void;
  dbPath?: string;
  timeoutMs?: number;
  smalltalk?: boolean;
};

export async function runWorker(prompt: string, options: WorkerOptions): Promise<Result> {
  const { id, grants, unit, signal, onTool } = options;
  const { dbPath = resolve("context/memory.db"), timeoutMs = 180_000 } = options;
  signal.throwIfAborted();
  const tools = options.smalltalk ? [] : allowedTools();
  const args = [
    "--mode",
    "json",
    "--no-session",
    "--no-extensions",
    "--no-skills",
    "--no-context-files",
    "--no-prompt-templates",
    "--no-mcp",
    "--offline",
    "--no-approve",
    "--models",
    "",
    "--model",
    readModel("worker-subagent"),
    "--system-prompt",
    workerPrompt(readText("prompts/worker-subagent.system.md")),
    ...(tools.length ? ["--tools", tools.join(",")] : ["--no-tools"]),
    ...(options.smalltalk
      ? []
      : ["-e", "extensions/worker.ts", ...skillPaths().flatMap((path) => ["--skill", path])]),
    "--",
    prompt,
  ];
  const child = spawn("pi", args, {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      AOA_JOB_ID: String(id),
      AOA_UNIT: unit,
      AOA_DB: dbPath,
      AOA_GRANTS: JSON.stringify(grants),
    },
  });
  const result: Result = { text: "", stderr: "" };
  let failure = "";
  let stderr: Buffer = Buffer.alloc(0);
  child.stderr.on("data", (chunk) => {
    stderr = Buffer.concat([stderr, chunk]).subarray(-2048);
  });
  child.on("error", (error) => {
    failure = error.message;
  });
  function consume(line: string) {
    try {
      if (!line.trim()) return;
      const event = JSON.parse(line);
      if (event.type === "tool_execution_start") onTool?.(event.toolName);
      if (event.type === "aoa_blocked") result.blocked = event.action;
      if (event.type !== "message_end" || event.message.role !== "assistant") return;
      const { content, stopReason, errorMessage } = event.message;
      if (["error", "aborted", "length"].includes(stopReason)) {
        failure = errorMessage || `模型提前停止（${stopReason}）`;
      }
      result.text = content
        .map((part: { type: string; text?: string }) => (part.type === "text" ? part.text : ""))
        .join("")
        .trim();
    } catch {
      failure = "教练返回的 JSONL 消息格式不对。";
    }
  }
  let pending = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop()!;
    for (const line of lines) consume(line.replace(/\r$/, ""));
  });
  const kill = () => {
    child.kill("SIGKILL");
  };
  signal.addEventListener("abort", kill, { once: true });
  const timeout = setTimeout(() => {
    failure = "教练超时了。";
    kill();
  }, timeoutMs);
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  clearTimeout(timeout);
  signal.removeEventListener("abort", kill);
  signal.throwIfAborted();
  if (pending) consume(pending);
  result.stderr = stderr.toString().trim();
  if (result.blocked) return result;
  if (failure || code !== 0 || !result.text) {
    throw new Error(
      [failure || (code === 0 ? "教练没有回复。" : `教练进程退出（${code}）`), result.stderr]
        .filter(Boolean)
        .join("\n"),
    );
  }
  return result;
}
