import {sampleBook} from "./fixtures/book.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { renderCard, type Palette } from "../../../channels/tui/cards.ts";
import {
  dashboard,
  renderDashboard,
  renderFooter,
  renderHeader,
  renderStats,
} from "../ui/dashboard.ts";
import { openWordsDb as openDb } from "../database/words-db.ts";
import { enqueue, mail } from "../../../runtime/db.ts";
import { workerName } from "../../../core/config.ts";
import { feedbackCard, notebook, quizCard, summary } from "../ui/learning.ts";
import { initialize } from "../loop.ts";
import { studyPlan, type Review } from "../database/memory.ts";
import { agentCard, completeAgent } from "../../../core/agent.ts";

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

test("练习卡兼容旧题，长提示可折叠，任意宽度不越界", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const prompt = agentCard(db, "test", "worker prompt");
  const quiz = quizCard("1 | 中译英 | 🦕 恐龙吃的红色水果怎么拼？ | 双写字母\n2. 旧题照常显示", 2);
  const feedback = feedbackCard(
    "答对 1 / 2\n❌ aple → apple\n✅ 词组\n\n下一轮：\napple 1 分钟后 · 1 → 0 轮",
  );
  assert.equal(quiz.badge, `${workerName}出题`);
  assert.equal(feedback.title, `${workerName} · 批改结果`);
  assert.equal(quiz.rows[0].detail, "提示 · 双写字母");
  assert.equal(quiz.rows[1].text, "2. 旧题照常显示");
  assert.equal(feedback.rows[0].tone, "error");
  assert.equal(feedback.rows[1].tone, "success");
  assert.match(feedback.rows[2].text, /1 → 0/);
  assert.match(renderCard(prompt, theme, 80).join("\n"), /Ctrl\+O 展开全文/);
  assert.match(renderCard(prompt, theme, 80, true).join("\n"), /mark_word/);
  for (const width of [36, 56, 80, 118]) {
    for (const card of [prompt, quiz, feedback]) {
      const lines = renderCard(card, theme, width);
      assert.ok(lines.every((line) => visibleWidth(line) <= width));
    }
  }
  assert.equal(completeAgent("main"), null);
  assert.equal(completeAgent("worker tools"), null);
});

