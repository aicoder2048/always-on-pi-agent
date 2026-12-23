import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  fauxAssistantMessage,
  getCurrentTools,
  getCurrentSystemPrompt,
  fauxProvider,
  fauxToolCall,
  InMemoryCredentialStore,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { ModelRuntime, type ExtensionContext, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { agentCard } from "../core/agent.ts";
import { configureIdentity } from "../core/config.ts";
import { installGoals } from "../core/goals.ts";
import { installWordsGoals } from "../apps/words/database/words-goals.ts";
import { openWordsDb as openDb } from "../apps/words/database/words-db.ts";
import type { WebAction } from "../channels/web/app.ts";
import { enqueue } from "../runtime/db.ts";
import { decide, mail } from "../apps/words/database/access.ts";
import { reviews } from "../apps/words/database/memory.ts";
import type { LiveApp } from "../runtime/app-api.ts";
import { openWordsSession } from "./words-session.ts";

function disableWords(t: TestContext) {
  const previous = process.env.AOA_WORDS;
  process.env.AOA_WORDS = "off";
  t.after(() => {
    if (previous === undefined) delete process.env.AOA_WORDS;
    else process.env.AOA_WORDS = previous;
  });
}

type SessionHost = Awaited<ReturnType<typeof openWordsSession>>;
let requests = 0;
const sheet = (host: SessionHost) => host.web!.snapshot().quiz?.sheet;
/** 从网页入口操作当前练习，题单版本取自最新快照。 */
function act(host: SessionHost, action: string, args: WebAction["args"] = {}) {
  const quiz = host.web!.snapshot().quiz;
  return host.web!.act({
    action,
    objectId: String(quiz?.id ?? "book"),
    requestId: `test-${++requests}`,
    args: { revision: quiz?.revision ?? 0, ...args },
  });
}

async function classroom(t: TestContext, others: LiveApp[] = []) {
  const cwd = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "aoa-host-"));
  mkdirSync(join(dir, "context/apps/words"), {recursive:true});
  for(const part of ["core/prompts","apps/words/prompts"]) cpSync(part,join(dir,part),{recursive:true});
  process.chdir(dir);
  writeFileSync("context/apps/words/words.txt", "apple: 苹果\nwalk: 步行");
  let host: SessionHost;
  const db = openDb();
  installGoals(db, "test");
  installWordsGoals(db);
  t.after(async () => {
    await host?.close();
    db.close();
    process.chdir(cwd);
    rmSync(dir, { recursive: true });
  });
  const schema = () =>
    db
      .prepare(
        "SELECT sql FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sm_%' AND name NOT LIKE 'coach_%' AND name NOT IN ('sqlite_sequence', 'agent_memory', 'morning_check', 'morning_runs') ORDER BY name",
      )
      .all();
  const original = schema();
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
  });
  const faux = fauxProvider({ tokenSize: { min: 1, max: 1 } });
  modelRuntime.registerNativeProvider(faux.provider);
  const display: string[] = [];
  const notifications: string[] = [];
  const widgets: string[] = [];
  const onWidget = { render(_text: string) {} };
  const requests: TranscriptContext[] = [];
  const busy = { typing: false, failRender: false };
  const options: Parameters<typeof openWordsSession>[0] = {
    db,
    unit: "day",
    modelRuntime,
    ctx: {
      model: faux.getModel(),
      ui: {
        notify(message: string) {
          notifications.push(message);
        },
        setWidget(_: string, lines?: string[]) {
          widgets.push(lines?.join("") ?? "");
          onWidget.render(widgets.at(-1)!);
        },
      },
    } as ExtensionContext,
    pi: { getThinkingLevel: () => "off" } as ExtensionAPI,
    others,
    show(item) {
      if (busy.failRender) throw new Error("render failed");
      display.push(JSON.stringify(item));
    },
    paint() {},
    busy: () => busy.typing,
    // 同一次工具调用派两遍，应当只进一次 Inbox。
    wrap: (app) => ({
      ...app,
      tools: (attempt) =>
        app.tools!(attempt).map((tool) => ({
          ...tool,
          async execute(...args) {
            const result = await tool.execute(...args);
            await tool.execute(...args);
            return result;
          },
        })),
    }),
  };
  async function restart() {
    await host?.close();
    host = await openWordsSession(options);
    host.start();
    assert.deepEqual(schema(), original);
    return host;
  }
  function responses(...replies: ReturnType<typeof fauxAssistantMessage>[]) {
    faux.setResponses(
      replies.map((reply) => (ctx) => {
        requests.push(ctx);
        return reply;
      }),
    );
  }
  function finish(id: number, kind: Parameters<typeof mail>[2], body: string) {
    db.prepare("UPDATE inbox SET status='done' WHERE id=?").run(id);
    mail(db, id, kind, body);
  }
  async function idle() {
    for (let limit = 0; limit < 500 && host.activity().busy; limit++) await delay(10);
    assert.equal(host.activity().busy, false, display.join("\n"));
  }
  return {
    db,
    busy,
    display,
    widgets,
    onWidget,
    notifications,
    responses,
    requests,
    finish,
    idle,
    restart,
    host: await restart(),
  };
}

