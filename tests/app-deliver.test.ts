import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { enqueue, mail } from "../runtime/db.ts";
import { workspace } from "./host-fixture.ts";

const source = (capabilities: string[]) => `
  export const id = "pills", version = 1, channels = ["tui", "telegram"];
  export const capabilities = ${JSON.stringify(capabilities)};
  export const start = () => ({
    mail: { card: ({ body }) => { if (body === "坏卡片") throw new Error("画不出来"); return { title: "吃药提醒", rows: [{ text: body }] }; } },
  });
`;
const allow = ["mail", "telegram", "deliver"];

function setup(t: TestContext, env: NodeJS.ProcessEnv = {}, capabilities = allow) {
  const c = workspace(
    t,
    { AOA_WORDS: "off", AOA_TELEGRAM_CHAT: "off", TELEGRAM_BOT_TOKEN: "123:stub", ...env },
    { pills: { allow, source: source(capabilities) } },
  );
  writeFileSync("context/channels.json", JSON.stringify({ telegram: { chatIds: ["7"], notify: true } }));
  return {
    ...c,
    get db() {
      return c.db;
    },
    remind(body: string, app = "pills", job = enqueue(c.db, app, { kind: "remind" })) {
      mail(c.db, job, "remind", body, app);
      return job;
    },
    shown: (body: string) => c.log.join("\n").split(body).length - 1,
    async settle() {
      for (let i = 0; i < 6; i++) await c.until(() => {});
    },
  };
}

test("获准主动送达的应用空闲时直接展示一次，打字时等着，重启不重复", async (t) => {
  const c = setup(t);
  const first = await c.boot();
  c.editor.text = "草稿";
  c.remind("该吃药了");
  c.remind("该量血压了");
  await c.settle();
  assert.equal(c.shown("该吃药了"), 0);
  assert.equal(c.count("outbox WHERE status='unread'"), 2);
  c.editor.text = "";
  await c.settle();
  assert.match(c.log.join("\n"), /吃药提醒.*该吃药了.*吃药提醒.*该量血压了/s);
  assert.equal(c.count("outbox WHERE status='unread'"), 0);
  await first.close();
  await c.boot();
  await c.settle();
  assert.equal(c.shown("该吃药了"), 1);
  assert.equal(c.sent.length, 0);
});

test("一张卡片画不出来只提示，不挡住后面的提醒，自己仍留在未读", async (t) => {
  const c = setup(t);
  await c.boot();
  c.remind("坏卡片");
  c.remind("该吃药了");
  await c.settle();
  assert.equal(c.shown("该吃药了"), 1);
  assert.match(c.notices.join("\n"), /画不出来/);
  assert.equal(c.count("outbox WHERE status='unread'"), 1);
});

test("没有获准主动送达时只增加未读", async (t) => {
  const c = setup(t, { AOA_TELEGRAM: "on" }, ["mail", "telegram"]);
  const h = await c.boot();
  c.remind("该吃药了");
  await c.settle();
  assert.equal(c.shown("该吃药了"), 0);
  assert.equal(c.count("outbox WHERE status='unread'"), 1);
  assert.deepEqual(c.sent, []);
  assert.match(await h.command("outbox"), /该吃药了/);
});

test("渠道关掉 notify 时，获准主动送达也不往 Telegram 推", async (t) => {
  const c = setup(t, { AOA_TELEGRAM: "on" });
  writeFileSync("context/channels.json", JSON.stringify({ telegram: { chatIds: ["7"], notify: false } }));
  c.editor.text = "草稿";
  await c.boot();
  await c.until(() => assert.equal(c.count("telegram_offsets"), 1));
  c.remind("该吃药了");
  await c.settle();
  assert.deepEqual(c.sent, []);
  assert.equal(c.count("telegram_events WHERE kind='mail'"), 0);
  assert.equal(c.count("outbox WHERE status='unread'"), 1);
});

test("Telegram 不推历史未读，同一任务的多条提醒各推一次，重放和重启不重复", async (t) => {
  const c = setup(t);
  const local = await c.boot();
  c.editor.text = "草稿";
  c.remind("历史提醒");
  await local.close();
  process.env.AOA_TELEGRAM = "on";
  const first = await c.boot();
  await c.settle();
  assert.deepEqual(c.sent, []);
  const job = c.remind("该吃药了");
  c.remind("饭后吃", "pills", job);
  await c.until(() => assert.equal(c.sent.length, 2));
  assert.deepEqual(c.sent, ["Pills\n该吃药了", "Pills\n饭后吃"]);
  assert.equal(c.count("outbox WHERE status='unread'"), 3);
  await first.close();
  c.db.exec("UPDATE telegram_offsets SET cursor=0");
  c.editor.text = "";
  await c.boot();
  await c.settle();
  assert.equal(c.sent.length, 2);
  assert.equal(c.count("outbox WHERE status='unread'"), 0);
});

test("Telegram 离线期间的提醒，只补推一天内仍未读的", async (t) => {
  const c = setup(t, { AOA_TELEGRAM: "on" });
  await (await c.boot()).close();
  c.remind("已在终端看过");
  c.db.exec("UPDATE outbox SET status='read'");
  c.remind("前天的提醒");
  c.db.exec("UPDATE outbox SET created=created-2*86400000 WHERE body='前天的提醒'");
  c.remind("刚错过的提醒");
  await c.boot();
  await c.until(() => assert.equal(c.sent.length, 1));
  await c.settle();
  assert.deepEqual(c.sent, ["Pills\n刚错过的提醒"]);
});

test("提醒已排队还没发出就退出，重启后补发一次", async (t) => {
  const c = setup(t, { AOA_TELEGRAM: "on" });
  const first = await c.boot();
  await c.until(() => assert.equal(c.count("telegram_offsets"), 1));
  c.limit(1);
  c.remind("该吃药了");
  await c.until(() => assert.equal(c.count("telegram_events WHERE state='pending' AND attempts=1"), 1));
  await first.close();
  c.db.exec("UPDATE telegram_events SET due=0");
  await c.boot();
  await c.until(() => assert.equal(c.sent.length, 1));
  await c.settle();
  assert.deepEqual(c.sent, ["Pills\n该吃药了"]);
});
