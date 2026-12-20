import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { CombinedAutocompleteProvider, getKeybindings, type TUI } from "@earendil-works/pi-tui";
import { completeAgent, inspectCommand } from "../extensions/agent.ts";
import { CommandEditor } from "../extensions/command-editor.ts";
import { completeTimer } from "../extensions/timers.ts";

function setup() {
  const plain = (text: string) => text;
  const editor = new CommandEditor(
    { requestRender() {}, terminal: { rows: 32 } } as TUI,
    {
      borderColor: plain,
      selectList: {
        selectedPrefix: plain,
        selectedText: plain,
        description: plain,
        noMatch: plain,
        scrollInfo: plain,
      },
    },
    getKeybindings() as KeybindingsManager,
  );
  editor.setAutocompleteProvider(
    new CombinedAutocompleteProvider(
      [
        { name: inspectCommand, getArgumentCompletions: completeAgent },
        { name: "timer", getArgumentCompletions: completeTimer },
      ],
      process.cwd(),
    ),
  );
  async function type(keys: string) {
    for (const key of keys) editor.handleInput(key);
    await setImmediate();
    return editor
      .render(100)
      .slice(3)
      .map((line) => line.trim().replace(/^→ /, "").split(/\s+/)[0]);
  }
  return { editor, type };
}

test("Tab 补齐 /agent 后立即列出角色，选中角色后立即列出四项", async () => {
  const { editor, type } = setup();
  await type("/age");
  assert.deepEqual(await type("\t"), ["main", "worker"]);
  assert.equal(editor.getText(), "/agent ");
  await type("wo");
  assert.deepEqual(await type("\t"), ["model", "prompt", "context", "tools"]);
  await type("to");
  assert.deepEqual(await type("\t"), []);
  assert.equal(editor.getText(), "/agent worker tools");
  let submitted = "";
  editor.onSubmit = (text) => (submitted = text);
  await type("\r");
  assert.equal(submitted, "/agent worker tools");
});

test("手打空格也会打开下一层，Esc 可以关闭", async () => {
  const { type } = setup();
  assert.deepEqual(await type("/agent "), ["main", "worker"]);
  assert.deepEqual(await type("\x1b"), []);
  assert.deepEqual(await type("main"), []);
  assert.deepEqual(await type(" "), ["model", "prompt", "context", "tools"]);
});

test("/timer chat 连续补齐策略、频率和间隔", async () => {
  const { type, editor } = setup();
  editor.setAutocompleteMaxVisible(8);
  await type("/tim");
  assert.deepEqual(await type("\t"), ["pause", "resume", "chat"]);
  await type("c");
  assert.deepEqual(await type("\t"), ["pause", "resume", "relaxed", "strict", "every", "now"]);
  await type("e");
  assert.deepEqual(await type("\t"), ["1m", "5m", "30m", "2h", "default"]);
  await type("5");
  assert.deepEqual(await type("\t"), []);
  assert.equal(editor.getText(), "/timer chat every 5m");
});

test("手打完整的闲聊命令后回车直接执行", async () => {
  const { type, editor } = setup();
  const commands = ["/timer chat", "/timer chat now", "/timer chat every 5m"];
  const submitted: string[] = [];
  editor.onSubmit = (text) => submitted.push(text);
  for (const command of commands) {
    assert.deepEqual(await type(command), []);
    await type("\r");
  }
  assert.deepEqual(submitted, commands);
});
