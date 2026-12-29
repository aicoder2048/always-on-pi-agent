import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openDb } from "../runtime/db.ts";
import { remember } from "../core/notes.ts";
import {
  MAX_MEMORY_BYTES,
  deleteMemory,
  indexMentionsPath,
  installMemory,
  listMemory,
  loadMemoryBaseline,
  memoryLoadMode,
  readMemory,
  recordReported,
  suggestMemoryPaths,
  writeMemory,
} from "../core/memory.ts";
import { systemPrompt } from "../core/agent.ts";
import { createMemoryTools } from "../runtime/memory-tools.ts";

test("installMemory is idempotent and read/list/delete work cleanly", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());

  // Safe on bare DB before installMemory
  assert.equal(readMemory(db, "instructions.md"), undefined);
  assert.deepEqual(listMemory(db), []);
  assert.equal(deleteMemory(db, "instructions.md"), false);
  assert.equal(loadMemoryBaseline(db), "");

  installMemory(db);
  installMemory(db);

  writeMemory(db, {
    path: "instructions.md",
    kind: "instructions",
    summary: "核心指令",
    content: "回复简洁明了。",
    now: 1000,
  });
  writeMemory(db, {
    path: "notes/user-style.md",
    kind: "note",
    summary: "偏好要点列表",
    content: "用户喜欢先看结论再看细节。",
    now: 2000,
  });
  writeMemory(db, {
    path: "progress/onboarding.md",
    kind: "progress",
    summary: "完成环境初始化",
    content: "已经配置好所有依赖。",
    now: 3000,
  });

  const entry = readMemory(db, "notes/user-style.md");
  assert.deepEqual(entry, {
    path: "notes/user-style.md",
    kind: "note",
    summary: "偏好要点列表",
    content: "用户喜欢先看结论再看细节。",
    updated: 2000,
  });

  assert.equal(listMemory(db).length, 3);
  assert.deepEqual(
    listMemory(db, "note").map((e) => e.path),
    ["notes/user-style.md"],
  );

  // Upsert updates content and summary
  writeMemory(db, {
    path: "notes/user-style.md",
    kind: "note",
    summary: "偏好简短要点",
    content: "更新后的正文。",
    now: 4000,
  });
  assert.equal(readMemory(db, "notes/user-style.md")?.summary, "偏好简短要点");
  assert.equal(readMemory(db, "notes/user-style.md")?.updated, 4000);

  assert.equal(deleteMemory(db, "notes/user-style.md"), true);
  assert.equal(deleteMemory(db, "notes/user-style.md"), false);
  assert.equal(readMemory(db, "notes/user-style.md"), undefined);
});

test("writeMemory validates safe relative paths, kind, and 16KB size cap", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  installMemory(db);

  const badPaths = [
    "",
    "/etc/passwd",
    "../secret.md",
    "notes/../secret.md",
    "notes/./a.md",
    "notes//a.md",
    "notes/a.md/",
    "notes\\a.md",
    "notes/a\0.md",
    "notes/bad name.md",
    "a".repeat(257),
  ];
  for (const path of badPaths) {
    assert.throws(
      () => writeMemory(db, { path, kind: "note", content: "ok" }),
      /Invalid memory path/,
      `expected rejection for path: ${JSON.stringify(path)}`,
    );
  }

  assert.throws(
    () =>
      writeMemory(db, {
        path: "notes/bad-kind.md",
        kind: "bogus" as never,
        content: "ok",
      }),
    /Invalid memory kind/,
  );

  assert.throws(
    () =>
      writeMemory(db, {
        path: "notes/too-big.md",
        kind: "note",
        content: "x".repeat(MAX_MEMORY_BYTES + 1),
      }),
    /exceeds/,
  );

  // Exactly at cap succeeds
  writeMemory(db, {
    path: "notes/exact.md",
    kind: "note",
    content: "x".repeat(MAX_MEMORY_BYTES),
  });
  assert.equal(readMemory(db, "notes/exact.md")?.content.length, MAX_MEMORY_BYTES);
});

test("recordReported appends ref-tagged single lines and rotates at maxEntries", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  installMemory(db);

  recordReported(db, "第一条\n换行折叠", "job:1", 3);
  recordReported(db, "第二条", undefined, 3);
  recordReported(db, "第三条", "job:3", 3);
  recordReported(db, "第四条", "job:4", 3);

  const reported = readMemory(db, "reported.md");
  assert.ok(reported);
  assert.equal(reported.kind, "reported");
  const lines = reported.content.split("\n");
  assert.equal(lines.length, 3);
  assert.doesNotMatch(reported.content, /第一条/);
  assert.match(lines[0], /第二条/);
  assert.match(lines[1], /\(job:3\) 第三条/);
  assert.match(lines[2], /\(job:4\) 第四条/);
});

