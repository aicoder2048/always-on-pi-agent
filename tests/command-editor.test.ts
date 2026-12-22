import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { CombinedAutocompleteProvider, getKeybindings, type TUI } from "@earendil-works/pi-tui";
import { completeAgent, inspectCommand } from "../core/agent.ts";
import { CommandEditor } from "../channels/tui/command-editor.ts";
import { complete } from "../runtime/bridge.ts";

const worker = {
  id: "worker", app: "words", role: "Coach", title: "教练", summary: "", model: "", modelHint: "", promptPath: "",
  promptParagraphs: [], contextSummary: "", contextRows: [], contextHint: "", toolsSummary: "", toolsRows: [], toolsHint: "",
};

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
    { completing: () => ["words", "tea"] },
  );
  editor.setAutocompleteProvider(
    new CombinedAutocompleteProvider(
      [
        { name: "aoa:" + inspectCommand, getArgumentCompletions: (p) => completeAgent(p, [{ id: "words", agents: () => [worker] }]) },
        { name: "aoa:words", getArgumentCompletions: (p) => complete(["open"], p) },
        { name: "aoa:tea", getArgumentCompletions: (p) => complete(["brew"], p) },
        { name: "aoa:news", getArgumentCompletions: (p) => complete(["open"], p) },
        { name: "aoa:inbox", getArgumentCompletions: (p) => complete(["main", "12", "11"], p) },
        {
          name: "aoa:goals",
          getArgumentCompletions: (p) =>
            p.startsWith("pause ")
              ? [
                  { value: "pause G1", label: "G1", description: "长期目标 1" },
                  { value: "pause G2", label: "G2", description: "长期目标 2" },
                ]
              : complete(["new ", "pause ", "G1"], p),
        },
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

test("Tab 补齐 /aoa:agent 后立即列出角色，选中角色后立即列出基石与 last", async (t) => {
  const prevWords = process.env.AOA_WORDS;
  const prevNews = process.env.AOA_NEWS;
  process.env.AOA_WORDS = "on";
  process.env.AOA_NEWS = "off";
  t.after(() => {
    if (prevWords === undefined) delete process.env.AOA_WORDS;
    else process.env.AOA_WORDS = prevWords;
    if (prevNews === undefined) delete process.env.AOA_NEWS;
    else process.env.AOA_NEWS = prevNews;
  });
  const { editor, type } = setup();
  await type("/aoa:age");
  assert.deepEqual(await type("\t"), ["main", "worker", "last"]);
  assert.equal(editor.getText(), "/aoa:agent ");
  await type("wo");
  assert.deepEqual(await type("\t"), ["model", "prompt", "context", "tools", "last"]);
  await type("to");
  assert.deepEqual(await type("\t"), []);
  assert.equal(editor.getText(), "/aoa:agent worker tools");
  let submitted = "";
  editor.onSubmit = (text) => (submitted = text);
  await type("\r");
  assert.equal(submitted, "/aoa:agent worker tools");
});

test("手打空格也会打开下一层，Esc 可以关闭", async (t) => {
  const prevWords = process.env.AOA_WORDS;
  const prevNews = process.env.AOA_NEWS;
  process.env.AOA_WORDS = "on";
  process.env.AOA_NEWS = "off";
  t.after(() => {
    if (prevWords === undefined) delete process.env.AOA_WORDS;
    else process.env.AOA_WORDS = prevWords;
    if (prevNews === undefined) delete process.env.AOA_NEWS;
    else process.env.AOA_NEWS = prevNews;
  });
  const { type } = setup();
  assert.deepEqual(await type("/aoa:agent "), ["main", "worker", "last"]);
  assert.deepEqual(await type("\x1b"), []);
  assert.deepEqual(await type("main"), []);
  assert.deepEqual(await type(" "), ["model", "prompt", "context", "tools", "last"]);
});

test("两个应用都只补全 open，手打完整命令时回车执行", async () => {
  for (const app of ["news", "words"]) {
    const { type, editor } = setup();
    const command = "/aoa:" + app + " ";
    assert.deepEqual(await type(command), ["open"]);
    await type("\t");
    assert.equal(editor.getText(), command + "open");
    let submitted = "";
    editor.onSubmit = (text) => (submitted = text);
    await type("\r");
    assert.equal(submitted, command + "open");
  }
});

test("手打空格自动补全 inbox 和 goals 二级参数", async () => {
  const { type } = setup();
  assert.deepEqual(await type("/aoa:inbox "), ["main", "12", "11"]);
  const second = setup();
  assert.deepEqual(await second.type("/aoa:goals "), ["new", "pause", "G1"]);
  await second.type("\x1b");
  assert.deepEqual(await second.type("pause "), ["G1", "G2"]);
});

test("补齐任意应用的命令后立即列出参数，没有参数的命令不列", async () => {
  for (const [command, option] of [["tea", "brew"], ["words", "open"]]) {
    const { type } = setup();
    await type("/aoa:" + command.slice(0, -1));
    assert.ok((await type("\t")).includes(option), command);
  }
  const { type } = setup();
  await type("/aoa:new");
  assert.equal((await type("\t")).includes("open"), false);
});
