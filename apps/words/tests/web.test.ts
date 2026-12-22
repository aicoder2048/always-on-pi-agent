import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import type { WebAction } from "../../../channels/web/app.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { openSessionHost, type HostOptions } from "../../../runtime/session-host.ts";
import { decide, mail } from "../../../runtime/db.ts";
import { openWordsDb } from "../database/words-db.ts";
import { enqueueTool } from "../index.ts";
import { initialize, runWords } from "../loop.ts";
import { markWord, remember } from "../database/memory.ts";
import { createWordsWeb } from "../database/words-web.ts";
import { timerCard } from "../timers.ts";
import { type Round } from "../database/words-rounds.ts";
import { startSheet } from "../ui/answer-sheet.ts";
import { readWords } from "../words.ts";

async function setup(t: TestContext) {
  const cwd = process.cwd();
  const env = process.env;
  const dir = mkdtempSync(join(tmpdir(), "words-web-"));
  const worker = resolve("apps/words/tests/fixtures/pi.mjs");
  for (const path of [
    "apps/words/tools",
    "apps/words/prompts",
    "apps/words/models",
    "apps/words/skills",
    "core/prompts",
    "core/models",
  ])
    cpSync(path, join(dir, path), { recursive: true });
  writeFileSync(join(dir, "pi"), `#!/bin/sh\nexec "${process.execPath}" "${worker}" "$@"\n`, { mode: 0o700 });
  process.chdir(dir);
  process.env = {
    ...env,
    PATH: dir,
    AOA_SESSIONS: "on",
    AOA_WORDS: "on",
    AOA_NEWS: "off",
    AOA_DAILY_NEW: "20",
  };
  mkdirSync("context/apps/words", { recursive: true });
  writeFileSync("context/apps/words/words.txt", "apple: 苹果\nwalk: 走\n");
  const db = openWordsDb();
  initialize(db, "minute");
  let host: Awaited<ReturnType<typeof openSessionHost>>;
  const display: string[] = [];
  t.after(async () => {
    await host?.close();
    db.close();
    process.chdir(cwd);
    process.env = env;
    rmSync(dir, { recursive: true, force: true });
  });
  const opts: HostOptions = {
    db,
    unit: "minute",
    runtime: {
      inspect: () => undefined,
      async run() {
        throw new Error("unexpected main model call");
      },
    },
    ctx: { ui: { notify() {}, setWidget() {} } } as unknown as ExtensionContext,
    pi: {} as ExtensionAPI,
    show(item) {
      display.push(JSON.stringify(item));
    },
    paint() {},
    busy: () => false,
    quizUnavailable: () => "无题",
    submitted: (text) => ({ title: "已提交", rows: [{ text }] }),
    approvals: () => "等待批准",
    enqueueTool,
  };
  async function restart() {
    await host?.close();
    host = await openSessionHost(opts);
    host.start();
    return host;
  }
  await restart();
  let seq = 0;
  function act(action: string, objectId: string | number, args: WebAction["args"] = {}) {
    assert.ok(host.web);
    return host.web.act({ action, objectId: String(objectId), requestId: String(++seq), args });
  }
  function snapshot() {
    assert.ok(host.web);
    return host.web.snapshot();
  }
  function finishQuiz(id: number) {
    db.prepare("UPDATE inbox SET status='done' WHERE id=?").run(id);
    mail(db, id, "quiz", "1 | 中译英 | 苹果 | a\n2 | 中译英 | 走 | w");
  }
  async function run(mode = "grade") {
    process.env.STUB_PI = mode;
    await runWords(db, "minute", t.signal, () => {}, { busy: false, answering: false });
  }
  return {
    db,
    get host() {
      return host;
    },
    display,
    restart,
    act,
    snapshot,
    finishQuiz,
    run,
  };
}

