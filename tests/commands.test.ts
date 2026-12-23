import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import type { Provider } from "../apps/news/types.ts";
import { enqueue, mail } from "../runtime/db.ts";
import { workspace } from "./host-fixture.ts";

// 同一条命令，终端加 /aoa:，Telegram 只加 /，意思相同。
const wait = (...args: unknown[]) =>
  new Promise<never>((_, reject) => {
    const signal = args.find((arg) => arg instanceof AbortSignal);
    signal?.addEventListener("abort", () => reject(new DOMException("已取消", "AbortError")));
  });
const idle: Provider = {
  name: "模拟检索",
  model: "mock/local",
  search: wait,
  pick: wait,
  write: wait,
};

async function both(t: TestContext) {
  const c = workspace(t, {
    AOA_NEWS: "on",
    AOA_TELEGRAM: "on",
    TELEGRAM_BOT_TOKEN: "123:stub",
    AOA_CHANNELS: "channels.json",
  });
  writeFileSync("channels.json", JSON.stringify({ telegram: { chatIds: ["7"], interestChatId: "7", notify: true } }));
  const h = await c.boot({ news: idle });
  let update = 0;
  c.telegram(++update, "积压");
  // 首次轮询丢弃积压。
  await c.until(() => assert.ok(c.polled() > 1));
  async function remote(text: string) {
    const from = c.sent.length;
    c.telegram(++update, text);
    await c.until(() => assert.ok(c.sent.length > from, "没有回应 " + text));
    return c.sent[from];
  }
  const local = (text: string) => {
    const [name, ...rest] = text.split(" ");
    return h.command(name, rest.join(" "));
  };
  return { ...c, count: c.count, get db() { return c.db; }, h, local, remote };
}

/** 直接写入一份已完成的结果，不调用模型。 */
function finished(db: Parameters<typeof enqueue>[0], app: string, kind: string, body: string) {
  const job = enqueue(db, app, { kind });
  db.prepare("UPDATE inbox SET status='done' WHERE id=?").run(job);
  mail(db, job, kind === "grade" ? "feedback" : kind, body, app);
  return job;
}

test("两边只输入命令名都只是查看，不发起任务", async (t) => {
  const c = await both(t);
  await c.local("news add 机器人");
  for (const say of [c.local, (text: string) => c.remote("/" + text)]) {
    assert.match(await say("news"), /机器人/);
    assert.match(await say("words"), /待复习|学习概览/);
    assert.match(await say("inbox"), /Inbox/);
  }
  assert.equal(c.count("inbox"), 0);
});

test("news 后面写兴趣名字出简报，写其他主题做调研，兴趣可按名字增删", async (t) => {
  const c = await both(t);
  await c.local("news add AI Agent");
  await c.local("news ai agent");
  await c.remote("/news AI Agent");
  await c.local("news 固态电池");
  await c.remote("/news 可控核聚变");
  await c.remote("/news 调研 AI Agent");
  assert.deepEqual(
    c.db.prepare("SELECT topic, interest IS NOT NULL brief FROM news_runs ORDER BY job_id").all().map((r) => [r.topic, r.brief]),
    [["AI Agent", 1], ["AI Agent", 1], ["固态电池", 0], ["可控核聚变", 0], ["AI Agent", 0]],
  );
  assert.match(await c.remote("/news remove ai agent"), /AI Agent.*已移除/);
  assert.match(await c.local("news remove ai agent"), /没有关注/);
  assert.equal(c.count("news_interests WHERE state='active'"), 0);
});

test("任务号在两边打开同一份结果，open 可写可不写，终端看过后可以再看", async (t) => {
  const c = await both(t);
  const job = finished(c.db, "words", "grade", "第 2 题答对了");
  for (const text of [`inbox ${job}`, `inbox open ${job}`, `words ${job}`, `words open ${job}`])
    assert.match(await c.remote("/" + text), /第 2 题答对了/, text);
  assert.equal(c.count("outbox WHERE status='unread'"), 1);
  for (const text of [`inbox ${job}`, `inbox open ${job}`, `news ${job}`, `words open ${job}`])
    assert.match(await c.local(text), /第 2 题答对了/, text);
  assert.equal(c.count("outbox WHERE status='unread'"), 0);
  assert.match(await c.local(`inbox ${job} log`), /回查/);
  assert.match(await c.local("inbox 999"), /没有任务 #999/);
  assert.match(await c.remote("/inbox 999"), /没有任务 #999/);
});

test("两边都能停止任务，审批只能在终端做，待审批和未读排在前面", async (t) => {
  const c = await both(t);
  await c.local("news 固态电池");
  await c.local("news 可控核聚变");
  assert.match(await c.local("inbox 1 stop"), /已停止/);
  assert.match(await c.remote("/inbox 2 stop"), /已停止/);
  assert.equal(c.count("inbox WHERE status='cancelled'"), 2);

  const job = enqueue(c.db, "words", { kind: "chat_task", request: "删除 apple" });
  c.db
    .prepare("UPDATE inbox SET status='waiting',pending_action=? WHERE id=?")
    .run(JSON.stringify({ tool: "delete_word", input: { word: "apple" } }), job);
  const unread = finished(c.db, "words", "grade", "批改好了");
  for (let i = 0; i < 9; i++) c.db.prepare("UPDATE outbox SET status='read' WHERE job_id=?").run(finished(c.db, "words", "grade", "旧"));
  for (const list of [await c.local("inbox"), await c.remote("/inbox")]) {
    assert.ok(list.includes(`#${job}`) && list.includes(`#${unread}`), list);
    assert.ok(list.indexOf(`#${job}`) < list.indexOf(`#${unread}`), list);
  }
  assert.match(await c.remote(`/inbox ${job} approve`), /本机终端/);
  assert.match(await c.remote(`/aoa:inbox ${job} approve`), /本机终端/);
  assert.equal(c.db.prepare("SELECT status FROM inbox WHERE id=?").get(job)!.status, "waiting");
  assert.match(await c.local(`inbox ${job}`), /delete_word.*apple/);
  assert.match(await c.local(`inbox ${job} deny`), /已拒绝/);
});

test("words quiz 两边都能出题", async (t) => {
  const c = await both(t);
  assert.match(await c.local("words quiz"), /#1/);
  assert.match(await c.remote("/words quiz"), /处理中|未完成|#1/);
  assert.equal(c.count("inbox WHERE kind='quiz'"), 1);
});

test("不认识的命令会说明，旧命令照常执行并提示新写法，粘贴终端写法也能用", async (t) => {
  const c = await both(t);
  assert.match(await c.remote("/nwes"), /不认识.*\/nwes[^]*\/help/);
  assert.match(await c.remote("/news grant G1"), /无法执行.*\/news grant G1/);
  assert.match(await c.remote("/aoa:news open"), /简报/);
  assert.match(await c.local("news grant G1"), /用法/);
  assert.match(await c.remote("/outbox"), /以后可用 \/inbox/);
  assert.match(await c.remote("/interest list"), /以后可用 \/news/);
  await c.local("outbox");
  assert.match(c.notices.at(-1)!, /以后可用 \/aoa:inbox/);
  await c.local("approvals");
  assert.match(c.notices.at(-1)!, /以后可用 \/aoa:inbox/);
  assert.equal(c.count("inbox"), 0);
});
