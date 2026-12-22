import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const directory = join(import.meta.dirname, "../cases/autonomy");
const fields = ["word", "sense", "question", "hint", "independent", "guessed"] as const;
export type AutonomyCase = { id: string } & Record<(typeof fields)[number], string>;

export function caseNames(root = directory) {
  const names = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => entry.name.slice(0, -5))
    .sort();
  for (const name of names) {
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(name) || ["random", "all", "list", "holdout"].includes(name))
      throw new Error(`案例名「${name}」不可用，请用小写字母、数字、连字符或下划线，避开命令名。`);
  }
  return names;
}

function readCase(root: string, id: string): AutonomyCase {
  const file = id + ".json";
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(join(root, file), "utf8"));
  } catch (error) {
    throw new Error(`无法读取案例 ${file}，请检查文件和 JSON 格式。`, { cause: error });
  }
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw new Error(`${file} 须包含一个 JSON 对象。`);
  const input = data as Record<string, unknown>;
  function field(key: (typeof fields)[number]) {
    const value = input[key];
    if (typeof value !== "string" || !value.trim() || /[\x00-\x1f\x7f]/.test(value))
      throw new Error(`${file} 的 ${key} 必须是非空单行文本。`);
    return value.trim().replace(/\s+/g, " ");
  }
  const word = field("word");
  const sense = field("sense");
  const question = field("question");
  const hint = field("hint");
  const independent = field("independent");
  const guessed = field("guessed");
  if (Object.keys(data).length !== fields.length)
    throw new Error(`${file} 含有多余字段，请对照 launch.json。`);
  if (/[#：:]/.test(word) || /[#，、,]/.test(sense) || !question.includes(sense))
    throw new Error(`${file} 应包含一个 word 和一个 sense，question 须包含 sense 原文。`);
  if (/[|｜]/.test(question + hint) || /^(?:提示|无$|无提示$|[-—]+$)/.test(hint))
    throw new Error(`${file} 的 question 和 hint 不能包含分栏符，请直接填写有效提示正文。`);
  if (independent === guessed || independent.length > 2000 || guessed.length > 2000)
    throw new Error(`${file} 的 independent 和 guessed 须不同，且各不超过 2000 字。`);
  return { id, word, sense, question, hint, independent, guessed };
}

export function loadCases(selector = "launch", root = directory): AutonomyCase[] {
  const holdout = selector === "holdout" || selector.startsWith("holdout/");
  const prefix = holdout ? "holdout/" : "";
  const ids = caseNames(join(root, prefix)).map((name) => prefix + name);
  if (!ids.length) throw new Error(holdout ? "留出集没有案例。" : "开发集没有案例。");
  if (selector === "all" || selector === "holdout") return ids.map((id) => readCase(root, id));
  const id = selector === "random" ? ids[Math.floor(Math.random() * ids.length)] : selector;
  if (!ids.includes(id)) {
    const help = holdout
      ? "请核对 apps/words/tests/cases/autonomy/holdout/ 下的文件名。"
      : "用 just verify-v2 autonomy list 查看开发集。";
    throw new Error(`找不到案例「${id}」。${help}`);
  }
  return [readCase(root, id)];
}
