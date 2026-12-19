import { openDb } from "../extensions/db.ts";
import { dueWords } from "../extensions/memory.ts";
import { buildPrompt } from "../extensions/prompts.ts";
import { runWorker } from "../extensions/worker-runner.ts";

const colors: Record<string, number> = { system: 35, user: 36, assistant: 32, toolResult: 33 };
const seen = new Set<string>();
function printLine(raw: string) {
  console.log(raw);
  if (!raw.trim()) return;
  const { type, message } = JSON.parse(raw);
  if (type !== "message_end") return;
  const { role } = message;
  const content = message.content || message.sections?.preamble || "";
  seen.add(role);
  const body =
    typeof content === "string"
      ? content
      : content
          .map((part: { type: string; text?: string; name?: string }) =>
            part.type === "toolCall" ? `toolCall → ${part.name}` : part.text,
          )
          .filter(Boolean)
          .join("\n");
  console.error(`\x1b[${colors[role]}m[${role}] ${body}\x1b[0m`);
}

const db = openDb();
const words = dueWords(db);
if (!words.length) {
  console.error("目前没有到期词。用 /add 加个新词再试。");
} else {
  const prompt = buildPrompt(db, 0, { kind: "quiz", words });
  await runWorker(prompt, {
    id: 0,
    grants: [],
    unit: "minute",
    signal: new AbortController().signal,
    onLine: printLine,
  });
  const missing = Object.keys(colors).filter((role) => !seen.has(role));
  if (missing.length) throw new Error(`本轮缺少 ${missing.join("、")} 消息，请重跑演示。`);
}
db.close();
