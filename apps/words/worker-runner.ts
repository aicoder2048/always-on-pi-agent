import { allowedTools } from "./tools.ts";
import { resolve } from "node:path";
import { readText } from "../../core/config.ts";
import { workerModel, workerPrompt } from "./config.ts";
import type { Unit } from "./database/memory.ts";

import type { Task } from "./prompts.ts";
import { invoke, type Invocation, type Result } from "../../services/llm/pi.ts";

type WorkerOptions = Invocation & {
  kind: Task["kind"];
  id: number;
  attempt: number;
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
    model: workerModel(),
    systemPrompt: workerPrompt(readText("apps/words/prompts/worker-subagent.system.md")),
  };
  const { id, attempt, unit, dbPath = resolve("context/memory.db") } = options;
  return invoke(
    request,
    options,
    {
      AOA_JOB_ID: String(id),
      AOA_UNIT: unit,
      AOA_DB: dbPath,
      AOA_ATTEMPT: String(attempt),
    },
    "apps/words/worker.ts",
    "教练",
  );
}

export async function runPlanner(prompt: string, model: string, document: string, options: Invocation) {
  const systemPrompt = document + "\n你正在规划一次有界的教学试验。只输出 JSON，不执行任何操作。";
  const result = await invoke({ prompt, model, systemPrompt, tools: [] }, options, {});
  return result.text;
}
