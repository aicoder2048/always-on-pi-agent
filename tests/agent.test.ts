import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { CombinedAutocompleteProvider } from "@earendil-works/pi-tui";
import { openWordsDb as openDb } from "../apps/words/database/words-db.ts";

import { completeAgent, agentCard, inspectCommand, listAgents } from "../core/agent.ts";
import { startCall } from "../runtime/calls.ts";
import { remember } from "../apps/words/database/memory.ts";
import * as words from "../apps/words/index.ts";
import * as news from "../apps/news/index.ts";

const wordsApp = (db: DatabaseSync) => ({ id: words.id, toolUses: words.tools, ...words.parts(() => db) });

test("Pi 补全先选角色，再补齐整条命令的第二个参数", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const complete = (prefix: string) => completeAgent(prefix, [wordsApp(db)]);
  const provider = new CombinedAutocompleteProvider(
    [{ name: "aoa:" + inspectCommand, getArgumentCompletions: complete }],
    process.cwd(),
  );
  const command = "/aoa:" + inspectCommand + " ";
  async function apply(line: string) {
    const result = await provider.getSuggestions([line], 0, line.length, { signal: t.signal });
    assert.ok(result);
    return provider.applyCompletion([line], 0, line.length, result.items[0], result.prefix).lines[0];
  }
  const first = await apply(command + "wo");
  assert.equal(first, command + "worker ");
  assert.equal(await apply(first + "to"), command + "worker tools");
  assert.equal(await apply(first + "la"), command + "worker last");
  assert.deepEqual(
    complete("main ")?.map((item) => item.label),
    ["model", "prompt", "context", "tools", "last"],
  );
  assert.equal(complete("last "), null);
  assert.equal(complete("other "), null);
});

test("四大基石分角色展示模型、实际提示词、上下文和工具权限", (t) => {
  const previous = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "aoa-agent-"));
  const db = openDb(":memory:");
  t.after(() => {
    db.close();
    process.chdir(previous);
    rmSync(dir, { recursive: true });
  });
  process.chdir(dir);
  for (const name of ["context/apps/words","core/models","core/prompts","apps/words/models","apps/words/prompts","apps/words/tools"]) mkdirSync(name,{recursive:true});
  writeFileSync("apps/words/models/worker-subagent.md", "example/coach:low");
  writeFileSync("core/prompts/main-agent.system.md", "你好，{学生名字}。我是{智能体名字}。\n<!-- Apps -->\n负责前台。");
  writeFileSync("apps/words/prompts/words.system.md", "搭档是{教练名字}。");
  writeFileSync("apps/words/prompts/worker-subagent.system.md", "我是{教练名字}，搭档是{智能体名字}。\n\n帮学生批改。");
  writeFileSync("context/apps/words/words.txt", "elephant: 大象\nvolcano: 火山\n");
  writeFileSync(
    "apps/words/tools/builtin.md",
    "read: deny\nbash: deny\npowershell: deny\nedit: deny\nwrite: deny\ngrep: deny\nfind: ask\nls: allow\n",
  );
  writeFileSync("apps/words/tools/custom.md", "mark_word: allow\ndelete_word: ask\n");
  db.exec("INSERT INTO progress(word,due,mastered,updated) VALUES ('volcano',0,1,0)");
  remember(db, "name", "小明");
  remember(db, "likes", "大象");

  const view = (args: string) => agentCard(db, "example/live:high", args, [wordsApp(db)]);
  const text = (args: string) =>
    view(args)
      .rows.map((row) => row.text)
      .join("\n");
  assert.match(view("").title, /四大基石/);
  for (const args of ["unknown", "main invalid", "worker model more"]) {
    assert.ok(view(args).rows.some((row) => row.tone === "warning"));
  }
  for (const agent of ["main", "worker"]) {
    assert.deepEqual(
      view(agent).rows.map((row) => row.label),
      ["model", "prompt", "context", "tools"],
    );
  }
  assert.match(text("main model"), /live.*high/s);
  assert.match(text("worker model"), /coach.*low/s);
  assert.match(text("main prompt"), /你好，小明。我是青鸟。\n搭档是豆芽。\n负责前台。/);
  assert.equal(text("worker prompt"), "我是豆芽，搭档是青鸟。\n帮学生批改。");
  assert.match(text("main context"), /本次会话/);
  assert.match(text("worker context"), /1 条学习特点.*2 个词.*0 个到期.*今日可学新词 1/s);
  assert.doesNotMatch(text("worker context"), /elephant|大象|volcano|火山/);
  assert.match(text("main tools"), /enqueue_task/);
  assert.doesNotMatch(text("main tools"), /mark_word/);
  const groups = view("worker tools").rows;
  assert.match(groups.find((row) => row.label?.includes("ask"))!.text, /find.*delete_word/);
  assert.match(groups.find((row) => row.label?.includes("deny"))!.text, /read.*bash/);
  assert.match(groups.find((row) => row.label?.includes("allow"))!.text, /ls.*mark_word/);
});

