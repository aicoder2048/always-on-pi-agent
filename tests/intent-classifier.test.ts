import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore, type TranscriptContext } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { openDb } from "../runtime/db.ts";
import { createIntentClassifier } from "../runtime/intent-classifier.ts";
import { workspace } from "./host-fixture.ts";

const actions = [{ id: "core.goal", app: "core", slash: "/bot goal", description: "查看目标", risk: "read" }];
const chat = { kind: "chat" };

async function fixture(t: TestContext) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
  });
  const faux = fauxProvider({ tokenSize: { min: 1, max: 1 } });
  runtime.registerNativeProvider(faux.provider);
  const modelRegistry = new ModelRegistry(runtime);
  const requests: TranscriptContext[] = [];
  return {
    db,
    requests,
    reply: (...replies: Parameters<typeof faux.setResponses>[0]) =>
      faux.setResponses(
        replies.map((reply) => (context, ...rest) => {
          requests.push(context);
          return typeof reply === "function" ? reply(context, ...rest) : reply;
        }),
      ),
    ask: (signal = new AbortController().signal, model: ReturnType<typeof faux.getModel> | undefined = faux.getModel()) =>
      createIntentClassifier(db, () => ({ model, modelRegistry }))({ text: "看看目标", manager: true, actions, signal }),
    calls: () => db.prepare("SELECT role,ref,tools,state FROM model_calls ORDER BY id").all().map((row) => ({ ...row })),
  };
}

test("用主模型问一次，不带工具和历史，并记一笔调用", async (t) => {
  const c = await fixture(t);
  c.reply(fauxAssistantMessage('{"kind":"action","actionId":"core.goal","args":"","confidence":0.93}'));
  assert.deepEqual(await c.ask(), { kind: "action", actionId: "core.goal", args: "", confidence: 0.93 });
  assert.equal(c.requests.length, 1);
  assert.equal(c.requests[0].messages.filter((m) => m.role === "user").length, 1);
  assert.match(JSON.stringify(c.requests[0]), /core\.goal.*用户输入：看看目标/s);
  assert.doesNotMatch(JSON.stringify(c.requests[0]), /"tools":\[\{/);
  assert.deepEqual(c.calls(), [{ role: "classifier", ref: "telegram", tools: "", state: "已返回" }]);
  // 主会话最近一次的提示词不能被这次调用盖掉。
  assert.deepEqual(c.db.prepare("SELECT agent_key FROM last_prompts").all().map((r) => r.agent_key), ["classifier"]);
});

test("模型报错、答非所问、回答被截断或没有模型时，都当作聊天", async (t) => {
  const c = await fixture(t);
  c.reply(
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "额度不足" }),
    fauxAssistantMessage("我觉得你想看目标"),
    fauxAssistantMessage('{"kind":"action","actionId":"core.goal","confidence":0.9}', { stopReason: "length" }),
  );
  for (let i = 0; i < 3; i++) assert.deepEqual(await c.ask(), chat);
  assert.deepEqual(c.calls().map((row) => row.state), ["失败", "已返回", "失败"]);
  assert.deepEqual(
    await createIntentClassifier(c.db, () => ({ model: undefined, modelRegistry: undefined! }))({
      text: "你好", manager: true, actions, signal: new AbortController().signal,
    }),
    chat,
  );
});

test("到时间就停下当作聊天，模型不理会取消也一样", async (t) => {
  const c = await fixture(t);
  c.reply(() => new Promise<never>(() => {}));
  const started = Date.now();
  assert.deepEqual(await c.ask(AbortSignal.timeout(30)), chat);
  assert.ok(Date.now() - started < 2000);
  assert.deepEqual(c.calls().map((row) => row.state), ["已中止"]);
});

test("数据库记不上调用时，也当作聊天", async (t) => {
  const c = await fixture(t);
  c.db.exec("DROP TABLE model_calls");
  assert.deepEqual(await c.ask(), chat);
});

test("从真实入口启动后，手机上的一句话由主模型判断：执行、请求确认或转为聊天", async (t) => {
  const c = workspace(t, {
    AOA_WORDS: "off",
    AOA_TELEGRAM: "on",
    AOA_TELEGRAM_CHAT: "on",
    TELEGRAM_BOT_TOKEN: "123:stub",
    AOA_CHANNELS: "channels.json",
  });
  writeFileSync("channels.json", JSON.stringify({ telegram: { chatIds: ["7"], notify: true } }));
  const h = await c.boot();
  const answers: Record<string, string> = {
    帮我瞧瞧立过的那些长远打算: '{"kind":"action","actionId":"core.goal","args":"","confidence":0.95}',
    也许想看看长远打算: '{"kind":"action","actionId":"core.goal","args":"","confidence":0.7}',
    好像提过长远打算: '{"kind":"action","actionId":"core.goal","args":"","confidence":0.3}',
  };
  c.classify.reply = (prompt) => answers[prompt.split("用户输入：")[1]];
  const [read, confirm, chat] = Object.keys(answers);
  c.telegram(1, read);
  await c.until(() => assert.match(c.sent.join("\n"), /目标/));
  c.telegram(2, confirm);
  await c.until(() => assert.match(c.sent.at(-1)!, /请确认执行/));
  assert.equal(c.requests.length, 0);
  c.replies.push("我们聊聊这个");
  c.telegram(3, chat);
  await c.until(() => assert.equal(c.sent.at(-1), "我们聊聊这个"));
  assert.equal(c.count("model_calls WHERE role='classifier' AND state='已返回'"), 3);
  assert.match(await h.command("agent", "log classifier"), /已返回/);
  assert.match(await h.command("agent", "classifier last"), /意图路由器/);
    // 最近一次的提示词含聊天原文，手机上不给看。
  c.telegram(4, "/agent classifier");
  await c.until(() => assert.match(c.sent.at(-1)!, /本机/));
  assert.doesNotMatch(c.sent.at(-1)!, /意图路由器|长远打算/);
  // 一口气说的几句，合成一次回答。
  const runs = c.requests.length;
  c.replies.push("一起回答");
  for (const [i, text] of ["第一句闲话", "第二句闲话", "第三句闲话"].entries()) c.telegram(5 + i, text);
  await c.until(() => assert.equal(c.sent.at(-1), "一起回答"));
  assert.equal(c.requests.length, runs + 1);
  await h.close();
});
