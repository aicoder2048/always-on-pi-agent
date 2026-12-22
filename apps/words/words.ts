import { appPath } from "../../runtime/capabilities.ts";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { content, readText } from "../../core/config.ts";

export type Word = { word: string; meanings: string[] };
export const wordFile = () => appPath("words", "words.txt");

function parseLine(line: string, path: string, number: number): Word | undefined {
  const text = content(line);
  if (!text) return;
  const colon = text.search(/[:：]/);
  const word = text.slice(0, colon).trim();
  const meanings = text
    .slice(colon + 1)
    .split(/[,，、]/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (colon < 0 || !word || !meanings.length) {
    throw new Error(`${path} 第 ${number} 行：请写「单词: 释义」，两边都不能为空。`);
  }
  return { word, meanings };
}

export function parseWords(text: string, path = wordFile()): Word[] {
  const words = new Map<string, Word>();
  text.split(/\r?\n/).forEach((line, i) => {
    const entry = parseLine(line, path, i + 1);
    if (!entry) return;
    const key = entry.word.toLowerCase();
    const first = words.get(key) ?? { word: entry.word, meanings: [] };
    first.meanings = [...new Set([...first.meanings, ...entry.meanings])];
    words.set(key, first);
  });
  return [...words.values()];
}

export function readWordBook(path = wordFile()) {
  const text = readText(path);
  const heading = /^# (.+?) · (.*)/.exec(text);
  const title = heading?.[1].trim() || "单词本";
  const bookTitle = heading?.[2].startsWith("课堂演示") ? title + "（演示）" : title;
  return { bookTitle, words: parseWords(text, path) };
}

export function readWords(path = wordFile()): Word[] {
  return readWordBook(path).words;
}

export function replaceFile(path: string, text: string) {
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function addWord(entry: Word, path = wordFile()): void {
  const word = entry.word.trim();
  const line = `${word}: ${entry.meanings.join(", ")}`;
  if (/[:：]/.test(word) || /[\r\n]|(^|\s)#/.test(line)) {
    throw new Error(`${path} 第 1 行：请一次只添加一个词，去掉换行、注释和词中的冒号。`);
  }
  const incoming = parseLine(line, path, 1)!;
  const text = readText(path);
  const key = word.toLowerCase();
  const old = parseWords(text, path).find((item) => item.word.toLowerCase() === key);
  const additions = [...new Set(incoming.meanings)].filter((m) => !old?.meanings.includes(m));
  if (!additions.length) return;

  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  if (!old) {
    const separator = text && !text.endsWith("\n") ? newline : "";
    replaceFile(path, text + separator + word + ": " + additions.join(", ") + newline);
    return;
  }
  const lines = text.split(/(?<=\n)/);
  const i = lines.findIndex((s, n) => parseLine(s, path, n + 1)?.word.toLowerCase() === key);
  lines[i] = lines[i].replace(content(lines[i]), (s) => s + ", " + additions.join(", "));
  replaceFile(path, lines.join(""));
}

export function deleteWord(word: string, path = wordFile()): boolean {
  const text = readText(path);
  const key = word.trim().toLowerCase();
  const lines = text.split(/(?<=\n)/);
  const kept = lines.filter((line, i) => parseLine(line, path, i + 1)?.word.toLowerCase() !== key);
  if (kept.length === lines.length) return false;
  replaceFile(path, kept.join(""));
  return true;
}

export function bookRevision(path = wordFile()) {
  return createHash("sha256").update(readText(path)).digest("hex");
}

export function checkBookRevision(revision: string) {
  if (bookRevision() !== revision) throw new Error("词表已更新，请刷新并核对后重试。");
}

const bookOrder = [
  "grade3",
  "grade4",
  "grade5",
  "grade6",
  "grade7",
  "grade8",
  "grade9",
  "grade10",
  "grade11",
  "grade12",
  "cet4",
  "cet6",
  "tech",
  "finance",
  "biomed",
];

function bookRank(slug: string) {
  const index = bookOrder.indexOf(slug);
  return index >= 0 ? index : bookOrder.length;
}

export function bookChoices() {
  return (["wordlists", "demo"] as const).flatMap((edition) => {
    const directory = new URL(`./data/${edition}/`, import.meta.url);
    return readdirSync(directory)
      .filter((name) => /^[a-z0-9]+\.txt$/.test(name))
      .sort((a, b) => {
        const sa = a.slice(0, -4);
        const sb = b.slice(0, -4);
        return bookRank(sa) - bookRank(sb) || sa.localeCompare(sb);
      })
      .map((name) => {
        const slug = name.slice(0, -4);
        const raw = readText(fileURLToPath(new URL(name, directory)));
        const title = raw.split("\n")[0].replace(/^# /, "").split(" · ")[0];
        return {
          id: `${edition}/${slug}`,
          title: title + (edition === "demo" ? "（演示）" : ""),
          edition,
          count: parseWords(raw, name).length,
        };
      });
  });
}

export function switchBook(id: string) {
  if (!bookChoices().some((choice) => choice.id === id)) throw new Error("找不到这个词表。");
  const text = readText(fileURLToPath(new URL(`./data/${id}.txt`, import.meta.url)));
  parseWords(text, id);
  replaceFile(wordFile(), text);
}