test("loadMemoryBaseline is lean: includes instructions, index, one-line summaries, reported, and core.memory.* (excluding name)", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());

  assert.equal(loadMemoryBaseline(db), "");

  // Setting only name should keep baseline empty
  remember(db, "name", "小明");
  assert.equal(loadMemoryBaseline(db), "");

  // Setting core.memory.* note should appear
  remember(db, "tone", "温和鼓励");
  assert.match(loadMemoryBaseline(db), /tone: 温和鼓励/);
  assert.doesNotMatch(loadMemoryBaseline(db), /小明/);

  installMemory(db);
  writeMemory(db, {
    path: "instructions.md",
    kind: "instructions",
    content: "始终用中文回复。",
  });
  writeMemory(db, {
    path: "index.md",
    kind: "index",
    content: "常用资料位于 notes/ 与 progress/。",
  });
  writeMemory(db, {
    path: "notes/secret-body.md",
    kind: "note",
    summary: "笔记摘要一句话",
    content: "这是不应该直接注入启动提示词的长正文_UNIQUE_NOTE_BODY。",
  });
  writeMemory(db, {
    path: "progress/phase1.md",
    kind: "progress",
    summary: "阶段一已完成",
    content: "这是进度长正文_UNIQUE_PROGRESS_BODY。",
  });
  recordReported(db, "已完成每日汇报", "timer:daily");

  const baseline = loadMemoryBaseline(db);
  assert.match(baseline, /始终用中文回复。/);
  assert.match(baseline, /常用资料位于 notes\/ 与 progress\/。/);
  assert.match(baseline, /- notes\/secret-body\.md: 笔记摘要一句话/);
  assert.match(baseline, /- progress\/phase1\.md: 阶段一已完成/);
  assert.doesNotMatch(baseline, /UNIQUE_NOTE_BODY/);
  assert.doesNotMatch(baseline, /UNIQUE_PROGRESS_BODY/);
  assert.match(baseline, /\(timer:daily\) 已完成每日汇报/);
  assert.match(baseline, /tone: 温和鼓励/);
});

test("systemPrompt is unchanged when memory is empty and appends section when non-empty", (t) => {
  const prev = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "aoa-mem-prompt-"));
  const db = openDb(":memory:");
  t.after(() => {
    db.close();
    process.chdir(prev);
    rmSync(dir, { recursive: true, force: true });
  });
  process.chdir(dir);
  mkdirSync("core/prompts", { recursive: true });
  writeFileSync("core/prompts/main-agent.system.md", "你好，{学生名字}。我是{智能体名字}。");

  const emptyPrompt = systemPrompt(db, []);
  assert.equal(emptyPrompt.includes("## 长期记忆"), false);

  installMemory(db);
  writeMemory(db, {
    path: "instructions.md",
    kind: "instructions",
    content: "回答控制在三句话以内。",
  });
  const filledPrompt = systemPrompt(db, []);
  assert.equal(
    filledPrompt,
    `${emptyPrompt}\n\n## 长期记忆\n${loadMemoryBaseline(db)}`,
  );
});

test("createMemoryTools respects allowWrite and executes read/list/write cleanly", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  installMemory(db);

  const readOnlyTools = createMemoryTools(db);
  assert.deepEqual(
    readOnlyTools.map((tool) => tool.name),
    ["memory_list", "memory_read"],
  );

  const readWriteTools = createMemoryTools(db, { allowWrite: true });
  assert.deepEqual(
    readWriteTools.map((tool) => tool.name),
    ["memory_list", "memory_read", "memory_write"],
  );

  const [listTool, readTool, writeTool] = readWriteTools;
  const writeRes = await writeTool.execute(
    "call-1",
    { path: "notes/test.md", kind: "note", summary: "测试摘要", content: "测试正文" },
    undefined,
    undefined,
    undefined as never,
  );
  assert.match(writeRes.content[0].type === "text" ? writeRes.content[0].text : "", /已写入记忆/);

  const listRes = await listTool.execute(
    "call-2",
    { kind: "note" },
    undefined,
    undefined,
    undefined as never,
  );
  const listText = listRes.content[0].type === "text" ? listRes.content[0].text : "";
  assert.match(listText, /notes\/test\.md \[note\]: 测试摘要/);

  const readRes = await readTool.execute(
    "call-3",
    { path: "notes/test.md" },
    undefined,
    undefined,
    undefined as never,
  );
  const readText = readRes.content[0].type === "text" ? readRes.content[0].text : "";
  assert.match(readText, /测试正文/);

  const missingRes = await readTool.execute(
    "call-4",
    { path: "notes/missing.md" },
    undefined,
    undefined,
    undefined as never,
  );
  const missingText = missingRes.content[0].type === "text" ? missingRes.content[0].text : "";
  assert.match(missingText, /未找到记忆/);
});