test("练习跨会话恢复原题和词表，交卷去重，追问包含原题、答案和批改", async (t) => {
  const c = await classroom(t);
  const { db, finish, display } = c;
  let host = c.host;
  host.thread("new 故事");
  db.exec(
    "CREATE TRIGGER fail BEFORE INSERT ON coach_dispatches BEGIN SELECT RAISE(ABORT, 'test rollback'); END",
  );
  assert.throws(() => act(host, "start"), /test rollback/);
  assert.equal(db.prepare("SELECT count(*) n FROM inbox").get()?.n, 0);
  assert.match(host.status(), /1 · 故事/);
  db.exec("DROP TRIGGER fail");
  act(host, "start");
  assert.match(host.status(), /1 · 故事/);
  const quiz = "1 | 翻译 | 苹果 | a\n2 | 翻译 | 步行 | w";
  finish(1, "quiz", quiz);
  host.openNext();
  assert.match(display.at(-1)!, /\/aoa:words open/);
  act(host, "answer", { answer: "apple" });
  assert.equal(host.activity().answering, true);
  assert.match(String(host.web!.act({ action: "start", objectId: "book", requestId: "again", args: {} })), /会话 2/);
  await host.close();
  writeFileSync("context/apps/words/words.txt", "run: 跑步");
  host = await c.restart();
  assert.equal(sheet(host)?.index, 1);
  act(host, "back");
  assert.equal(sheet(host)?.index, 0);
  assert.deepEqual(sheet(host)?.answers, ["apple"]);
  act(host, "answer", { answer: "apple" });
  act(host, "skip");
  assert.throws(() => act(host, "answer", { answer: "不可重复提交" }), /题单已更新/);
  const grades = db.prepare("SELECT payload FROM inbox WHERE kind='grade'").all();
  assert.equal(grades.length, 1);
  const grade = JSON.parse(String(grades[0].payload));
  assert.equal(grade.quiz, quiz);
  assert.equal(grade.words[1].word, "walk");
  assert.match(grade.answer, /1. apple\n2. （跳过）/);
  finish(2, "feedback", "第二题忘记答");
  host.deliver();
  assert.equal(host.activity().answering, false);
  assert.match(JSON.stringify(host.outbox()), /会话 2/);
  host.openNext(2);
  host.thread("open 2");
  c.responses(fauxAssistantMessage("解释"));
  host.input("为什么？");
  await c.idle();
  assert.equal(c.requests.length, 1);
  const request = JSON.stringify(c.requests[0]);
  assert.match(request, /翻译.*apple.*跳过.*第二题忘记答/);
  assert.equal(request.match(/第二题忘记答/g)?.length, 1);
});

