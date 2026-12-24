import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { scopedDatabase, type AppHost, type Receiver } from "../../../runtime/app-api.ts";
import { start, tasks } from "../index.ts";

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-01-01T07:55:00Z") });
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE records(k TEXT PRIMARY KEY,v TEXT); CREATE TABLE jobs(body TEXT)");
  const api = {
    get: (key: string) => db.prepare("SELECT v FROM records WHERE k=?").get(key)?.v as string | undefined,
    put: (key: string, value: string) => { db.prepare("INSERT OR REPLACE INTO records VALUES(?,?)").run(key, value); },
    submit(kind: string, text: string) {
      assert.equal(kind, "ring");
      return Number(db.prepare("INSERT INTO jobs VALUES(?)").run(text).lastInsertRowid);
    },
  };
  const restart = () => start({ api, db: scopedDatabase(db, "remind") } as AppHost);
  const app = restart(), tg = app.telegram!;
  const input = { chat: "1", binding: "1", key: "test", manager: true };
  function render(response: ReturnType<Receiver["accept"]>) {
    assert.ok(response);
    const view = tg.message({ ...response, manager: true });
    assert.ok(view);
    return view;
  }
  return {
    api, app, restart, tg, input,
    send: (text: string) => render(tg.accept({ ...input, text })),
    click: (data: string) => render(tg.acceptCallback!({ ...input, callbackId: "click", data })),
    messages: () => db.prepare("SELECT body FROM jobs").all().map(row => tasks.ring(String(row.body))),
    async create(when: string, text: string, eventId = 1) {
      const [tool] = app.tools!({ sessionId: 1, runId: "run", eventId });
      const result = await tool.execute("call", { when, text }, undefined, undefined, {} as never);
      const [part] = result.content;
      assert.equal(part.type, "text");
      return part.text;
    },
  };
}

test("启动和查看不创建提醒；相对时长跨年，重复调用、重启和轮询只发一次", async t => {
  const { create, app, restart, messages, send } = fixture(t);
  assert.match(send("/remind").text, /没有待提醒/);
  assert.match(await create("14 分钟后", "关火"), /#1 .*2026-01-01 00:09:00 .*关火/);
  assert.match(await create("14 分钟后", "关火"), /已有提醒.*#1/);
  t.mock.timers.tick(839_999);
  app.poll!();
  assert.deepEqual(messages(), []);
  t.mock.timers.tick(20_001);
  restart().poll!();
  restart().poll!();
  assert.deepEqual(messages(), ["提醒 #1（原定洛杉矶时间 2026-01-01 00:09:00）\n关火"]);
  assert.match(send("/remind list").text, /没有待提醒/);
});

test("休眠多日后补发原定时间；保存失败不留下重复消息", async t => {
  const { api, create, restart, messages } = fixture(t);
  await create("2026-07-01 09:30", "开会");
  t.mock.timers.setTime(Date.parse("2026-07-01T16:29:59Z"));
  restart().poll!();
  assert.deepEqual(messages(), []);
  t.mock.timers.tick(3 * 86400000);
  const fail = t.mock.method(api, "put", () => { throw Error("磁盘满"); });
  assert.throws(() => restart().poll!(), /磁盘满/);
  fail.mock.restore();
  restart().poll!();
  restart().poll!();
  assert.deepEqual(messages(), ["补发提醒 #1（原定洛杉矶时间 2026-07-01 09:30:00）\n开会"]);
});

test("管理私聊用按钮和命令取消，旧按钮不会误删新提醒", async t => {
  const { create, send, click, tg, input, messages, restart } = fixture(t);
  assert.deepEqual(tg.actions!.flatMap(a => a.menuCommand?.command ?? []), ["remind"]);
  assert.equal(tg.accept({ ...input, text: "14 分钟后提醒我……" }), undefined);
  await create("3分钟后", "甲");
  await create("2分钟后", "乙");
  assert.equal(tg.accept({ ...input, manager: false, text: "/remind cancel 1" }), undefined);
  assert.equal(tg.acceptCallback!({ ...input, manager: false, callbackId: "x", data: "remind:cancel 1" }), undefined);
  const list = send("/remind list");
  assert.match(list.text, /#2 .*乙\n#1 .*甲/);
  const buttons = list.reply_markup!.inline_keyboard.flat();
  const cancel = buttons.find(b => b.text === "取消 #2")!.callback_data!;
  assert.match(click(cancel).text, /已取消.*乙/);
  assert.match(send("/remind cancel 1").text, /已取消.*甲/);
  await create("1分钟后", "丙");
  assert.match(click(cancel).text, /找不到/);
  assert.match(click(buttons.find(b => b.text.includes("查看"))!.callback_data!).text, /#3 .*丙/);
  t.mock.timers.tick(180000);
  restart().poll!();
  assert.deepEqual(messages(), ["补发提醒 #3（原定洛杉矶时间 2025-12-31 23:56:00）\n丙"]);
});

test("过去、无效日期、夏令时缺失或重复时刻都不猜测", async t => {
  const { create, send } = fixture(t);
  assert.match(await create("2025-12-31 23:54", "旧事"), /未来/);
  assert.match(await create("2026-02-30 09:00", "错日"), /没有/);
  assert.match(await create("2026-03-08 02:30", "跳时"), /没有/);
  assert.match(await create("2026-11-01 01:30", "回拨"), /两次/);
  assert.match(send("/remind list").text, /没有待提醒/);
});