test("动态发现 News 子智能体并支持查看主/子智能体与规划器的最近真实 Prompt", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const apps = [wordsApp(db), { id: news.id, agents: (model: string) => news.agents(db, model) }];

  assert.deepEqual(
    completeAgent("", apps)?.map((item) => item.label),
    ["main", "worker", "researcher", "last"],
  );
  const researcher = agentCard(db, "example/live:high", "researcher", apps);
  assert.deepEqual(
    researcher.rows.map((row) => row.label),
    ["model", "prompt", "context", "tools"],
  );
  const researcherPromptRow = researcher.rows.find((row) => row.label === "prompt")!;
  assert.equal(researcherPromptRow.text.includes("\n"), false);
  assert.match(researcher.subtitle ?? "", /Researcher \/ Writer/);
  assert.match(
    agentCard(db, "example/live:high", "researcher tools", apps).rows.map((r) => r.text).join("\n"),
    /受限 JSON/,
  );

  // Empty last prompt state before any LLM calls
  assert.match(
    agentCard(db, "example/live:high", "main last", apps).rows.map((r) => r.text).join("\n"),
    /尚未产生真实模型调用/,
  );

  // Capture real calls for main, worker, researcher, and planner
  startCall(
    db,
    { role: "main", agent: "main", reference: "main", identity: "id123456", context: "会话 1 · 输入 2" },
    { model: "example/live:high", systemPrompt: "我是青鸟系统提示词", prompt: "爸问：今天天气怎么样？", tools: ["enqueue_task"] },
  );
  startCall(
    db,
    { role: "worker", agent: "worker", app: "words", reference: "7", context: "任务 #7 · quiz" },
    { model: "example/coach:low", systemPrompt: "我是豆芽教练系统提示词", prompt: "请用 apple 和 walk 出两道题", tools: [] },
  );
  startCall(
    db,
    { role: "planner", agent: "researcher", app: "news", reference: "8", context: "News · 选题 · 材料 S1" },
    { model: "example/live:high", systemPrompt: "你是青鸟的选题助手", prompt: '{"topic":"AI Agent"}', tools: [] },
  );
  startCall(
    db,
    { role: "planner", agent: "planner", app: "words", reference: "E1", context: "E1 · 父目标" },
    { model: "example/live:high", systemPrompt: "教学试验规划系统提示词", prompt: "规划一轮复习试验", tools: [] },
  );

  const mainLastText = agentCard(db, "example/live:high", "main last", apps).rows.map((r) => r.text).join("\n");
  assert.match(mainLastText, /爸问：今天天气怎么样？/);
  assert.match(mainLastText, /我是青鸟系统提示词/);

  const workerLastText = agentCard(db, "example/live:high", "worker last", apps).rows.map((r) => r.text).join("\n");
  assert.match(workerLastText, /请用 apple 和 walk 出两道题/);
  assert.match(workerLastText, /我是豆芽教练系统提示词/);

  const resLastText = agentCard(db, "example/live:high", "researcher last", apps).rows.map((r) => r.text).join("\n");
  assert.match(resLastText, /AI Agent/);
  assert.match(resLastText, /你是青鸟的选题助手/);

  const plannerLastText = agentCard(db, "example/live:high", "planner last", apps).rows.map((r) => r.text).join("\n");
  assert.match(plannerLastText, /规划一轮复习试验/);

  const digest = agentCard(db, "example/live:high", "last", apps).rows.map((r) => `${r.label} ${r.text}`).join("\n");
  for (const key of ["main", "worker", "researcher", "planner"]) {
    assert.ok(digest.includes(key), `digest missing ${key}`);
  }

  const overview = listAgents(db, "example/live:high", apps);
  assert.deepEqual(
    overview.map((a) => [a.id, a.hasLastPrompt]),
    [
      ["main", true],
      ["worker", true],
      ["researcher", true],
    ],
  );
});