test("网页保留原题、题号和版本，重启并发交卷只批改和记分一次", async (t) => {
  const c = await setup(t);
  c.host.thread("new 聊天");
  c.act("start", "book");
  c.finishQuiz(1);
  c.act("open-quiz", Number(c.snapshot().available!.id));
  const initial = c.snapshot().quiz!;
  c.act("answer", initial.id, { revision: initial.revision, answer: "apple" });
  const first = c.snapshot().quiz!;
  assert.equal(first.sheet.index, 1);
  assert.deepEqual(first.sheet.answers, ["apple"]);
  c.act("back", first.id, { revision: first.revision });
  assert.match(c.host.status(), /聊天/);
  assert.throws(() => c.act("answer", first.id, { revision: first.revision, answer: "walk" }), /题单已更新/);
  const next = c.snapshot().quiz!;
  c.act("answer", next.id, { revision: next.revision, answer: "apple" });
  const before = c.snapshot().quiz!;
  c.act("back", before.id, { revision: before.revision });
  assert.equal(c.snapshot().quiz?.sheet.index, 0);
  const revised = c.snapshot().quiz!;
  c.act("answer", revised.id, { revision: revised.revision, answer: "apple" });
  await c.restart();
  const resumed = c.snapshot().quiz!;
  assert.equal(resumed.sheet.index, 1);
  assert.equal(resumed.question?.text, "走");
  c.act("answer", resumed.id, { revision: resumed.revision, answer: "wal" });
  assert.throws(
    () => c.act("answer", resumed.id, { revision: resumed.revision, answer: "wal" }),
    /题单已更新/,
  );
  assert.equal(c.db.prepare("SELECT count(*) n FROM inbox WHERE kind='grade'").get()?.n, 1);
  const grade = JSON.parse(
    String(c.db.prepare("SELECT payload FROM inbox WHERE kind='grade'").get()!.payload),
  );
  assert.equal(grade.answer, "1. apple\n2. wal");
  await c.run("miss");
  await c.run("grade");
  c.host.deliver();
  const done = c.snapshot();
  assert.equal(done.feedback.length, 1);
  assert.deepEqual(
    done.feedback[0].marks.map((m) => [m.word, m.correct]),
    [
      ["apple", 1],
      ["walk", 0],
    ],
  );
  assert.match(String(done.feedback[0].body), /答对 1 \/ 2/);
  assert.equal(done.book.words.find((w) => w.word === "apple")?.stage, 1);
  assert.equal(done.book.words.find((w) => w.word === "walk")?.stage, 0);
  assert.equal(c.db.prepare("SELECT count(*) n FROM marks").get()?.n, 2);
});

test("网页出题、开题和跳过不切换 TUI 会话，停用和恢复保留未交题单", async (t) => {
  const c = await setup(t);
  c.host.thread("new 聊天");
  c.act("start", "book");
  c.finishQuiz(1);
  const available = c.snapshot().available!;
  c.act("open-quiz", Number(available.id));
  assert.match(c.host.status(), /聊天/);
  const first = c.snapshot().quiz!;
  c.act("skip", first.id, { revision: first.revision });
  const oldWeb = c.host.web!;
  process.env.AOA_WORDS = "off";
  assert.throws(
    () =>
      oldWeb.act({
        action: "skip",
        objectId: String(first.id),
        requestId: "x",
        args: { revision: first.revision + 1 },
      }),
    /停用/,
  );
  await c.restart();
  assert.equal(c.host.web, undefined);
  process.env.AOA_WORDS = "on";
  await c.restart();
  const resumed = c.snapshot().quiz!;
  assert.equal(resumed.sheet.index, 1);
  assert.deepEqual(resumed.sheet.answers, ["（跳过）"]);
  assert.equal(resumed.revision, first.revision + 1);
});

test("网页删除必须获得精确批准，拒绝或旧词表授权不能删除，已记成绩保留", async (t) => {
  const c = await setup(t);
  markWord(c.db, "apple", true, undefined, Date.now(), "minute");
  const original = c.snapshot().book.revision;
  c.act("delete-word", "apple", { revision: original });
  const denied = Number(c.snapshot().deletions[0].id);
  decide(c.db, denied, false);
  await c.run();
  assert.equal(readWords().length, 2);
  c.act("delete-word", "apple", { revision: original });
  const stale = Number(c.snapshot().deletions[0].id);
  c.act("add-word", "book", { word: "run", meaning: "跑步", revision: original });
  decide(c.db, stale, true);
  await c.run();
  assert.equal(readWords().length, 3);
  assert.equal(c.snapshot().deletions[0].status, "failed");
  const revision = c.snapshot().book.revision;
  c.act("delete-word", "apple", { revision });
  const allowed = Number(c.snapshot().deletions[0].id);
  decide(c.db, allowed, true);
  await c.run();
  assert.deepEqual(
    readWords().map((w) => w.word),
    ["walk", "run"],
  );
  assert.equal(c.db.prepare("SELECT stage FROM progress WHERE word='apple'").get()?.stage, 1);
  assert.equal(c.db.prepare("SELECT count(*) n FROM model_calls").get()?.n, 0);
  assert.throws(() => c.act("switch-book", "demo/cet4", { revision: c.snapshot().book.revision }), /确认/);
  c.act("switch-book", "demo/cet4", { revision: c.snapshot().book.revision, confirm: true });
  assert.match(c.snapshot().book.title, /四级/);
  assert.equal(c.db.prepare("SELECT stage FROM progress WHERE word='apple'").get()?.stage, 1);
});

