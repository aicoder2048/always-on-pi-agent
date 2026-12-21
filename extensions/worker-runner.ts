import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { allowedTools, readModel, readText, workerPrompt } from "./config.ts";
import type { Action } from "./db.ts";
import type { Unit } from "./memory.ts";

import type { Task } from "./prompts.ts";
import type { Request, Call } from "./calls.ts";

type Result = { text: string; stderr: string; blocked?: Action };

type Invocation = {
  signal: AbortSignal;
  onRequest(request: Request): Call;
  timeoutMs?: number;
};

type WorkerOptions = Invocation & {
  kind: Task["kind"];
  id: number;
  grants: Action[];
  unit: Unit;
  onTool?: (name: string) => void;
  dbPath?: string;
};

export function workerTools(kind: Task["kind"]) {
  const names = kind === "grade" ? ["mark_word"] : kind === "chat_task" ? ["add_word", "delete_word"] : [];
  return names.length ? allowedTools().filter((name) => names.includes(name)) : [];
}

export async function runWorker(prompt: string, options: WorkerOptions): Promise<Result> {
  const request = {
    prompt,
    tools: workerTools(options.kind),
    model: readModel("worker-subagent"),
    systemPrompt: workerPrompt(readText("prompts/worker-subagent.system.md")),
  };
  const { id, grants, unit, dbPath = resolve("context/memory.db") } = options;
  return invoke(request, options, {
    AOA_JOB_ID: String(id),
    AOA_UNIT: unit,
    AOA_DB: dbPath,
    AOA_GRANTS: JSON.stringify(grants),
  });
}

export async function runPlanner(prompt: string, model: string, document: string, options: Invocation) {
  const systemPrompt = document + "\n你正在规划一次有界的教学试验。只输出 JSON，不执行任何操作。";
  const result = await invoke({ prompt, model, systemPrompt, tools: [] }, options, {});
  return result.text;
}

async function invoke(
  request: Request & { prompt: string },
  options: Invocation & { onTool?: WorkerOptions["onTool"] },
  env: NodeJS.ProcessEnv,
): Promise<Result> {
  const { signal, timeoutMs = 180_000, onTool } = options;
  const { tools, prompt, model, systemPrompt } = request;
  signal.throwIfAborted();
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
    model,
    "--system-prompt",
    systemPrompt,
    ...(tools.length ? ["--tools", tools.join(",")] : ["--no-tools"]),
    ...(tools.length ? ["-e", "extensions/worker.ts"] : []),
    "--",
    prompt,
  ];
  const call = options.onRequest(request);
  const child = spawn("pi", args, {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...env },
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
      if (event.type === "tool_execution_start") {
        call.tool(event.toolName, "发起");
        onTool?.(event.toolName);
      }
      if (event.type === "tool_execution_end") call.tool(event.toolName, event.isError ? "失败" : "成功");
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
  if (signal.aborted) call.finish("已中止");
  signal.throwIfAborted();
  if (pending) consume(pending);
  result.stderr = stderr.toString().trim();
  if (result.blocked) {
    call.finish("待审批");
    return result;
  }
  if (failure || code !== 0 || !result.text) {
    call.finish("失败");
    throw new Error(
      [failure || (code === 0 ? "教练没有回复。" : `教练进程退出（${code}）`), result.stderr]
        .filter(Boolean)
        .join("\n"),
    );
  }
  call.finish("已返回");
  return result;
}
