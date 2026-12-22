import { notes, studySnapshot } from "../database/access.ts";
import type { Words as WordsStore } from "../database/access.ts";
import type { Card, Row } from "../../../channels/tui/cards.ts";
import { summary } from "./learning.ts";

function wordList(words: string[]) {
  const preview = words.slice(0, 20).join("、");
  return words.length > 20 ? `${preview} … 另有 ${words.length - 20} 个` : preview || "无";
}

export function memoryCard(db: WordsStore, now = Date.now()): Card {
  const { name, ...traits } = notes(db);
  const { plan, today } = studySnapshot(db, now);
  const { bookTitle, words, used, limit, available } = plan;
  const book = summary(words, now);
  const spellings = new Map(words.map(({ word }) => [word.toLowerCase(), word]));
  const inside: string[] = [];
  const outside: string[] = [];
  for (const key of today) {
    const word = spellings.get(key);
    if (word) inside.push(word);
    else outside.push(key);
  }

  const preferences = Object.entries(traits).map(([label, text]) => ({ label, text }));
  const rows: Row[] = [
    { label: "称呼", text: name ?? "未设置，用 /name 设置昵称" },
    ...(preferences.length ? preferences : [{ label: "学习特点", text: "暂无记录" }]),
    {
      label: "今日新词",
      text: `全部词库已学 ${used}/${limit}，还可学 ${Math.max(0, limit - used)} 个`,
      detail: "首次判分就计入，答错也算。复习不重复计数，本地零点重计。",
    },
    { label: `本册内 ${inside.length}`, text: wordList(inside) },
    { label: `本册外 ${outside.length}`, text: wordList(outside) },
    {
      label: "本册进度",
      text: `已掌握 ${book.learned}   学习中 ${book.active}（到期 ${book.due}）   未学 ${book.fresh}`,
      detail: `今天本册还可学 ${available} 个新词`,
    },
  ];
  const mistakes = words.flatMap(({ word, last_mistake }) =>
    last_mistake ? [{ label: word, text: last_mistake }] : [],
  );
  rows.push({
    label: "本册错词",
    text: mistakes.length ? `${mistakes.length} 个词有过错误记录` : "暂无错误记录",
    tone: mistakes.length ? "warning" : "muted",
  });
  rows.push(...mistakes.slice(0, 2));
  return {
    title: "学习记忆",
    badge: bookTitle,
    rows,
    hint: "/progress 查看逐词记录    /remember likes 恐龙 记下偏好",
  };
}
