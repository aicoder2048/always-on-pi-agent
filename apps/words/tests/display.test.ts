import {sampleBook} from "./fixtures/book.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { renderCard, type Palette } from "../../../channels/tui/cards.ts";
import { renderStats, statsSnapshot } from "../ui/dashboard.ts";
import { openWordsDb as openDb } from "../database/words-db.ts";
import { workerName } from "../config.ts";
import { feedbackCard, notebook, summary } from "../ui/learning.ts";
import { initialize } from "../loop.ts";
import { studyPlan, type Review } from "../database/memory.ts";
import { agentCard, completeAgent } from "../../../core/agent.ts";
import { parts, tools } from "../index.ts";

const theme: Palette = { appearance: "dark", style: (text) => text, bold: (text) => text };
const word: Review = {
  word: "apple",
  meanings: ["苹果"],
  stage: 0,
  due: 0,
  mastered: false,
  last_mistake: null,
};

test("单词本按五轮计进度，首轮答对就前进，答错保留错误，翻页不改变总进度", () => {
  const words = [
    { ...word, last_mistake: "少写一个 p" },
    { ...word, stage: 1, due: 99999 },
    { ...word, stage: 5, mastered: true },
  ];
  assert.deepEqual(summary(words, 100), {
    total: 3,
    learned: 1,
    fresh: 0,
    active: 2,
    due: 1,
    steps: 6,
    goal: 15,
    percent: 40,
  });
  assert.equal(summary([], 100).percent, 0);
  const book = {
    bookTitle: "单词本",
    words: [...words, word, word, word, { ...word, word: "look after" }],
    used: 10,
    limit: 20,
    available: 0,
    due: 5,
  };
  const first = notebook(book, "minute", "progress", "", 100);
  assert.match(first.hint!, /progress 2/);
  assert.match(first.rows[1].text, /新词已学 10\/20/);
  assert.match(first.rows[2].text, /1 \/ 2 \/ 4 \/ 7 \/ 15 分钟/);
  assert.match(first.rows[3].detail!, /少写一个 p/);
  const last = notebook(book, "day", "progress", "2", 100);
  assert.equal(first.rows[0].text, last.rows[0].text);
  assert.match(last.rows[2].text, /15 天/);
  assert.equal(last.rows[3].label, "look after");
  assert.throws(() => notebook(book, "minute", "words", "3"), /页码/);
});

test("批改卡标出对错，长提示可折叠，任意宽度不越界", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const apps = [{ id: "words", tools, ...parts(() => db) }];
  const prompt = agentCard(db, "test", "worker prompt", apps);
  const feedback = feedbackCard(
    "答对 1 / 2\n❌ 🦕 aple → apple\n✅ 词组\n\n下一轮：\napple 1 分钟后 · 1 → 0 轮",
  );
  assert.equal(feedback.title, `${workerName} · 批改结果`);
  assert.equal(feedback.rows[0].tone, "error");
  assert.equal(feedback.rows[1].tone, "success");
  assert.match(feedback.rows[2].text, /1 → 0/);
  assert.match(renderCard(prompt, theme, 80).join("\n"), /Ctrl\+O 展开全文/);
  assert.match(renderCard(prompt, theme, 80, true).join("\n"), /mark_word/);
  for (const width of [36, 56, 80, 118]) {
    for (const card of [prompt, feedback]) {
      const lines = renderCard(card, theme, width);
      assert.ok(lines.every((line) => visibleWidth(line) <= width));
    }
  }
  assert.equal(completeAgent("main", apps), null);
  assert.equal(completeAgent("worker tools", apps), null);
});

test("学习概览在宽窄屏都不越界，只显示统计，不混入任务", (t) => {
  sampleBook(t);
  const db = openDb(":memory:");
  t.after(() => db.close());
  initialize(db, "minute");
  const snapshot = statsSnapshot(db, "minute", new Date(2026, 11, 19, 12, 30).getTime());
  for (const width of [36, 80, 93, 94, 108, 146]) {
    const lines = renderStats(snapshot, theme, width);
    assert.ok(lines.every((line) => !line.includes("\n") && visibleWidth(line) <= width));
    const report = lines.join("\n");
    assert.match(report, /学习概览 · 12:30:00/);
    assert.match(report, /演示 · 按分钟|按分钟/);
    assert.match(report, /今日新词.*全部词库.*0\/\d+/);
    assert.match(report, /到期.*未学.*学习中.*已掌握/s);
    assert.match(report, /0.*4.*轮/s);
    assert.match(report, /1.*2.*4.*7.*15/s);
    assert.doesNotMatch(report, /下一步|最近任务|练习题已就绪/);
    if (width >= 94) assert.match(report, /按计划.*1分钟.*2分钟.*4分钟.*7分钟.*15分钟.*结束|计划.*1分.*15分.*结束/);
  }
});

test("同样是 100 词，从科技切至生物医药时学习概览和单词本卡片都切换书名", (t) => {
  const root = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "aoa-books-"));
  const db = openDb(":memory:");
  t.after(() => {
    process.chdir(root);
    db.close();
    rmSync(dir, { recursive: true });
  });
  process.chdir(dir);
  mkdirSync("context/apps/words",{recursive:true});
  const now = Date.now();
  const view = () => statsSnapshot(db, "day", now);
  const shown = (width: number) => renderStats(view(), theme, width).join("\n");
  for (const [book, title] of [
    ["tech", "科技"],
    ["biomed", "生物医药"],
  ]) {
    copyFileSync(join(root, "apps/words/data", "wordlists", book + ".txt"), "context/apps/words/words.txt");
    assert.equal(view().book.total, 100);
    for (const width of [36, 80, 146]) assert.ok(shown(width).includes(title), shown(width));
    for (const page of ["words", "progress"] as const) {
      const card = notebook(studyPlan(db, now), "day", page, "", now);
      assert.ok(card.title.includes(title), card.title);
    }
  }
  copyFileSync(join(root, "apps/words/data/demo/biomed.txt"), "context/apps/words/words.txt");
  assert.match(shown(80), /生物医药.*演示/);
  writeFileSync("context/apps/words/words.txt", "# 每行写一个单词\napple: 苹果\n");
  assert.match(shown(80), /单词本/);
});
