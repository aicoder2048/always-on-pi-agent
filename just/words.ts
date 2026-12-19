import { existsSync, renameSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { readText } from "../extensions/config.ts";
import { parseWords } from "../extensions/words.ts";

const grade = process.argv[2];
if (!["grade3", "grade7", "cet4", "cet6"].includes(grade)) {
  console.error("用法 just words 年级，年级可选 grade3、grade7、cet4、cet6。");
  process.exit(1);
}
const path = `data/wordlists/${grade}.txt`;
const target = "context/words.txt";
const template = readText(path);
const words = parseWords(template, path);
if (existsSync(target)) {
  const input = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await input.question("替换 context/words.txt 吗？原有词表会被覆盖，复习进度保留。[y/N] ");
  input.close();
  if (!/^(y|yes|是)$/i.test(answer.trim())) {
    console.log("保留原词表。");
    process.exit(0);
  }
}
const tmp = `${target}.${process.pid}.tmp`;
writeFileSync(tmp, template);
renameSync(tmp, target);
console.log(`已换成 ${grade}，共 ${words.length} 个词。`);