test("面板显示五项机制，提示随交卷、审批和输出而变", (t) => {
  sampleBook(t);
  const db = openDb(":memory:");
  t.after(() => db.close());
  initialize(db, "minute");
  const now = Date.now();
  db.prepare("INSERT INTO heartbeat VALUES ('main', 42, '', '', ?, 0, ?)").run(now, now);
  const view = () => dashboard(db, "idle", "", "minute", now);
  const text = renderDashboard(view(), theme, 100).join("\n");
  for (const label of ["Inbox", "Timer", "Memory", "权限", "Outbox → 你"]) assert.ok(text.includes(label));
  for (let i = 0; i < 17; i++) enqueue(db, { kind: "chat_task", request: "练习前的任务" });
  db.exec("UPDATE inbox SET status='done'");
  const id = enqueue(db, { kind: "quiz", source: "timer", words: [word] });
  assert.match(view().flow, /定时器.*出题/);
  db.exec("UPDATE inbox SET status='done'");
  mail(db, id, "quiz", "苹果");
  assert.match(view().hint, /outbox.*练习题/);
  for (const width of [36, 80, 146]) {
    const output = renderDashboard(view(), theme, width).join("\n");
    assert.match(output, /1 题待答|1 道旧题/);
    assert.doesNotMatch(output, /#18/);
    for (const cmd of ["/memory", "/permissions", "/timer", "/outbox list", "/status"])
      assert.ok(output.includes(cmd), cmd);
  }
  const old = { ...view(), hint: "/outbox 打开旧练习题    /done 跳过    /quiz 练新词表" };
  const actions = renderDashboard(old, theme, 146).at(-1)!;
  assert.match(actions, /outbox.*练习题.*progress.*words.*agent 智能体.*stats 学习概览.*Tab.*quit/);
  assert.doesNotMatch(actions, /status/);
  const snapshot = { ...view(), title: "学习概览 · 12:30:00" };
  for (const width of [36, 80, 93, 94, 108, 146]) {
    const lines = renderStats(snapshot, theme, width);
    assert.ok(lines.every((line) => visibleWidth(line) <= width));
    const report = lines.join("\n");
    assert.match(report, /学习概览/);
    assert.match(report, /今日新词.*全部词库.*0\/\d+/);
    assert.match(report, /到期.*未学.*学习中.*已掌握/s);
    assert.match(report, /0.*4.*轮/s);
    assert.match(report, /1.*2.*4.*7.*15/s);
    assert.doesNotMatch(report, /下一步|最近任务|#18|练习题已就绪/);
    if (width >= 94) {
      assert.deepEqual(lines, renderHeader(snapshot, theme, width, 47).slice(0, lines.length));
    }
  }
  const home = renderHeader(view(), theme, 146, 47).join("\n");
  assert.match(home, /演示 · 按分钟/);
  assert.match(home, /今日新词.*全部词库.*0\/\d+/);
  assert.match(home, /间隔复习/);
  assert.match(home, /按计划.*1分钟.*2分钟.*4分钟.*7分钟.*15分钟.*结束/);
  assert.match(home, /练习题已就绪/);
  assert.match(home, /#18.*定时器 → 子 Agent 出题.*已完成/);
  const sheet = { index: 1, total: 3 };
  const answering = renderHeader(dashboard(db, "answering", "", "minute", now, undefined, sheet), theme, 80, 24);
  assert.match(answering.join("\n"), /正在答第 2 \/ 3 题.*\n.*回车提交本题/);
  assert.doesNotMatch(answering.join("\n"), /分隔/);
  assert.match(dashboard(db, "answering", "", "minute", now, undefined, sheet).hint, /\/skip.*\/back.*\/done/);
  const whole = dashboard(db, "answering", "", "minute", now, undefined, { index: 0, total: 1, whole: true });
  assert.equal(whole.headline, "正在答题");
  assert.doesNotMatch(whole.hint, /\/skip/);
  enqueue(db, { kind: "grade", quiz: "苹果", answer: "apple", words: [word] });
  assert.match(view().flow, /交卷.*子 Agent 判题/);
  db.exec("UPDATE inbox SET status='waiting' WHERE kind='grade'");
  assert.match(view().hint, /approve 19.*deny 19/);
  const approval = { ...view(), title: "悦悦\n的常驻智能体".repeat(10) };
  for (const width of [36, 55, 77, 78, 80, 94, 108, 120, 146]) {
    const height = width < 94 ? 24 : 47;
    const header = renderHeader(approval, theme, width, height);
    const widget = renderDashboard(approval, theme, width, height);
    const footer = renderFooter(approval, theme, width, "openai-codex/gpt-6.3-astra:medium");
    assert.match(widget.join("\n"), /\/approvals/);
    assert.ok(
      [...header, ...widget, ...footer].every((line) => !line.includes("\n") && visibleWidth(line) <= width),
    );
    assert.ok(header.length + widget.length + footer.length + 3 < height);
  }
});

test("同样是 100 词，从科技切至生物医药时首屏、常驻栏和单词本卡片都切换书名", (t) => {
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
  db.prepare("INSERT INTO heartbeat VALUES ('main', 42, '', '', ?, 0, ?)").run(now, now);
  const view = () => dashboard(db, "idle", "", "day", now);
  for (const [book, title] of [
    ["tech", "科技"],
    ["biomed", "生物医药"],
  ]) {
    copyFileSync(join(root, "apps/words/data", "wordlists", book + ".txt"), "context/apps/words/words.txt");
    const current = view();
    assert.equal(current.book.total, 100);
    for (const width of [36, 80, 146]) {
      const header = renderHeader(current, theme, width, 40);
      const footer = renderFooter(current, theme, width, "model");
      assert.ok(header.join("\n").includes(title), header.join("\n"));
      assert.ok(footer.join("\n").includes(title), footer.join("\n"));
    }
    for (const page of ["words", "progress"] as const) {
      const card = notebook(studyPlan(db, now), "day", page, "", now);
      assert.ok(card.title.includes(title), card.title);
    }
  }
  copyFileSync(join(root, "apps/words/data/demo/biomed.txt"), "context/apps/words/words.txt");
  assert.match(renderFooter(view(), theme, 100, "model").join(""), /生物医药.*演示/);
  writeFileSync("context/apps/words/words.txt", "# 每行写一个单词\napple: 苹果\n");
  assert.match(renderFooter(view(), theme, 100, "model").join(""), /单词本/);
});

test("答题提示紧贴输入框，跟随题号，交卷或退出后消失", (t) => {
  sampleBook(t);
  const db = openDb(":memory:");
  t.after(() => db.close());
  initialize(db, "minute");
  const now = Date.now();
  db.prepare("INSERT INTO heartbeat VALUES ('main', 42, '', '', ?, 0, ?)").run(now, now);
  const render = (index: number, width: number, phase: "answering" | "grading" | "idle" = "answering") =>
    renderDashboard(dashboard(db, phase, "", "minute", now, undefined, { index, total: 10 }), theme, width);
  const first = render(0, 100);
  assert.match(first.at(-2)!, /\/skip.*\/back.*\/quiz.*\/done/);
  assert.match(first.at(-1)!, /答题中.*请回答第 1 题.*输入答案后按回车提交/);
  assert.match(render(1, 36).at(-1)!, /答题中.*请回答第 2 题.*回车提交/);
  assert.match(render(9, 36).at(-1)!, /答题中.*请回答第 10 题.*回车交卷/);
  const whole = dashboard(db, "answering", "", "minute", now, undefined, { index: 0, total: 1, whole: true });
  assert.match(renderDashboard(whole, theme, 36).at(-1)!, /答题中.*请回答全部题目.*回车交卷/);
  for (const phase of ["grading", "idle"] as const) {
    assert.doesNotMatch(render(9, 100, phase).join("\n"), /请回答/);
  }
});