test("派单后切换会话，在别处审批不会串话，同一工具调用只进一次 Inbox", async (t) => {
  const c = await classroom(t);
  const { host, db, busy, requests, display, widgets } = c;
  host.thread("new A");
  c.responses(
    fauxAssistantMessage(fauxToolCall("enqueue_task", { request: "删除单词" }, { id: "delete" }), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("已收到A请求"),
    fauxAssistantMessage("回复B"),
    fauxAssistantMessage("回复A"),
  );
  host.input("删除单词");
  host.thread("new B");
  host.input("讲故事");
  await c.idle();
  assert.equal(db.prepare("SELECT count(*) n FROM inbox").get()?.n, 1);
  assert.doesNotMatch(JSON.stringify(requests[2]), /删除单词/);
  assert.doesNotMatch(display.join("") + widgets.join(""), /已收到A请求/);
  const action = { tool: "delete_word", input: { word: "apple" } };
  db.prepare("UPDATE inbox SET status='waiting', pending_action=? WHERE id=1").run(JSON.stringify(action));
  mail(db, 1, "approval", "需要授权");
  host.openNext(1);
  assert.match(host.status(), /2 · B/);
  decide(db, 1, true);
  assert.throws(() => decide(db, 1, true));
  assert.deepEqual(JSON.parse(String(db.prepare("SELECT grants FROM inbox").get()!.grants)), [action]);
  busy.typing = true;
  c.finish(1, "info", "删除完成");
  host.deliver();
  busy.typing = false;
  host.deliver();
  assert.doesNotMatch(display.join(""), /删除完成/);
  assert.match(JSON.stringify(host.thread("")), /2 项未读/);
  host.thread("open 1");
  assert.match(display.join(""), /已收到A请求/);
  host.deliver();
  assert.match(display.at(-1)!, /删除完成/);
  host.input("确认？");
  await c.idle();
  assert.match(JSON.stringify(requests[3]), /删除完成/);
  assert.doesNotMatch(JSON.stringify(requests[3]), /讲故事/);
});

test("闲聊只接管一次输入，取消目标后仍可找回，重启时未落盘的正文只注入一次", async (t) => {
  const c = await classroom(t);
  let host = c.host;
  const chat = (body: string) =>
    c.finish(enqueue(c.db, "words", { kind: "smalltalk", source: "timer" }), "smalltalk", body);
  chat("第一张");
  host.deliver();
  assert.match(host.status(), /下一条回复给 1/);
  host.thread("new 原话题");
  c.busy.typing = true;
  chat("第二张");
  host.deliver();
  assert.match(host.status(), /2 · 原话题/);
  c.busy.typing = false;
  host.deliver();
  assert.match(host.status(), /下一条回复给 3.*thread 2/);
  chat("第三张");
  host.deliver();
  assert.match(host.status(), /下一条回复给 3/);
  assert.throws(() => host.thread("open 999"));
  assert.match(host.status(), /下一条回复给 3/);
  c.responses(fauxAssistantMessage("直接回复"), fauxAssistantMessage("继续"));
  host.input("好");
  await c.idle();
  assert.equal(host.status(), "3 · 闲聊");
  assert.match(JSON.stringify(c.requests[0]), /第二张/);
  assert.doesNotMatch(JSON.stringify(c.requests[0]), /第一张|第三张/);
  host.deliver();
  assert.match(host.status(), /下一条回复给 4/);
  host = await c.restart();
  assert.equal(host.status(), "3 · 闲聊");
  host.thread("open 4");
  host.input("好的");
  await c.idle();
  assert.equal(JSON.stringify(c.requests[1]).match(/第三张/g)?.length, 1);
});

test("派单后模型异常，重启保留任务，确认后才能继续且不能自动重派", async (t) => {
  const c = await classroom(t);
  c.responses(
    fauxAssistantMessage(fauxToolCall("enqueue_task", { request: "出题", quiz: true }, { id: "quiz" }), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "bad request" }),
    fauxAssistantMessage("当前进度"),
  );
  c.host.thread("new A");
  c.host.input("请出题");
  await c.idle();
  const host = await c.restart();
  assert.match(c.display.at(-1)!, /已创建任务 #1.*resolve 1/);
  host.thread("new B");
  assert.match(String(host.thread("resolve 1")), /先打开/);
  host.thread("open 1");
  host.thread("resolve 1");
  host.input("怎么样？");
  await c.idle();
  assert.equal(c.requests.length, 3);
  assert.equal(c.db.prepare("SELECT count(*) n FROM inbox").get()?.n, 1);
  c.finish(1, "quiz", "1 | 翻译 | 苹果 | a\n2 | 翻译 | 步行 | w");
  host.openNext();
  assert.equal(host.status(), "1 · A");
  assert.equal(host.activity().answering, true);
  act(host, "finish", { confirm: true });
  assert.equal(host.activity().answering, false);
});

test("定时练习交付才建会话，不抢焦点", async (t) => {
  const { host, db, restart, finish } = await classroom(t);
  host.thread("new 原话题");
  const job = enqueue(db, "words", { kind: "quiz", source: "timer", words: reviews(db) });
  assert.doesNotMatch(JSON.stringify(host.thread("")), /定时复习/);
  await host.close();
  const next = await restart();
  finish(job, "quiz", "整组作答");
  next.deliver();
  assert.equal(next.status(), "1 · 原话题");
  assert.match(JSON.stringify(next.thread("")), /定时复习/);
  next.openNext();
  assert.ok(sheet(next)?.whole);
  assert.equal(next.status(), "1 · 原话题");
});

test("单会话时期的旧库没有任何会话表，启动后接管未读回复和题单，题单可在网页作答", async (t) => {
  const { db, host, restart, finish, display } = await classroom(t);
  await host.close();
  db.exec("PRAGMA foreign_keys=OFF");
  const tables = db
    .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND (name LIKE 'sm\\_%' ESCAPE '\\' OR name LIKE 'coach\\_%' ESCAPE '\\')")
    .all();
  assert.ok(tables.length > 4);
  for (const { name } of tables) db.exec(`DROP TABLE ${name}`);
  db.exec("PRAGMA foreign_keys=ON");
  finish(enqueue(db, "words", { kind: "chat_task", request: "查进度" }), "info", "旧回复");
  finish(enqueue(db, "words", { kind: "quiz", words: reviews(db) }), "quiz", "1 | 翻译 | 苹果 | a\n2 | 翻译 | 步行 | w");
  const next = await restart();
  assert.equal(next.web!.snapshot().quiz, undefined);
  next.openNext(1);
  assert.match(display.at(-1)!, /旧回复/);
  next.openNext(2);
  assert.equal(sheet(next)?.index, 0);
  act(next, "answer", { answer: "apple" });
  act(next, "answer", { answer: "walk" });
  assert.equal(db.prepare("SELECT count(*) n FROM inbox WHERE kind='grade'").get()?.n, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM outbox WHERE status='unread'").get()?.n, 0);
});

test("前一会话的未读输出不会挡住当前会话，重画失败也不丢已投递的内容", async (t) => {
  const c = await classroom(t);
  for (const label of ["A", "B"])
    c.finish(enqueue(c.db, "words", { kind: "chat_task", request: label }), "info", label + "的结果");
  c.host.outbox();
  c.host.thread("open 2");
  c.host.deliver();
  assert.match(c.display.at(-1)!, /B的结果/);
  assert.doesNotMatch(c.display.join(""), /A的结果/);
  c.host.thread("open 1");
  c.busy.failRender = true;
  assert.throws(() => c.host.deliver(), /render failed/);
  c.busy.failRender = false;
  c.host.thread("open 1");
  assert.match(c.display.at(-1)!, /A的结果/);
  c.responses(fauxAssistantMessage("同意"));
  c.host.input("好的");
  await c.idle();
  assert.equal(JSON.stringify(c.requests[0]).match(/A的结果/g)?.length, 1);
  assert.doesNotMatch(JSON.stringify(c.requests[0]), /B的结果/);
});

test("闲聊暂停、有未读练习或排队任务，都不挡住教练回复，输入时先不弹出", async (t) => {
  const { db, host, busy, finish, display } = await classroom(t);
  db.exec("UPDATE timers SET paused=1 WHERE id='smalltalk'");
  finish(enqueue(db, "words", { kind: "chat_task", request: "查进度" }), "info", "你掌握了 3 个词");
  host.outbox();
  host.thread("open 1");
  finish(enqueue(db, "words", { kind: "quiz", words: reviews(db) }), "quiz", "整组作答");
  enqueue(db, "words", { kind: "chat_task", request: "还在排队" });
  busy.typing = true;
  host.deliver();
  assert.doesNotMatch(display.join(""), /掌握了 3 个词/);
  busy.typing = false;
  host.deliver();
  assert.match(display.at(-1)!, /掌握了 3 个词/);
});

test("流式回复第一段后切换，后续增量不显示在新会话，切回只重画", async (t) => {
  const c = await classroom(t);
  c.responses(fauxAssistantMessage("ABCD-private"), fauxAssistantMessage("B-answer"));
  c.host.thread("new A");
  c.onWidget.render = (text) => {
    if (!text.endsWith("ABCD")) return;
    c.host.thread("new B");
    c.host.input("B-question");
  };
  c.host.input("A-question");
  await c.idle();
  assert.equal(c.host.status(), "2 · B", JSON.stringify(c.widgets));
  assert.ok(c.widgets.some((s) => s.endsWith("ABCD")));
  assert.doesNotMatch(c.widgets.join("") + c.display.join(""), /ABCD-/);
  assert.doesNotMatch(JSON.stringify(c.requests[1]), /A-question|ABCD-private/);
  assert.match(c.display.at(-1)!, /B-answer/);
  c.host.thread("open 1");
  assert.match(c.display.at(-1)!, /ABCD-private/);
  await c.idle();
  assert.equal(c.requests.length, 2);
});

test("批改任务提交失败可在原题重试，退出后不自动弹出，批改完成可手动打开", async (t) => {
  const { db, host, finish, display } = await classroom(t);
  act(host, "start");
  host.thread("open 1");
  finish(1, "quiz", "整组作答");
  host.openNext();
  db.exec(
    "CREATE TRIGGER abort_grade BEFORE UPDATE OF grade_id ON coach_rounds BEGIN SELECT RAISE(ABORT,'grade rollback'); END",
  );
  assert.throws(() => act(host, "answer", { answer: "第一次" }), /grade rollback/);
  assert.equal(sheet(host)?.index, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM inbox").get()?.n, 1);
  db.exec("DROP TRIGGER abort_grade");
  act(host, "answer", { answer: "第二次" });
  act(host, "finish", { confirm: true });
  assert.equal(host.activity().answering, true);
  finish(2, "feedback", "评分完毕");
  host.deliver();
  assert.equal(host.activity().answering, false);
  assert.doesNotMatch(display.join(""), /评分完毕/);
  host.openNext();
  assert.match(display.at(-1)!, /评分完毕/);
});

test("在另一会话拒绝任务只留下原会话的回执", async (t) => {
  const c = await classroom(t);
  const { host, db } = c;
  const id = enqueue(db, "words", { kind: "chat_task", request: "删词" });
  const action = { tool: "delete_word", input: { word: "apple" } };
  db.prepare("UPDATE inbox SET status='waiting',pending_action=? WHERE id=?").run(JSON.stringify(action), id);
  mail(db, id, "approval", "删词请求");
  host.deliver();
  host.thread("new 故事");
  decide(db, id, false);
  assert.match(String(host.decided(id, false)), /已拒绝/);
  host.deliver();
  assert.match(host.status(), /2 · 故事/);
  assert.doesNotMatch(c.display.join(""), /没有执行/);
  assert.match(JSON.stringify(host.outbox()), /会话 1/);
  host.thread("open 1");
  host.deliver();
  assert.match(c.display.at(-1)!, /没有执行/);
  assert.throws(() => decide(db, id, true));
  c.responses(fauxAssistantMessage("没有"));
  host.input("执行了吗？");
  await c.idle();
  assert.equal(JSON.stringify(c.requests[0]).match(/没有执行/g)?.length, 1);
});

test("两个应用都停用时保留未交题单与审批，普通聊天不收作答案，重新启用 Words 回到原题", async (t) => {
  const previous = process.env.AOA_NEWS;
  process.env.AOA_NEWS = "off";
  t.after(() => {
    if (previous === undefined) delete process.env.AOA_NEWS;
    else process.env.AOA_NEWS = previous;
  });
  const c = await classroom(t);
  const { host, db, finish, display } = c;
  act(host, "start");
  host.thread("open 1");
  finish(1, "quiz", "1 | 翻译 | 苹果 | a\n2 | 翻译 | 步行 | w");
  host.openNext();
  act(host, "answer", { answer: "apple" });
  const pending = enqueue(db, "words", { kind: "chat_task", request: "删词" });
  db.prepare("UPDATE inbox SET status='waiting', pending_action='{}' WHERE id=?").run(pending);
  mail(db, pending, "approval", "等待批准");
  await host.close();
  const snapshot = () => ({
    rounds: db.prepare("SELECT * FROM coach_rounds").all(),
    jobs: db.prepare("SELECT * FROM inbox").all(),
    mail: db.prepare("SELECT * FROM outbox").all(),
  });
  const before = snapshot();
  rmSync("context/apps/words/words.txt");
  disableWords(t);
  const alone = await c.restart();
  assert.match(display.at(-1)!, /已停用 · 只读/);
  assert.match(JSON.stringify(alone.thread("")), /已停用 · 只读/);
  assert.equal(alone.activity().answering, false);
  assert.equal(alone.web, undefined);
  assert.match(String(alone.outbox()), /已停用/);
  c.responses(fauxAssistantMessage("蝴蝶是昆虫"));
  alone.input("蝴蝶是什么？");
  await c.idle();
  alone.deliver();
  assert.match(display.at(-1)!, /蝴蝶是昆虫/);
  const request = c.requests[0];
  assert.match(getCurrentSystemPrompt(request.messages), /没有可调用的工具/);
  assert.doesNotMatch(getCurrentSystemPrompt(request.messages), /words|news|单词/i);
  assert.doesNotMatch(JSON.stringify(request), /enqueue_task|豆芽|apple/);
  assert.equal(getCurrentTools(request.messages).length, 0);
  await alone.close();
  assert.deepEqual(snapshot(), before);
  process.env.AOA_WORDS = "on";
  writeFileSync("context/apps/words/words.txt", "apple: 苹果\nwalk: 步行");
  const back = await c.restart();
  assert.equal(sheet(back)?.index, 1);
  assert.deepEqual(sheet(back)?.answers, ["apple"]);
  act(back, "answer", { answer: "walk" });
  const grade = db.prepare("SELECT payload FROM inbox WHERE kind='grade'").get()!;
  assert.equal(JSON.parse(String(grade.payload)).quizId, 1);
});

test("主模型实际请求和查看器使用同一身份，修改关系和原则不改变工具", async (t) => {
  const c = await classroom(t);
  t.after(() => configureIdentity(undefined));
  c.responses(fauxAssistantMessage("收到"), fauxAssistantMessage("知道了"));
  c.host.thread("new 昆虫");
  const family = "爸爸是我的监护人。平时叫爸，也可以叫 Dad。先问清目标。";
  for (const [version, document] of [["v1", "先核对事实"], ["v2", family]]) {
    configureIdentity({ name: "小羽", version, agentId: "agent-42", document });
    const host = await c.restart();
    host.input("讲讲蝴蝶");
    await c.idle();
    const request = c.requests.at(-1)!;
    assert.match(JSON.stringify(request), /小羽.*agent-42/);
    assert.deepEqual(getCurrentTools(request.messages).map((tool) => tool.name), ["enqueue_task"]);
    const card = agentCard(c.db, host.model(), "main prompt", host.live);
    const prompt = getCurrentSystemPrompt(request.messages).split("\n<model>")[0];
    assert.deepEqual(card.rows.map((row) => row.text), prompt.split("\n").filter(Boolean));
  }
  assert.doesNotMatch(JSON.stringify(c.requests[0]), /先问清目标/);
  assert.ok(getCurrentSystemPrompt(c.requests[1].messages).includes(family));
  assert.doesNotMatch(getCurrentSystemPrompt(c.requests[1].messages), /先核对事实/);
  disableWords(t);
  const alone = await c.restart();
  c.responses(fauxAssistantMessage("Words 已停用"));
  alone.input("出一道题");
  await c.idle();
  assert.equal(getCurrentTools(c.requests[2].messages).length, 0);
  assert.ok(getCurrentSystemPrompt(c.requests[2].messages).includes(family));
  assert.doesNotMatch(getCurrentSystemPrompt(c.requests[2].messages), /enqueue_task|豆芽/);
});

test("会话按应用筛选未读，相同输出类型不能让其他应用的内容进入对话", async (t) => {
  const { db, host, finish, display } = await classroom(t);
  const id = enqueue(db, "words", { kind: "chat_task", request: "查词" });
  db.exec(`
    INSERT INTO inbox(app, kind, payload, status, created, updated) VALUES ('other','notice','{}','done',1,1);
    INSERT INTO outbox(app, job_id, kind, body, status, created)
      VALUES ('other', last_insert_rowid(), 'info', '另一应用的输出', 'unread', 1)
  `);
  finish(id, "info", "查词结果");
  assert.equal(host.openNext(1), undefined);
  host.openNext();
  assert.match(display.at(-1)!, /查词结果/);
  assert.equal(db.prepare("SELECT status FROM outbox WHERE app='other'").get()?.status, "unread");
});

test("缺席的应用独自升级数据格式，不阻塞主会话继续聊天", async (t) => {
  const c = await classroom(t);
  act(c.host, "start");
  c.finish(1, "quiz", "整组作答");
  c.host.openNext();
  await c.host.close();
  c.db.exec("UPDATE coach_rounds SET sheet='新版格式'");
  disableWords(t);
  const host = await c.restart();
  c.responses(fauxAssistantMessage("继续聊天"));
  host.input("聊聊蝴蝶");
  await c.idle();
  assert.match(c.display.at(-1)!, /继续聊天/);
  assert.equal(c.db.prepare("SELECT sheet FROM coach_rounds").get()?.sheet, "新版格式");
});

test("第三个应用使用 Outbox 时只能手动打开，不影响正在进行的练习", async (t) => {
  const { db, host, finish, display } = await classroom(t, [{ id: "notice", capabilities: ["mail"], channels: ["tui"] }]);
  act(host, "start");
  finish(1, "quiz", "1 | 翻译 | 苹果 | a\n2 | 翻译 | 步行 | w");
  host.openNext();
  act(host, "answer", { answer: "apple" });
  db.exec(`
    INSERT INTO inbox(app, kind, payload, status, created, updated) VALUES ('notice','notice','{}','done',1,1);
    INSERT INTO outbox(app, job_id, kind, body, status, created)
      VALUES ('notice', last_insert_rowid(), 'info', '另一应用的输出', 'unread', 1)
  `);
  host.deliver();
  assert.doesNotMatch(display.join(""), /另一应用的输出/);
  assert.match(JSON.stringify(host.outbox()), /notice/);
  host.openNext();
  assert.match(display.at(-1)!, /另一应用的输出/);
  assert.equal(db.prepare("SELECT status FROM outbox WHERE app='notice'").get()?.status, "read");
  assert.equal(sheet(host)?.index, 1);
  act(host, "answer", { answer: "walk" });
  assert.equal(db.prepare("SELECT count(*) n FROM inbox WHERE app='words' AND kind='grade'").get()?.n, 1);
});

test("停用应用只提示仍在作答的会话，已退出题单不能误报为可继续练习", async (t) => {
  const c = await classroom(t);
  act(c.host, "start");
  c.host.thread("open 1");
  c.finish(1, "quiz", "整组作答");
  c.host.openNext();
  act(c.host, "finish", { confirm: true });
  await c.host.close();
  disableWords(t);
  const host = await c.restart();
  assert.doesNotMatch(host.status(), /已停用 · 只读/);
  assert.doesNotMatch(JSON.stringify(host.thread("")), /已停用 · 只读/);
});

test("练习通过聊天派单，Outbox 不抢会话，重启后 TUI 输入仍用于聊天", async (t) => {
  const c = await classroom(t);
  let host = c.host;
  const { db, display, finish } = c;
  host.thread("new 聊天");
  c.responses(
    fauxAssistantMessage(fauxToolCall("enqueue_task", { request: "练习单词", quiz: true }, { id: "quiz" }), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("收到，准备出题"),
  );
  host.input("帮我练习单词");
  await c.idle();
  finish(1, "quiz", "1 | 翻译 | 苹果 | a\n2 | 翻译 | 步行 | w");
  host.deliver();
  assert.match(c.notifications.at(-1)!, /\/aoa:words open.*练习/);
  host.thread("new 故事");
  host.openNext();
  assert.equal(host.status(), "2 · 故事");
  assert.match(display.at(-1)!, /\/aoa:words open.*练习/);
  assert.equal(host.web?.snapshot().quiz?.id, 1);
  host.thread("open 1");
  assert.match(JSON.stringify(host.thread("")), /第 1\/2 题/);
  c.responses(
    fauxAssistantMessage(fauxToolCall("enqueue_task", { request: "查询单词" }, { id: "query" }), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("正在查询"),
  );
  host.input("查询单词");
  await c.idle();
  assert.match(JSON.stringify(c.requests.at(-1)), /查询单词/);
  assert.deepEqual(host.web?.snapshot().quiz?.sheet.answers, []);
  finish(2, "info", "查询结果");
  host.deliver();
  assert.match(display.at(-1)!, /查询结果/);
  const pending = enqueue(db, "words", { kind: "quiz", source: "timer", words: reviews(db) });
  finish(pending, "quiz", "整组作答");
  host.openNext(3);
  assert.match(display.at(-1)!, /\/aoa:words open.*练习/);
  assert.equal(db.prepare("SELECT status FROM outbox WHERE id=3").get()?.status, "unread");
  const info = enqueue(db, "words", { kind: "chat_task", request: "另一个任务" });
  finish(info, "info", "另一个结果");
  host.openNext(4);
  assert.match(display.at(-1)!, /另一个结果/);
  const round = host.web!.snapshot().quiz!;
  host.web!.act({
    action: "answer",
    objectId: String(round.id),
    args: { revision: round.revision, answer: "apple" },
    requestId: "answer",
  });
  host = await c.restart();
  host.thread("open 1");
  const restarted = host.web!.snapshot().quiz!;
  assert.deepEqual(restarted.sheet.answers, ["apple"]);
  c.responses(fauxAssistantMessage("普通聊天回复"));
  const offset = display.length;
  host.input("我喜欢蝴蝶");
  await c.idle();
  assert.deepEqual(host.web!.snapshot().quiz!.sheet.answers, ["apple"]);
  assert.match(display.at(-1)!, /普通聊天回复/);
  assert.doesNotMatch(display.slice(offset).join(""), /第 2 \/ 2 题/);
  const quiz = host.web!.snapshot().quiz!;
  host.web!.act({
    action: "answer",
    objectId: String(quiz.id),
    args: { revision: quiz.revision, answer: "walk" },
    requestId: "submit",
  });
  const grading = host.web!.snapshot().quiz!;
  host.thread("open 2");
  const exit = (revision: number, requestId: string) => host.web!.act({
    action: "finish",
    objectId: String(quiz.id),
    args: { revision, confirm: true },
    requestId,
  });
  assert.throws(() => exit(quiz.revision, "stale-exit"), /题单已更新/);
  assert.match(exit(grading.revision, "exit"), /已退出/);
  assert.equal(host.status(), "2 · 故事");
  host.thread("open 1");
  finish(grading.gradeId!, "feedback", "批改反馈");
  host.deliver();
  assert.equal(host.activity().answering, false);
  assert.doesNotMatch(display.at(-1)!, /批改反馈/);
  assert.match(String(host.web!.snapshot().feedback[0].body), /批改反馈/);
  host.openNext(5);
  assert.match(display.at(-1)!, /批改反馈/);
  host.openNext(3);
  assert.equal(host.web!.snapshot().quiz?.id, pending);
});

test("练习会话处于选中状态时，重启后终端输入仍是聊天，练习可在网页退出", async (t) => {
  const c = await classroom(t);
  act(c.host, "start");
  c.host.thread("open 1");
  c.finish(1, "quiz", "1 | 翻译 | 苹果 | a\n2 | 翻译 | 步行 | w");
  c.host.openNext();
  act(c.host, "answer", { answer: "apple" });
  const offset = c.display.length;
  const host = await c.restart();
  assert.equal(host.activity().answering, true);
  assert.doesNotMatch(c.display.slice(offset).join(""), /第 2 \/ 2 题/);
  c.responses(fauxAssistantMessage("聊天回答"));
  host.input("你好");
  await c.idle();
  assert.match(c.display.at(-1)!, /聊天回答/);
  const round = host.web!.snapshot().quiz!;
  assert.deepEqual(round.sheet.answers, ["apple"]);
  host.thread("new 新话题");
  host.web!.act({
    action: "finish",
    objectId: String(round.id),
    args: { revision: round.revision, confirm: true },
    requestId: "abandon",
  });
  assert.equal(host.web?.snapshot().quiz, undefined);
  assert.equal(host.activity().answering, false);
  assert.equal(c.db.prepare("SELECT status FROM coach_rounds WHERE quiz_id=1").get()?.status, "abandoned");
});

test("Telegram 管理私聊独立排队，重启仍按原输入回查，不切换本地话题或开放工具", async (t) => {
  const c = await classroom(t);
  c.host.thread("new 本地");
  const selected = () => c.db.prepare("SELECT selected_id AS id FROM sm_selection").get()?.id;
  const local = selected();
  c.responses(fauxAssistantMessage("第一次回答"), fauxAssistantMessage("第二次回答"));
  const chat = c.host.remote;
  const first = chat.submit("telegram:123:11", "telegram:123:11:1", "你好");
  assert.equal(chat.submit("telegram:123:11", "telegram:123:11:1", "你好"), first);
  await c.idle();
  const second = chat.submit("telegram:123:11", "telegram:123:11:2", "再说一次");
  await c.idle();
  assert.equal(selected(), local);
  assert.equal(c.requests.length, 2);
  assert.equal(getCurrentTools(c.requests[0].messages).length, 0);
  assert.equal(chat.result(second), "第二次回答");
  const reboot = await c.restart();
  assert.equal(reboot.remote.result(first), "第一次回答");
  const remoteId = c.db.prepare("SELECT id FROM sm_sessions WHERE kind='remote'").get()!.id;
  reboot.thread("open " + remoteId);
  assert.equal(selected(), local);
  assert.match(c.display.slice(-6).join(" "), /只是查看 \d+ 号，没有切换。终端仍在 \d+ 号，手机现在用的是/);
  c.responses(fauxAssistantMessage("本地回复"), fauxAssistantMessage("远程回复"));
  reboot.input("只给本机看的文字");
  await c.idle();
  const third = reboot.remote.submit("telegram:123:11", "telegram:123:11:3", "继续");
  await c.idle();
  assert.equal(reboot.remote.result(third), "远程回复");
  assert.doesNotMatch(JSON.stringify(c.requests.at(-1)!.messages), /只给本机看的文字|本地回复/);
  assert.equal(getCurrentTools(c.requests.at(-1)!.messages).length, 0);
  assert.equal(selected(), local);
});

test("Telegram 只给管理私聊出题和回执，网页作答，Outbox 和本地话题保持不变", async (t) => {
  const c = await classroom(t);
  c.host.thread("new 课堂");
  const selected = () => c.db.prepare("SELECT selected_id AS id FROM sm_selection").get()?.id;
  const local = selected();
  const route = c.host.telegram!;
  const input = {
    binding: "telegram:123:10",
    chat: "10",
    manager: false,
    key: "telegram:123:10:1",
    text: "/words quiz",
  };
  assert.equal(route.accept(input), undefined);
  assert.equal(c.db.prepare("SELECT count(*) n FROM inbox").get()?.n, 0);
  const answer = route.accept({ ...input, manager: true })!;
  assert.ok(answer.job);
  assert.equal(route.finished(answer.job), false);
  assert.equal(selected(), local);
  c.finish(answer.job, "quiz", "1 | apple | 苹果");
  assert.equal(route.finished(answer.job), true);
  const notification = route.message({ kind: "done", job: answer.job, manager: true, body: "" });
  assert.ok(notification);
  assert.match(notification.text, /已就绪/);
  assert.doesNotMatch(notification.text, /apple/);
  assert.equal(c.db.prepare("SELECT status FROM outbox WHERE job_id=?").get(answer.job)?.status, "unread");
  assert.equal(selected(), local);
});