test("设置页使用当下的定时器和规则，只允许明确的设置操作", async (t) => {
  const c = await setup(t);
  let cancelCount = 0;
  const web = createWordsWeb(c.db, "minute", {
    active: () => undefined,
    editRound: () => {
      throw new Error("unexpected edit");
    },
    start: () => {
      throw new Error("unexpected start");
    },
    open: () => {
      throw new Error("unexpected open");
    },
    closed: () => false,
    timer: (args) => timerCard(c.db, "minute", args, { cancelChat: () => cancelCount++ }),
  });
  const settings = () => web.snapshot().settings;
  function act(action: string, args: WebAction["args"] = {}, objectId = "settings") {
    return web.act({ action, objectId, requestId: "test", args });
  }
  assert.equal(settings().review.paused, false);
  assert.equal(settings().chat.policy, "strict");
  assert.equal(settings().chat.interval, 120_000);
  act("review-pause");
  assert.equal(settings().review.paused, true);
  assert.equal(settings().chat.paused, false);
  act("chat-pause");
  assert.equal(settings().chat.paused, true);
  assert.equal(cancelCount, 1);
  act("chat-relaxed");
  act("chat-interval", { minutes: 7 });
  assert.equal(settings().chat.custom, true);
  assert.equal(settings().chat.interval, 420_000);
  assert.equal(settings().chat.policy, "relaxed");
  assert.equal(settings().chat.paused, true);
  const original = c.db.prepare("SELECT * FROM timers WHERE id='smalltalk'").get();
  for (const minutes of ["7m", "7", 0, -1, 1.5, 1441])
    assert.throws(() => act("chat-interval", { minutes }), /间隔/);
  assert.throws(() => act("chat-resume", {}, "book"), /不支持/);
  assert.throws(() => act("timer", { args: "chat resume" }), /不支持/);
  assert.throws(() => act("chat-now"), /暂停/);
  assert.deepEqual(c.db.prepare("SELECT * FROM timers WHERE id='smalltalk'").get(), original);
  act("chat-default");
  assert.equal(settings().chat.custom, false);
  assert.equal(settings().chat.interval, 120_000);
  act("chat-strict");
  act("chat-resume");
  assert.equal(settings().chat.policy, "strict");
  assert.equal(settings().chat.paused, false);
  assert.equal(settings().review.paused, true);
  assert.match(act("chat-now"), /立即/);
  assert.ok(Number(c.db.prepare("SELECT due FROM timers WHERE id='smalltalk'").get()?.due) <= Date.now());
  act("review-resume");
  assert.equal(settings().review.paused, false);
});

test("退出练习需明确确认并匹配版本，已交卷允许退出批改视图", async (t) => {
  const c = await setup(t);
  const quiz = "1 | 中译英 | 苹果 | a";
  let active: Round | undefined = {
    job: 42,
    session: 1,
    quiz,
    words: [],
    sheet: startSheet(quiz, 1),
    revision: 2,
    detached: false,
  };
  const finished: number[][] = [];
  const web = createWordsWeb(c.db, "minute", {
    active: () => active,
    editRound: () => {
      throw new Error("unexpected edit");
    },
    start: () => {
      throw new Error("unexpected start");
    },
    open: () => {
      throw new Error("unexpected open");
    },
    closed: () => false,
    finish(job, revision) {
      finished.push([job, revision]);
      if (active?.gradeId) active = { ...active, detached: true, revision: revision + 1 };
      else active = undefined;
      return "已退出练习。";
    },
  });
  function finish(objectId: string, args: WebAction["args"]) {
    return web.act({ action: "finish", objectId, requestId: "test", args });
  }
  assert.throws(() => finish("42", { revision: 2 }), /确认/);
  assert.throws(() => finish("42", { revision: 1, confirm: true }), /题单已更新/);
  assert.throws(() => finish("41", { revision: 2, confirm: true }), /题单已更新/);
  assert.deepEqual(finished, []);
  assert.match(finish("42", { revision: 2, confirm: true }), /退出/);
  assert.equal(web.snapshot().quiz, undefined);
  active = {
    job: 43,
    session: 1,
    quiz,
    words: [],
    sheet: startSheet(quiz, 1),
    revision: 4,
    detached: false,
    gradeId: 44,
  };
  finish("43", { revision: 4, confirm: true });
  assert.equal(web.snapshot().quiz?.detached, true);
  assert.throws(() => finish("43", { revision: 5, confirm: true }), /题单已更新/);
  assert.deepEqual(finished, [
    [42, 2],
    [43, 4],
  ]);
});

