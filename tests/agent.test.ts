import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CombinedAutocompleteProvider } from "@earendil-works/pi-tui";
import { openDb } from "../extensions/db.ts";
import { completeAgent, agentCard, inspectCommand } from "../extensions/agent.ts";
import { remember } from "../extensions/memory.ts";

test("Pi 补全先选角色，再补齐整条命令的第二个参数", async (t) => {
  const provider = new CombinedAutocompleteProvider(
    [{ name: inspectCommand, getArgumentCompletions: completeAgent }],
    process.cwd(),
  );
  const command = "/" + inspectCommand + " ";
  async function apply(line: string) {
    const result = await provider.getSuggestions([line], 0, line.length, { signal: t.signal });
    assert.ok(result);
    return provider.applyCompletion([line], 0, line.length, result.items[0], result.prefix).lines[0];
  }
  const first = await apply(command + "wo");
  assert.equal(first, command + "worker ");
  assert.equal(await apply(first + "to"), command + "worker tools");
  assert.deepEqual(
    completeAgent("main ")?.map((item) => item.label),
    ["model", "prompt", "context", "tools"],
  );
  assert.equal(completeAgent("other "), null);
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
  for (const name of ["context", "models", "prompts", "tools"]) mkdirSync(name);
  writeFileSync("models/worker-subagent.md", "example/coach:low");
  writeFileSync("prompts/main-agent.system.md", "你好，{学生名字}。我是{智能体名字}，搭档是{教练名字}。\n负责前台。");
  writeFileSync("prompts/worker-subagent.system.md", "我是{教练名字}，搭档是{智能体名字}。\n\n帮学生批改。");
  writeFileSync("context/words.txt", "elephant: 大象\nvolcano: 火山\n");
  writeFileSync(
    "tools/builtin.md",
    "read: deny\nbash: deny\npowershell: deny\nedit: deny\nwrite: deny\ngrep: deny\nfind: ask\nls: allow\n",
  );
  writeFileSync("tools/custom.md", "mark_word: allow\ndelete_word: ask\n");
  db.exec("INSERT INTO progress(word,due,mastered,updated) VALUES ('volcano',0,1,0)");
  remember(db, "name", "小明");
  remember(db, "likes", "大象");

  const view = (args: string) => agentCard(db, "example/live:high", args);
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
  assert.match(text("main prompt"), /你好，小明。我是青鸟，搭档是豆芽/);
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
