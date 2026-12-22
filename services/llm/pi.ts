import { spawn } from "node:child_process";
import type { Action } from "../../runtime/db.ts";
import type { Request, Call } from "../../runtime/calls.ts";
export type Result = { text: string; stderr: string; blocked?: Action };

export type Invocation = {
  signal: AbortSignal;
  onRequest(request: Request): Call;
  timeoutMs?: number;
};

export async function invoke(
  request: Request & { prompt: string },
  options: Invocation & { onTool?: (name: string) => void },
  env: NodeJS.ProcessEnv,
  extension?: string,
  label = "模型",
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
    ...(tools.length && extension ? ["-e", extension] : []),
    "--",
    prompt,
  ];
  const call = options.onRequest(request);
  const child = spawn("pi", args, {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...env, TELEGRAM_BOT_TOKEN: undefined },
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
      failure = `${label}返回的 JSONL 消息格式不对。`;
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
    failure = `${label}超时了。`;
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
      [failure || (code === 0 ? `${label}没有回复。` : `${label}进程退出（${code}）`), result.stderr]
        .filter(Boolean)
        .join("\n"),
    );
  }
  call.finish("已返回");
  return result;
}