test("学习记忆区分今日词表内外的新词，并保留昵称、偏好和错词", async (t) => {
  const c = await setup(t);
  remember(c.db, "name", "小明");
  remember(c.db, "likes", "恐龙");
  markWord(c.db, "apple", false, "aple", Date.now(), "minute");
  markWord(c.db, "other", true, undefined, Date.now(), "minute");
  markWord(c.db, "walk", true, undefined, Date.now() - 86_400_000, "minute");
  const state = c.snapshot();
  assert.deepEqual(state.memory.notes, { name: "小明", likes: "恐龙" });
  assert.deepEqual(state.memory.today, { inside: ["apple"], outside: ["other"] });
  assert.equal(state.book.used, 2);
  assert.equal(state.book.words.find((w) => w.word === "apple")?.last_mistake, "aple");
  assert.equal(state.mistakes[0].word, "apple");
});

test("网页学习偏好可增改删且隔离 core/news 与称呼，快照不泄露未答题与工具权限可读", async (t) => {
  const c = await setup(t);
  remember(c.db, "name", "小明");
  c.act("save-preference", "preferences", { key: "words.likes", value: "恐龙与太空" });
  c.act("save-preference", "preferences", { key: "style", value: "多情境例句" });
  assert.deepEqual(c.snapshot().memory.notes, {
    name: "小明",
    likes: "恐龙与太空",
    style: "多情境例句",
  });
  for (const forbidden of ["name", "NAME", "words.name", "core.theme", "news.topic", "words.core.x", "a b"]) {
    assert.throws(
      () => c.act("save-preference", "preferences", { key: forbidden, value: "bad" }),
      /记忆|偏好名称/,
    );
  }
  c.act("delete-preference", "style");
  assert.deepEqual(c.snapshot().memory.notes, { name: "小明", likes: "恐龙与太空" });
  assert.throws(() => c.act("delete-preference", "name"), /记忆/);
  assert.throws(() => c.act("delete-preference", "missing"), /找不到/);

  // 词表选项附带 edition/count 且按年级自然排序
  const choices = c.snapshot().book.choices;
  const fullChoices = choices.filter((item) => item.edition === "wordlists");
  const demoChoices = choices.filter((item) => item.edition === "demo");
  assert.ok(fullChoices.length > 0 && demoChoices.length > 0);
  assert.ok(fullChoices.every((item) => typeof item.count === "number" && item.count > 0));
  assert.ok(
    fullChoices.findIndex((item) => item.id === "wordlists/grade3") <
      fullChoices.findIndex((item) => item.id === "wordlists/grade10"),
  );

  // 快照只暴露已答题干，不泄露后续题目；同时暴露 rules / approvals / trials
  c.act("start", "book");
  c.finishQuiz(1);
  c.act("open-quiz", Number(c.snapshot().available!.id));
  const q0 = c.snapshot().quiz!;
  assert.deepEqual(q0.answeredQuestions, []);
  c.act("answer", q0.id, { revision: q0.revision, answer: "apple" });
  const q1 = c.snapshot().quiz!;
  assert.deepEqual(q1.answeredQuestions, [{ number: 1, kind: "中译英", text: "苹果" }]);
  assert.equal(q1.question?.text, "走");

  const snap = c.snapshot();
  assert.ok(Array.isArray(snap.rules.allow) && Array.isArray(snap.rules.ask));
  assert.ok(Array.isArray(snap.approvals) && Array.isArray(snap.trials));
});

test("Words 网页 HTML 组装符合 CSP nonce、#notice 与无内联事件约束", async (t) => {
  const c = await setup(t);
  const page = c.host.web!.page;
  assert.ok(page.includes("</head>"));
  assert.ok(page.includes('id="notice"'));
  assert.ok(!page.includes("/* @words-styles */"));
  assert.ok(!page.includes("/* @words-script */"));
  assert.ok(page.includes("--accent: #13695d;"));
  assert.ok(page.includes('data-theme="dark"'));
  // 所有 <script> 标签都必须是无属性的裸标签，以便 local.ts 注入 CSP nonce
  assert.doesNotMatch(page, /<script\s+[^>]+>/i);
  assert.doesNotMatch(page, /\son[a-z]+\s*=/i);
});
