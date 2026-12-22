import { appPath } from "../../../runtime/capabilities.ts";
import { mkdirSync, existsSync, renameSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { readText } from "../../../core/config.ts";
import { parseWords } from "../words.ts";

const [grade, mode = "", ...extra] = process.argv.slice(2);
if (
  !grade ||
  !/^[a-z0-9]+$/.test(grade) ||
  !existsSync(`apps/words/data/wordlists/${grade}.txt`) ||
  !["", "demo"].includes(mode) ||
  extra.length
) {
  console.error("用法 just words <词库名> [demo]，例如 just words cet4 demo。运行 just words 查看全部词库。");
  process.exit(1);
}
const demo = mode === "demo";
const path = `apps/words/data/${demo ? "demo" : "wordlists"}/${grade}.txt`;
const current = appPath("words", "words.txt");
const target = !existsSync(current) && existsSync("context/words.txt") ? "context/words.txt" : current;
const template = readText(path);
const words = parseWords(template, path);
const edition = demo ? "演示版" : /^(grade|cet)/.test(grade) ? "完整版" : "专题精选";
console.log(`${grade} · ${edition} · 共 ${words.length} 个词`);
if (existsSync(target)) {
  const input = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await input.question(`替换 ${target} 吗？原有词表会被覆盖，复习进度保留。[y/N] `);
  input.close();
  if (!/^(y|yes|是)$/i.test(answer.trim())) {
    console.log("保留原词表。");
    process.exit(0);
  }
}
mkdirSync("context/apps/words", { recursive: true, mode: 0o700 });
const tmp = `${target}.${process.pid}.tmp`;
writeFileSync(tmp, template);
renameSync(tmp, target);
console.log("已替换当前单词本。");
