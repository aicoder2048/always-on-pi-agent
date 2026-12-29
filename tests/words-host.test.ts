import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { enqueue, mail } from "../runtime/db.ts";
import { nextMail, workspace } from "./host-fixture.ts";

// 固定 Words 的可见行为。只经终端命令、网页和 Telegram 操作，不碰内部接口，重构前后都应通过。
const quiz = "1 | 中译英 | 苹果 | 水果\n2 | 中译英 | 步行 | 动词";
const text = (request: object) => JSON.stringify(request);

/** 子智能体只会固定回复，题单由测试直接写入。 */
function deliverQuiz(c: ReturnType<typeof workspace>, job: number) {
  c.db.prepare("UPDATE inbox SET status='done' WHERE id=?").run(job);
  mail(c.db, job, "quiz", quiz, "words");
}

test("聊天派单、在另一会话批准后只删一次词，结果和追问只回到原会话", async (t) => {
  const c = workspace(t, { STUB_PI: "delete" });
  const h = await c.boot();
  await h.command("bot", "thread new 删词");
  c.replies.push({ tool: "enqueue_task", args: { request: "删除 apple" } }, "已收到删词请求", "从前有只熊");
  h.input("删除 apple");
  await h.command("bot", "thread new 故事");
  h.input("讲个故事");
  await c.until(() => assert.match(c.log.at(-1)!, /从前有只熊/));
  await c.until(() => assert.equal(c.count("inbox WHERE status='waiting'"), 1));
  assert.equal(c.count("inbox"), 1);
  await c.until(() => assert.match(c.notices.join("\n"), /等你批准/));
  assert.doesNotMatch(text(c.requests[2]), /apple|删词请求/);
  assert.match(readFileSync("context/apps/words/words.txt", "utf8"), /apple/);

  assert.match(await h.command("alwayson", "inbox"), /#1.*delete_word.*apple/);
  assert.match(await h.command("alwayson", "inbox approve 1"), /已批准，任务 #1 重新排队/);
  await h.command("alwayson", "inbox approve 1");
  assert.match(c.notices.at(-1)!, /找不到这个等待批准的任务/);
  await c.until(() => assert.equal(c.count("inbox WHERE status='done'"), 1));
  assert.doesNotMatch(readFileSync("context/apps/words/words.txt", "utf8"), /apple/);
  c.tick(3000);
  assert.doesNotMatch(c.log.join("\n"), /已删除 apple/);
  assert.match(await h.command("alwayson", "outbox"), /会话 1/);
  assert.match(await h.command("bot", "thread"), /"text":"删词".*? · 2 项未读/);
  assert.equal(c.count("inbox"), 1);

  await h.command("bot", "thread 1");
  c.tick();
  assert.match(c.log.at(-1)!, /已删除 apple/);
  c.replies.push("删好了");
  h.input("完成了吗");
  await c.until(() => assert.match(c.log.at(-1)!, /删好了/));
  assert.equal(text(c.requests.at(-1)!).match(/已删除 apple/g)?.length, 1);
  assert.doesNotMatch(text(c.requests.at(-1)!), /从前有只熊/);
});

test("拒绝任务后不执行，回执留在原会话，重复处理报错", async (t) => {
  const c = workspace(t, { STUB_PI: "delete" });
  const h = await c.boot();
  await h.command("bot", "thread new 删词");
  c.replies.push({ tool: "enqueue_task", args: { request: "删除 apple" } }, "已收到");
  h.input("删除 apple");
  await c.until(() => assert.equal(c.count("inbox WHERE status='waiting'"), 1));
  await h.command("bot", "thread new 故事");
  assert.match(await h.command("alwayson", "inbox deny 1"), /已拒绝任务 #1/);
  c.tick(3000);
  assert.doesNotMatch(c.log.join("\n"), /没有执行这次操作/);
  await h.command("bot", "thread 1");
  c.tick();
  assert.match(c.log.at(-1)!, /没有执行这次操作/);
  await h.command("alwayson", "inbox approve 1");
  assert.match(c.notices.at(-1)!, /找不到这个等待批准的任务/);
  assert.equal(c.db.prepare("SELECT status FROM inbox").get()?.status, "denied");
  assert.match(readFileSync("context/apps/words/words.txt", "utf8"), /apple/);
});

test("答到一半重启恢复原题，词表已换也按原题交卷，重复交卷只批改记分一次，追问带原题和批改", async (t) => {
  const c = workspace(t, { STUB_PI: "grade" });
  const first = await c.boot();
  await first.command("bot", "thread new 聊天");
  let page = await first.browser("words");
  assert.match(await page.act("start", "book", {}, "start"), /#1/);
  assert.match(await page.act("start", "book", {}, "start"), /#1/);
  assert.match(await page.act("start", "book", {}, "again"), /会话 2/);
  assert.equal(c.count("inbox"), 1);
  await first.close();
  deliverQuiz(c, 1);
  let h = await c.boot();
  await h.command("alwayson", nextMail(c.db));
  page = await h.browser("words");
  let now = (await page.state()).quiz;
  await page.act("answer", now.id, { revision: now.revision, answer: "apple" }, "one");
  assert.match(await h.command("bot", "thread"), /第 2\/2 题/);
  await h.close();
  writeFileSync("context/apps/words/words.txt", "run: 跑步");

  h = await c.boot();
  assert.match(c.log.at(-1)!, /1 · 聊天/);
  page = await h.browser("words");
  const stale = now;
  now = (await page.state()).quiz;
  assert.equal(now.sheet.index, 1);
  assert.deepEqual(now.sheet.answers, ["apple"]);
  await page.act("answer", now.id, { revision: stale.revision, answer: "旧页" }, "stale", 409);
  const args = { revision: now.revision, answer: "walk" };
  const receipts = await Promise.all([
    page.act("answer", now.id, args, "submit"),
    page.act("answer", now.id, args, "submit"),
  ]);
  assert.equal(receipts[0], receipts[1]);
  await page.act("answer", now.id, args, "other", 409);
  await c.until(() => assert.equal(c.count("inbox WHERE kind='grade' AND status='done'"), 1));
  assert.equal(c.count("inbox WHERE kind='grade'"), 1);
  assert.equal(c.count("marks"), 2);
  assert.equal(c.count("progress WHERE stage>0"), 1);
  c.tick(3000);
  assert.doesNotMatch(c.log.join("\n"), /批改好了/);

  await h.command("alwayson", nextMail(c.db));
  assert.match(c.log.at(-1)!, /批改好了/);
  c.replies.push("因为漏了 k");
  h.input("为什么错了");
  await c.until(() => assert.match(c.log.at(-1)!, /因为漏了 k/));
  assert.match(text(c.requests.at(-1)!), /步行.*walk.*批改好了/s);
  await h.close();
  h = await c.boot();
  c.tick(3000);
  assert.equal(c.count("marks"), 2);
  assert.equal(c.count("inbox"), 2);
});

test("启动时已有排队输入，第一次请求就带上应用工具和提示词", async (t) => {
  const c = workspace(t);
  const first = await c.boot();
  await first.command("bot", "thread new 挂起");
  c.replies.push({ hang: true });
  first.input("第一句");
  await c.until(() => assert.equal(c.requests.length, 1));
  await first.command("bot", "thread new 排队");
  first.input("帮我出题");
  await first.close();
  assert.equal(c.count("sm_events WHERE status='queued'"), 1);

  c.replies.push({ tool: "enqueue_task", args: { request: "出题", quiz: true } }, "已派单");
  await c.boot();
  await c.until(() => assert.equal(c.requests.length, 3));
  const request = c.requests[1];
  assert.match(text(request), /帮我出题/);
  assert.deepEqual(
    request.tools?.map((tool) => tool.function.name),
    ["enqueue_task", "memory_list", "memory_read", "memory_write", "task_result"],
  );
  assert.match(text(request), /单词教练豆芽/);
  assert.equal(c.count("inbox WHERE kind='quiz'"), 1);
});

test("派单后模型中断，重启说明已建任务，确认前不重派", async (t) => {
  const c = workspace(t);
  let h = await c.boot();
  await h.command("bot", "thread new 出题");
  c.replies.push({ tool: "enqueue_task", args: { request: "出题", quiz: true } }, { hang: true });
  h.input("请出题");
  await c.until(() => assert.equal(c.requests.length, 2));
  await h.close();
  h = await c.boot();
  assert.match(c.log.at(-1)!, /运行中断。已创建任务 #1。.*resolve/);
  c.tick(3000);
  assert.equal(c.count("inbox"), 1);
  assert.equal(c.requests.length, 2);
  const [, event] = /resolve (\d+)/.exec(c.log.at(-1)!)!;
  assert.match(await h.command("bot", "thread resolve " + event), /不会自动重试/);
  assert.equal(c.count("inbox"), 1);
});

test("执行到一半退出的改词任务重启后等待核对，核对后不再执行", async (t) => {
  const c = workspace(t, { STUB_PI: "delete" });
  const first = await c.boot();
  await first.close();
  const id = enqueue(c.db, "words", { kind: "chat_task", request: "删除 apple" });
  c.db.prepare("UPDATE inbox SET status='running',attempts=1 WHERE id=?").run(id);
  const h = await c.boot();
  assert.equal(c.db.prepare("SELECT status FROM inbox WHERE id=?").get(id)?.status, "unknown");
  assert.match(await h.command("alwayson", `inbox resolve ${id} confirm`), /已核对，不再重试/);
  assert.match(await h.command("alwayson", `inbox resolve ${id} confirm`), /没有这项待核对的操作/);
  c.tick(5000);
  assert.equal(c.db.prepare("SELECT status FROM inbox WHERE id=?").get(id)?.status, "failed");
  assert.match(readFileSync("context/apps/words/words.txt", "utf8"), /apple/);
});

test("闲聊空闲时自动展示并接管下一次输入，打字时先等着", async (t) => {
  const c = workspace(t);
  const h = await c.boot();
  await h.command("bot", "thread new 原话题");
  c.editor.text = "草稿";
  const id = enqueue(c.db, "words", { kind: "smalltalk", source: "timer" });
  c.db.prepare("UPDATE inbox SET status='done' WHERE id=?").run(id);
  mail(c.db, id, "smalltalk", "听个双关笑话吗", "words");
  c.tick(2000);
  assert.doesNotMatch(c.log.join("\n"), /双关笑话/);
  c.editor.text = "";
  c.tick();
  assert.match(c.log.at(-1)!, /双关笑话/);
  c.replies.push("哈哈");
  h.input("好啊");
  await c.until(() => assert.match(c.log.at(-1)!, /哈哈/));
  assert.match(text(c.requests[0]), /双关笑话.*好啊/s);
  assert.equal(c.db.prepare("SELECT title FROM sm_sessions WHERE id=(SELECT selected_id FROM sm_selection)").get()?.title, "闲聊");
  c.tick(3000);
  assert.equal(c.log.join("\n").match(/双关笑话/g)?.length, 1);
});

test("Telegram 出题请求重放和重启都只派单一次，题好后只通知一次，本地未读和话题不变", async (t) => {
  const c = workspace(t, { AOA_TELEGRAM: "on", AOA_TELEGRAM_CHAT: "off", TELEGRAM_BOT_TOKEN: "123:stub" });
  writeFileSync("context/channels.json", JSON.stringify({ telegram: { chatIds: ["7"], notify: true } }));
  let h = await c.boot();
  await h.command("bot", "thread new 本地");
  await c.until(() => assert.equal(c.count("telegram_offsets"), 1));
  c.telegram(5, "/words quiz");
  await c.until(() => assert.equal(c.sent.length, 1));
  assert.match(c.sent[0], /出题任务 #1/);
  await h.close();
  c.db.exec("UPDATE telegram_offsets SET cursor=5");
  deliverQuiz(c, 1);
  h = await c.boot();
  await c.until(() => assert.equal(c.sent.length, 2));
  assert.match(c.sent[1], /题单 #1 已就绪/);
  for (let i = 0; i < 5; i++) await c.until(() => {});
  assert.equal(c.sent.length, 2);
  assert.equal(c.count("inbox"), 1);
  assert.equal(c.count("outbox WHERE status='unread'"), 1);
  assert.match(await h.command("bot", "thread"), /▶ 1.*本地/);
});
