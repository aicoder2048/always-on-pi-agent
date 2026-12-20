import { workerName } from "../../extensions/config.ts";
import worker from "../../extensions/worker.ts";

const argv = process.argv.slice(2);
const system = argv[argv.indexOf("--system-prompt") + 1] ?? "";
if (!system.includes(`单词教练${workerName}`) || /\{(智能体|教练|学生)名字\}/.test(system)) {
  throw new Error("子 Agent 的系统提示词没有替换好名字：" + system.slice(0, 40));
}

const mode = process.env.STUB_PI;
const hooks = {};
const tools = {};
worker({
  on(name, handler) {
    hooks[name] = handler;
  },
  registerTool(tool) {
    tools[tool.name] = tool;
  },
});

function send(event) {
  console.log(JSON.stringify(event));
}

function answer(text) {
  send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } });
}

async function call(toolName, input) {
  send({ type: "tool_execution_start", toolName });
  const result = hooks.tool_call({ toolName, input }, { abort() {} });
  if (result?.block) process.exit(0);
  return tools[toolName].execute("call", input);
}

if (mode === "smalltalk") {
  const args = process.argv.slice(2);
  if (!args.includes("--no-tools") || ["--tools", "-e", "--skill"].some((flag) => args.includes(flag))) {
    throw new Error("主动闲聊不应加载工具或技能");
  }
  if (!args.at(-1).includes("任务类型 smalltalk")) throw new Error("缺少闲聊模板");
  answer("嗨，今天来听个双关笑话吧！");
} else if (mode === "hang") {
  setTimeout(() => process.exit(1), 60_000);
} else if (mode === "delete" || mode === "different") {
  const word = mode === "delete" ? "apple" : "walk";
  await call("delete_word", { word });
  answer("已删除 " + word);
} else if (mode === "miss" || mode === "grade") {
  await call("mark_word", { word: "apple", correct: true });
  if (mode === "grade") {
    await call("mark_word", { word: "walk", correct: false, mistake: "漏写了 k" });
  }
  answer("批改好了");
} else if (mode === "broken") {
  console.error("prefix" + "x".repeat(2048) + "末尾");
  process.exitCode = 1;
} else {
  answer("先想想");
  answer("题目\u2028来了\u2029！");
}
hooks.session_shutdown();
