import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentTools,
  InMemoryCredentialStore,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { defineTool, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { openWordsDb as openDb } from "../apps/words/database/words-db.ts";

import { callHistory, startCall } from "../runtime/calls.ts";
import { createPiRuntime } from "../runtime/sessions/pi-runtime.ts";
import type { FileRef, Run } from "../runtime/sessions/types.ts";

async function fixture(
  t: TestContext,
  opts: { now?: () => number; contextWindow?: number; maxTokens?: number } = {},
) {
  const cwd = mkdtempSync(join(tmpdir(), "session-pi-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const root = join(cwd, "sessions");
  writeFileSync(join(cwd, "AGENTS.md"), "private-project-context");
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
  });
  const faux = fauxProvider({
    tokenSize: { min: 1, max: 1 },
    ...(opts.contextWindow
      ? {
          models: [
            {
              id: "faux-1",
              name: "Faux Model",
              contextWindow: opts.contextWindow,
              maxTokens: opts.maxTokens ?? 16384,
            },
          ],
        }
      : {}),
  });
  modelRuntime.registerNativeProvider(faux.provider);
  const files = new Map<number, FileRef>();
  const tasks: string[] = [];
  const db = openDb(":memory:");
  t.after(() => db.close());
  const runtime = createPiRuntime({
    now: opts.now,
    onRequest: ({ sessionId }, ids, request) =>
      startCall(
        db,
        { role: "main", reference: "main", context: `会话 ${sessionId} · ${ids.join(",")}` },
        request,
      ),
    cwd,
    modelRuntime,
    configure: ({ sessionId, eventId }) => ({
      systemPrompt: "student-" + eventId,
      model: faux.getModel(),
      thinkingLevel: "off",
      tools: [
        defineTool({
          name: "enqueue_task",
          label: "任务",
          description: "提交",
          parameters: Type.Object({ request: Type.String() }),
          async execute(id, args) {
            tasks.push([sessionId, eventId, id, args.request].join("/"));
            return { content: [{ type: "text", text: "task-accepted" }], details: {} };
          },
        }),
      ],
    }),
  });
  function run(sessionId: number, eventId: number, text: string, extra: Partial<Run> = {}) {
    return runtime.run({
      sessionId,
      eventId,
      runId: "run-" + eventId,
      root,
      file: files.get(sessionId),
      text,
      context: [],
      signal: new AbortController().signal,
      delta() {},
      reserve(file) {
        assert.equal(existsSync(join(root, file.relativePath)), false);
        files.set(sessionId, file);
      },
      ...extra,
    });
  }
  return { cwd, root, files, tasks, faux, run, runtime, db };
}

test("Pi SDK 实际请求按会话隔离，工具继承输入，压缩后按原始条目去重", async (t) => {
  const { root, files, tasks, faux, run, runtime, db } = await fixture(t);
  const requests: TranscriptContext[] = [];
  faux.setResponses(
    [
      fauxAssistantMessage(fauxToolCall("enqueue_task", { request: "quiz" }, { id: "call-1" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("A1-reply"),
      fauxAssistantMessage("B1-reply"),
      fauxAssistantMessage("A2-reply"),
      fauxAssistantMessage("A3-reply"),
    ].map((response) => (request) => {
      requests.push(request);
      return response;
    }),
  );
  const context = [{ eventId: 1, text: "A-only" }];
  let streamed = "";
  const first = await run(1, 2, "A1", {
    context,
    delta: (chunk) => {
      streamed += chunk;
    },
  });
  assert.equal(streamed, "A1-reply");
  assert.equal(first.text, streamed);
  assert.deepEqual(tasks, ["1/2/call-1/quiz"]);
  await run(2, 3, "B1");
  await run(1, 4, "A2", { context });
  const file = files.get(1)!;
  SessionManager.open(join(root, file.relativePath), root).appendCompaction("A-summary", null, 1024);
  await run(1, 5, "A3", { context });
  assert.equal(requests.length, 5);
  const audit = callHistory(db, "main");
  assert.match(audit, /会话 1 · 1.*enqueue_task 成功/s);
  assert.doesNotMatch(audit, /A-only|A1-reply|B1/);
  for (const { messages } of requests) {
    assert.doesNotMatch(JSON.stringify(messages), /private-project-context/);
    assert.deepEqual(
      getCurrentTools(messages.filter((m) => m.role === "system")).map((tool) => tool.name),
      ["enqueue_task"],
    );
  }
  assert.match(JSON.stringify(requests[1]), /task-accepted/);
  assert.doesNotMatch(JSON.stringify(requests[2]), /A-only|A1|task-accepted/);
  assert.doesNotMatch(JSON.stringify(requests[3]), /B1/);
  assert.match(JSON.stringify(requests[3]), /A1-reply/);
  assert.match(JSON.stringify(requests[3]), /student-4/);
  assert.equal(JSON.stringify(requests[3]).match(/A-only/g)?.length, 1);
  assert.match(JSON.stringify(requests[4]), /A-summary/);
  assert.doesNotMatch(JSON.stringify(requests[4]), /A-only/);
  const history = runtime.inspect(root, file)!;
  assert.deepEqual(history.applied, [1]);
  assert.deepEqual(
    history.completed.map((x) => x.eventId),
    [2, 4, 5],
  );
  assert.equal(history.completed[0].entryId, first.entryId);
  assert.deepEqual(
    history.preview.map((x) => x.text),
    ["A-only", "A1", "A1-reply", "A2", "A2-reply", "A3", "A3-reply"],
  );
});

test("Pi SDK 取消和模型错误均不写完成标记，后续会话能继续", async (t) => {
  const { root, files, faux, run, runtime } = await fixture(t);
  const controller = new AbortController();
  faux.setResponses([
    fauxAssistantMessage("long reply"),
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid prompt" }),
    fauxAssistantMessage("next"),
  ]);
  await assert.rejects(
    run(1, 1, "cancel", {
      signal: controller.signal,
      delta: () => controller.abort(),
    }),
    { name: "AbortError" },
  );
  await assert.rejects(run(1, 2, "fail"), /invalid prompt/);
  assert.deepEqual(runtime.inspect(root, files.get(1)!)?.completed, []);
  assert.equal((await run(1, 3, "resume")).text, "next");
});

test("Pi SDK 拒绝路径逃逸、文件替换和截断历史，预留阶段不创建空文件", async (t) => {
  const { root, cwd, files, faux, run, runtime } = await fixture(t);
  const missing = { relativePath: "pending.jsonl", piId: "abc" };
  assert.equal(runtime.inspect(root, missing), undefined);
  assert.throws(() => runtime.inspect(root, { ...missing, relativePath: "../AGENTS.md" }));
  symlinkSync(join(cwd, "AGENTS.md"), join(root, missing.relativePath));
  assert.throws(() => runtime.inspect(root, missing), /链接/);
  faux.setResponses([fauxAssistantMessage("ok")]);
  await run(1, 1, "test");
  const file = files.get(1)!;
  assert.throws(() => runtime.inspect(root, { ...file, piId: "wrong-id" }), /文件头/);
  await assert.rejects(run(2, 4, "wrong session", { file }), /不属于当前会话/);
  const path = join(root, file.relativePath);
  const raw = readFileSync(path, "utf8");
  writeFileSync(path, raw.replace(JSON.stringify(cwd), '"wrong-cwd"'));
  await assert.rejects(run(1, 2, "next"), /文件头/);
  writeFileSync(path, raw.slice(0, -5));
  await assert.rejects(run(1, 3, "next"), /不完整/);
  assert.equal(faux.state.callCount, 1);
});

test("已派单后模型报错则暂停，不把工具结果当成成功回复", async (t) => {
  const { root, files, tasks, faux, run, runtime } = await fixture(t);
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("enqueue_task", { request: "study" }, { id: "call-2" }), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid request" }),
  ]);
  await assert.rejects(run(7, 10, "study"), { name: "InterruptedError" });
  assert.deepEqual(tasks, ["7/10/call-2/study"]);
  assert.deepEqual(runtime.inspect(root, files.get(7)!)?.completed, []);
});

test("写完成标记前中断，预览保留实际回复，已写的上下文不重复注入", async (t) => {
  const { root, files, faux, run, runtime } = await fixture(t);
  const original = SessionManager.prototype.appendCustomEntry;
  const failure = t.mock.method(
    SessionManager.prototype,
    "appendCustomEntry",
    function (this: SessionManager, type: string, data: unknown) {
      if (type === "sm_complete") throw new Error("disk full");
      return original.call(this, type, data);
    },
  );
  const context = [{ eventId: 3, text: "prior-context" }];
  faux.setResponses([fauxAssistantMessage("complete text"), fauxAssistantMessage("next")]);
  await assert.rejects(run(4, 5, "first", { context }), { name: "InterruptedError" });
  failure.mock.restore();
  const file = files.get(4)!;
  const history = runtime.inspect(root, file)!;
  assert.deepEqual(history.completed, []);
  assert.equal(history.preview.at(-1)?.text, "complete text");
  await run(4, 6, "continue", { context });
  assert.deepEqual(runtime.inspect(root, file)?.applied, [3]);
});

test("Pi SDK 单条非用户事件带来源标记，多条批次编号拼接，单条用户/远程保持原文", async (t) => {
  const { faux, run } = await fixture(t);
  const userTexts: string[] = [];
  faux.setResponses(
    ["r1", "r2", "r3", "r4"].map((reply) => (req: TranscriptContext) => {
      const last = req.messages.findLast((m) => m.role === "user");
      userTexts.push(last && typeof last.content === "string" ? last.content : JSON.stringify(last?.content));
      return fauxAssistantMessage(reply);
    }),
  );
  await run(1, 1, "你好", { messages: [{ eventId: 1, text: "你好", source: "user" }] });
  await run(1, 2, "远程消息", { messages: [{ eventId: 2, text: "远程消息", source: "remote" }] });
  await run(1, 3, "任务已完成", { messages: [{ eventId: 3, text: "任务已完成", source: "job" }] });
  await run(1, 4, "第一条\n第二条", {
    eventIds: [4, 5],
    messages: [
      { eventId: 4, text: "第一条", source: "user" },
      { eventId: 5, text: "第二条", source: "timer" },
    ],
  });
  assert.match(userTexts[0], /你好/);
  assert.doesNotMatch(userTexts[0], /来源/);
  assert.match(userTexts[1], /远程消息/);
  assert.doesNotMatch(userTexts[1], /来源/);
  assert.match(userTexts[2], /\[来源: job\]\\n任务已完成/);
  assert.match(userTexts[3], /1\. 第一条\\n2\. \[timer\] 第二条/);
});

test("Pi SDK 当前时间行只加在用户输入前且每批一次，跨午夜正确，preview 隐藏且不影响旧会话", async (t) => {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const weekdays = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];
  const t1 = new Date(2026, 11, 23, 23, 59, 30);
  const t2 = new Date(2026, 11, 24, 0, 1, 5);
  let current = t1.getTime();
  const { root, files, faux, run, runtime } = await fixture(t, { now: () => current });
  const captured: { user: string; system: string }[] = [];
  faux.setResponses(
    ["r1", "r2"].map((reply) => (req: TranscriptContext) => {
      const last = req.messages.findLast((m) => m.role === "user");
      const user =
        last && typeof last.content === "string" ? last.content : JSON.stringify(last?.content);
      const system = JSON.stringify(req.messages.filter((m) => m.role === "system"));
      captured.push({ user, system });
      return fauxAssistantMessage(reply);
    }),
  );
  await run(1, 1, "第一条\n第二条", {
    eventIds: [1, 2],
    messages: [
      { eventId: 1, text: "第一条", source: "user" },
      { eventId: 2, text: "第二条", source: "remote" },
    ],
  });
  current = t2.getTime();
  await run(1, 3, "跨天问题");

  assert.equal(captured.length, 2);
  const expected1 = `[现在 2026-12-23 ${weekdays[t1.getDay()]} 23:59 ${tz}]`;
  const expected2 = `[现在 2026-12-24 ${weekdays[t2.getDay()]} 00:01 ${tz}]`;
  assert.ok(captured[0].user.includes(expected1), `expected ${expected1} in ${captured[0].user}`);
  assert.equal(captured[0].user.split("[现在 ").length - 1, 1);
  assert.ok(captured[1].user.includes(expected2), `expected ${expected2} in ${captured[1].user}`);
  assert.equal(captured[0].system.includes("[现在 "), false);
  assert.equal(captured[1].system.includes("[现在 "), false);

  const file = files.get(1)!;
  const sm = SessionManager.open(join(root, file.relativePath), root);
  sm.appendCustomEntry("sm_start", { sessionId: 1, eventId: 4, runId: "old-run" });
  sm.appendMessage({ role: "user", content: "旧会话消息", timestamp: 0 });
  const history = runtime.inspect(root, file)!;
  const userPreviews = history.preview.filter((p) => p.role === "user").map((p) => p.text);
  assert.deepEqual(userPreviews, ["1. 第一条\n2. 第二条", "跨天问题", "旧会话消息"]);
  assert.ok(userPreviews.every((p) => !p.includes("[现在 ")));
});

test("Pi SDK 上下文接近上限触发自动压缩后可继续回答，旧回复可读，重开可继续对话", async (t) => {
  // 默认 SettingsManager: reserveTokens=16384, keepRecentTokens=20000
  // contextWindow=47000 时阈值 = 30616；3 轮各 45000 字符 (~11250 token) 共 ~35000 token 触发 threshold 自动压缩
  const { root, files, faux, run, runtime } = await fixture(t, { contextWindow: 47000 });
  const r1 = "a".repeat(45000);
  const r2 = "b".repeat(45000);
  const r3 = "c".repeat(45000);
  faux.setResponses(
    Array.from({ length: 12 }, () => (req: TranscriptContext) => {
      const sys = JSON.stringify(req.messages.findLast((m) => m.role === "system"));
      if (sys.includes("student-1")) return fauxAssistantMessage(r1);
      if (sys.includes("student-2")) return fauxAssistantMessage(r2);
      if (sys.includes("student-3")) return fauxAssistantMessage(r3);
      if (sys.includes("student-4")) return fauxAssistantMessage("压缩后答复");
      if (sys.includes("student-5")) return fauxAssistantMessage("重开后答复");
      return fauxAssistantMessage("## Summary\n已保留前序对话要点。");
    }),
  );

  assert.equal((await run(1, 1, "第一问")).text, r1);
  assert.equal((await run(1, 2, "第二问")).text, r2);
  assert.equal((await run(1, 3, "第三问")).text, r3);

  const file = files.get(1)!;
  const compactions = SessionManager.open(join(root, file.relativePath), root)
    .getEntries()
    .filter((e) => e.type === "compaction");
  assert.ok(compactions.length >= 1, "expected automatic threshold compaction entry");

  assert.equal((await run(1, 4, "第四问")).text, "压缩后答复");

  const history = runtime.inspect(root, file)!;
  assert.deepEqual(
    history.completed.map((c) => c.eventId),
    [1, 2, 3, 4],
  );
  assert.equal(history.completed[0].text, r1);
  assert.equal(history.completed[3].text, "压缩后答复");
  assert.ok(history.preview.some((p) => p.role === "assistant" && p.text === r1));

  // 模拟重启后用同一个会话文件继续对话
  assert.equal((await run(1, 5, "重启后继续")).text, "重开后答复");
  assert.equal(runtime.inspect(root, file)!.completed.length, 5);
});

test("Pi SDK 模型报上下文超长时自动压缩并重试，旧回复可读，重开可继续对话", async (t) => {
  // 默认 contextWindow=128000, keepRecentTokens=20000；先累积 >20000 token 历史，再模拟溢出错误
  const { root, files, faux, run, runtime } = await fixture(t);
  const r1 = "a".repeat(45000);
  const r2 = "b".repeat(45000);
  faux.setResponses([
    fauxAssistantMessage(r1),
    fauxAssistantMessage(r2),
    // 第三轮模型先报 context overflow 错误，触发 Pi 自动压缩 + 重试
    fauxAssistantMessage("", {
      stopReason: "error",
      errorMessage: "prompt is too long: 210000 tokens > 200000 maximum",
    }),
    // 压缩摘要响应
    fauxAssistantMessage("## Summary\n保留前两轮问答。"),
    // 重试后的成功回复
    fauxAssistantMessage("溢出压缩重试后回答"),
    // 重启后继续对话
    fauxAssistantMessage("重开后继续回答"),
  ]);

  assert.equal((await run(2, 1, "问题一")).text, r1);
  assert.equal((await run(2, 2, "问题二")).text, r2);

  const third = await run(2, 3, "问题三");
  assert.equal(third.text, "溢出压缩重试后回答");

  const file = files.get(2)!;
  const compactions = SessionManager.open(join(root, file.relativePath), root)
    .getEntries()
    .filter((e) => e.type === "compaction");
  assert.ok(compactions.length >= 1, "expected automatic overflow compaction entry");

  const history = runtime.inspect(root, file)!;
  assert.deepEqual(
    history.completed.map((c) => c.eventId),
    [1, 2, 3],
  );
  assert.equal(history.completed[0].text, r1);
  assert.equal(history.completed[2].text, "溢出压缩重试后回答");
  assert.ok(history.preview.some((p) => p.role === "assistant" && p.text === r1));

  assert.equal((await run(2, 4, "重启后再问")).text, "重开后继续回答");
  assert.equal(runtime.inspect(root, file)!.completed.length, 4);
});

test("S1: history() 从 JSONL 条目识别工具调用（toolCall / toolResult），无工具调用的 runId 不在 toolUsedRuns 中", async (t) => {
  const { root, files, faux, run, runtime } = await fixture(t);
  faux.setResponses([
    fauxAssistantMessage("纯文字回答"),
    fauxAssistantMessage(fauxToolCall("enqueue_task", { request: "read" }, { id: "call-s1" }), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("工具完成后的回答"),
  ]);
  await run(1, 1, "不调工具");
  await run(1, 2, "调工具");
  const file = files.get(1)!;
  const h = runtime.inspect(root, file)!;
  assert.deepEqual(h.toolUsedRuns, ["run-2"]);
  assert.equal(h.toolUsedRuns?.includes("run-1"), false);
  // 模拟工具发起但未返回 result 的中断场景（只有 assistant toolCall）
  const sm = SessionManager.open(join(root, file.relativePath), root);
  sm.appendCustomEntry("sm_start", { sessionId: 1, eventId: 3, runId: "run-3" });
  sm.appendMessage(
    fauxAssistantMessage(fauxToolCall("enqueue_task", { request: "mid" }, { id: "call-mid" }), {
      stopReason: "toolUse",
    }),
  );
  const h2 = runtime.inspect(root, file)!;
  assert.ok(h2.toolUsedRuns?.includes("run-2"));
  assert.ok(h2.toolUsedRuns?.includes("run-3"));
  assert.equal(h2.toolUsedRuns?.includes("run-1"), false);
});

test("T1: stoppedNotice 只加在发给模型的 userText（不进 systemPrompt），且 preview() 隐藏时间行和停止提示行", async (t) => {
  const { root, files, faux, run, runtime } = await fixture(t);
  const captured: { user: string; system: string }[] = [];
  faux.setResponses(
    ["r1", "r2"].map((reply) => (req: TranscriptContext) => {
      const last = req.messages.findLast((m) => m.role === "user");
      const user =
        last && typeof last.content === "string" ? last.content : JSON.stringify(last?.content);
      const system = JSON.stringify(req.messages.findLast((m) => m.role === "system"));
      captured.push({ user, system });
      return fauxAssistantMessage(reply);
    }),
  );
  await run(1, 1, "你好", { stoppedNotice: true });
  await run(1, 2, "继续");

  assert.match(captured[0].user, /上一条请求已被用户停止/);
  assert.match(captured[0].user, /继续/);
  assert.doesNotMatch(captured[0].system, /上一条请求已被用户停止/);
  assert.doesNotMatch(captured[1].user, /上一条请求已被用户停止/);

  const history = runtime.inspect(root, files.get(1)!)!;
  const userPreviews = history.preview.filter((p) => p.role === "user").map((p) => p.text);
  assert.deepEqual(userPreviews, ["你好", "继续"]);
  assert.ok(userPreviews.every((p) => !p.includes("上一条请求已被用户停止") && !p.includes("[现在 ")));
});