test("recordReported truncates long Chinese entries and trims oldest lines to stay within MAX_MEMORY_BYTES", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  installMemory(db);

  // 10,000 Chinese chars (~30KB UTF-8) must truncate cleanly and never throw
  const huge = "中".repeat(10_000);
  assert.doesNotThrow(() => recordReported(db, huge, "job:huge", 20));
  const entry = readMemory(db, "reported.md");
  assert.ok(entry);
  assert.ok(Buffer.byteLength(entry.content, "utf8") <= MAX_MEMORY_BYTES);
  assert.ok(entry.content.endsWith("…"));
  assert.ok(Array.from(entry.content).length < 600);

  // Appending many 500-char Chinese entries (~1.5KB each) must drop oldest lines to stay <= 16KB
  for (let i = 0; i < 15; i++) {
    recordReported(db, `${String(i).padStart(2, "0")}-${"汉".repeat(497)}`, `job:${i}`, 20);
  }
  const trimmed = readMemory(db, "reported.md");
  assert.ok(trimmed);
  const bytes = Buffer.byteLength(trimmed.content, "utf8");
  assert.ok(bytes <= MAX_MEMORY_BYTES, `expected <= ${MAX_MEMORY_BYTES} bytes, got ${bytes}`);
  const lines = trimmed.content.split("\n");
  assert.ok(lines.length < 15, `expected oldest lines trimmed, got ${lines.length}`);
  assert.doesNotMatch(trimmed.content, /job:huge/);
  assert.match(lines[lines.length - 1], /\(job:14\)/);
});

test("systemPrompt honors opts.tools when apps have no tools", (t) => {
  const prev = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "aoa-mem-tools-prompt-"));
  const db = openDb(":memory:");
  t.after(() => {
    db.close();
    process.chdir(prev);
    rmSync(dir, { recursive: true, force: true });
  });
  process.chdir(dir);
  mkdirSync("core/prompts", { recursive: true });
  writeFileSync("core/prompts/main-agent.system.md", "你好，{学生名字}。我是{智能体名字}。");

  const withoutTools = systemPrompt(db, []);
  assert.match(withoutTools, /没有可调用的工具/);

  const withExtraTools = systemPrompt(db, [], { tools: true });
  assert.doesNotMatch(withExtraTools, /没有可调用的工具/);
});

test("suggestMemoryPaths returns similar existing paths and respects limit", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  installMemory(db);

  for (const path of [
    "instructions.md",
    "index.md",
    "notes/user-style.md",
    "notes/user-goals.md",
    "notes/study-plan.md",
    "progress/user-week1.md",
    "reported.md",
  ]) {
    writeMemory(db, { path, kind: "note", content: "x" });
  }

  const byPrefix = suggestMemoryPaths(db, "notes/user", 5);
  assert.deepEqual(byPrefix, ["notes/user-goals.md", "notes/user-style.md"]);

  const byBasename = suggestMemoryPaths(db, "style", 5);
  assert.deepEqual(byBasename, ["notes/user-style.md"]);

  const limited = suggestMemoryPaths(db, "user", 2);
  assert.equal(limited.length, 2);

  assert.deepEqual(suggestMemoryPaths(db, "zzzz-no-match"), []);
});

test("indexMentionsPath checks index.md read-only without mutating it", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  installMemory(db);

  assert.equal(indexMentionsPath(db, "notes/old.md"), false);

  const body = "索引：\n- notes/old.md: 旧笔记\n- notes/keep.md: 保留";
  writeMemory(db, { path: "index.md", kind: "index", content: body });

  assert.equal(indexMentionsPath(db, "notes/old.md"), true);
  assert.equal(indexMentionsPath(db, "notes/other.md"), false);
  assert.equal(readMemory(db, "index.md")?.content, body);
});

test("createMemoryTools never exposes a delete tool", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  installMemory(db);

  for (const tool of createMemoryTools(db, { allowWrite: true })) {
    assert.doesNotMatch(tool.name, /delete|remove/i);
  }
});

test("memoryLoadMode matches loadMemoryBaseline exactly for full, summary, and none", () => {
  assert.equal(memoryLoadMode({ path: "instructions.md", kind: "instructions" }), "full");
  assert.equal(memoryLoadMode({ path: "index.md", kind: "index" }), "full");
  assert.equal(memoryLoadMode({ path: "reported.md", kind: "reported" }), "full");
  assert.equal(memoryLoadMode({ path: "notes/pref.md", kind: "note" }), "summary");
  assert.equal(memoryLoadMode({ path: "progress/phase1.md", kind: "progress" }), "summary");
  assert.equal(memoryLoadMode({ path: "rules.md", kind: "instructions" }), "none");
  assert.equal(memoryLoadMode({ path: "other/index.md", kind: "index" }), "none");
  assert.equal(memoryLoadMode({ path: "other/reported.md", kind: "reported" }), "none");
});

test("memory_write tool description states instructions.md and index.md requirement", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  installMemory(db);

  const writeTool = createMemoryTools(db, { allowWrite: true }).find((tool) => tool.name === "memory_write");
  assert.ok(writeTool);
  assert.match(writeTool.description, /instructions\.md/);
  assert.match(writeTool.description, /index\.md/);
  assert.match(writeTool.description, /不会自动带上/);
});

test("memory_write tool description says when to write and that a path is overwritten", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());

  const writeTool = createMemoryTools(db, { allowWrite: true }).find((tool) => tool.name === "memory_write");
  assert.ok(writeTool);
  assert.match(writeTool.description, /长期偏好/);
  assert.match(writeTool.description, /不用等用户说「记住」/);
  assert.match(writeTool.description, /整条覆盖/);
});
