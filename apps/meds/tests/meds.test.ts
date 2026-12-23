import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import manifest from "../app.json" with { type: "json" };
import { start, tasks } from "../index.ts";

const plan = { name: "甲", dose: "一片", notes: "用户填写的注意事项", time: "08:00", start: "2026-03-07", every: 1 };
function setup(t: TestContext, stored?: object) {
  const at = (time: string) => Date.parse("2026-03-" + time);
  t.mock.timers.enable({ apis: ["Date"], now: at("07T07:00") });
  const records = new Map<string, string>();
  if (stored) records.set("meds", JSON.stringify(stored));
  const messages: string[] = [];
  const host = { api: {
    get: (k: string) => records.get(k),
    put: (k: string, v: string) => records.set(k, v),
    submit(kind: string, text: string) {
      assert.equal(kind, "remind");
      return messages.push(tasks.remind(text));
    },
  } };
  const app = start(host);
  const web = app.web!;
  const state = () => web.snapshot() as {
    plans: { id: string; paused: boolean; name: string; time: string; tablets?: number }[];
    history: { scheduled: string; name: string; tablets?: number; state: { status: string } }[];
  };
  const act = (action: string, args = {}, objectId = state().plans[0]?.id ?? "new") =>
    web.act({ action, objectId, args, requestId: "test" });
  function poll(time: string) {
    t.mock.timers.setTime(at(time));
    start(host).poll!();
  }
  function card() {
    const telegram = start(host).telegram!;
    const [job] = telegram.scheduled("manager");
    assert.ok(job);
    assert.deepEqual(telegram.scheduled("manager"), []);
    const message = telegram.message({ kind: "done", body: "", job, manager: true });
    assert.ok(message && message.reply_markup);
    assert.equal(message.text, messages[job - 1]);
    const buttons = message.reply_markup.inline_keyboard.flat();
    assert.deepEqual(buttons.map(b => b.text), ["已服用", "稍后提醒", "跳过"]);
    return (text: string, manager = true) => telegram.acceptCallback!({
      manager, data: buttons.find(b => b.text === text)!.callback_data!, callbackId: "1", chat: "1", binding: "manager", key: "k",
    })?.body;
  }
  return { act, state, poll, card, messages, web, at, records, telegram: app.telegram! };
}

test("空白启动，网页可编辑、暂停、恢复及删除，历史保留原名", t => {
  const { act, state, poll, messages, web } = setup(t);
  assert.deepEqual(state().plans, []);
  assert.match(web.page, /id="notice"/);
  new Function(web.page.split("<script>")[1].split("</script>")[0]);
  act("add", plan);
  act("edit", { ...plan, name: "乙", time: "08:30" });
  poll("07T08:00");
  assert.equal(messages.length, 0);
  act("pause");
  assert.ok(state().plans[0].paused);
  poll("08T09:00");
  act("resume");
  poll("09T08:30:25");
  assert.equal(messages.length, 1);
  assert.match(messages[0], /乙 · 一片/);
  assert.match(messages[0], /用户填写的注意事项/);
  act("edit", plan);
  act("delete");
  poll("10T08:00");
  assert.equal(messages.length, 1);
  assert.deepEqual(state().plans, []);
  assert.deepEqual(state().history.map(e => e.name), ["乙"]);
});

test("按本地日期隔天重复，结束日仍提醒，跨日恢复只补发两小时内的记录", t => {
  const { act, poll, messages, state } = setup(t);
  act("add", { ...plan, time: "23:00", every: 2, end: "2026-03-09" });
  poll("10T01:00");
  poll("10T01:00:20");
  poll("12T01:00");
  assert.equal(messages.length, 1);
  assert.match(messages[0], /补发提醒 · 2026-03-09 23:00/);
  assert.match(messages[0], /请勿自行补服/);
  assert.deepEqual(state().history.map(e => [e.scheduled, e.state.status]), [
    ["2026-03-09 23:00", "已过期，未确认"], ["2026-03-07 23:00", "错过"],
  ]);
});

test("超过两小时一毫秒不再补发", t => {
  const { act, poll, state, messages } = setup(t);
  act("add", plan);
  poll("07T10:00:00.001");
  assert.deepEqual(messages, []);
  assert.equal(state().history[0].state.status, "错过");
});

test("管理私聊的稍后提醒从点击算十分钟，重启保留，旧按钮不能覆盖确认", t => {
  const { act, poll, card, messages, state } = setup(t);
  act("add", plan);
  poll("07T08:00:30");
  const click = card();
  assert.equal(click("已服用", false), undefined);
  poll("07T08:02");
  assert.match(click("稍后提醒")!, /10 分钟/);
  assert.match(click("稍后提醒")!, /已处理/);
  poll("07T08:11:59");
  assert.equal(messages.length, 1);
  poll("07T08:12:03");
  assert.equal(messages.length, 2);
  assert.match(click("跳过")!, /已处理/);
  const again = card();
  assert.match(again("已服用")!, /已服用/);
  again("跳过");
  poll("08T08:00");
  card()("跳过");
  assert.deepEqual(state().history.map(e => e.state.status), ["跳过", "已服用"]);
});

test("拒绝空药名、空剂量、非法日期、时间和周期", t => {
  const { act, state } = setup(t);
  for (const invalid of [{ name: " " }, { dose: "" }, { time: "24:01" }, { start: "2026-02-30" },
    { end: "2026-03-06" }, { every: 0 }, { every: 1.5 }]) {
    assert.throws(() => act("add", { ...plan, ...invalid }));
  }
  assert.deepEqual(state().plans, []);
});

test("暂停取消稍后提醒，旧剂量的按钮不能发起新提醒", t => {
  const { act, poll, card, state, messages } = setup(t);
  act("add", plan);
  poll("07T08:00");
  card()("稍后提醒");
  act("pause");
  poll("07T08:20");
  assert.equal(messages.length, 1);
  assert.equal(state().history[0].state.status, "已取消");
  act("resume");
  poll("08T08:00");
  const click = card();
  act("edit", { ...plan, dose: "两片" });
  assert.match(click("稍后提醒")!, /不能稍后提醒/);
  poll("08T08:11");
  assert.equal(messages.length, 2);
});

test("只发带按钮的 Telegram 正文，补发和稍后提醒保留当次剂量与片数", t => {
  const { act, state, poll, card, messages } = setup(t);
  assert.ok(manifest.capabilities.includes("telegram"));
  assert.ok(manifest.capabilities.includes("deliver"));
  assert.ok(!manifest.channels.includes("telegram"), "不能同时开启宿主的纯文本推送");
  act("add", { ...plan, dose: "5 mg", tablets: 1.5 });
  poll("07T10:00");
  assert.match(messages[0], /^补发提醒 · 2026-03-07 08:00\n甲 · 5 mg · 每次 1.5 片\n用户填写的注意事项\n仅作提醒，请勿自行补服。$/);
  card()("稍后提醒");
  poll("07T10:10");
  assert.match(messages[1], /^稍后提醒 .*\n甲 · 5 mg · 每次 1.5 片/);
  card()("已服用");
  act("edit", { ...plan, dose: "5 mg", tablets: 0.5 });
  poll("08T08:00");
  assert.match(messages[2], /^吃药提醒 .*\n甲 · 5 mg · 每次 0.5 片/);
  card()("跳过");
  assert.deepEqual(state().history.map(e => [e.state.status, e.tablets]), [["跳过", 0.5], ["已服用", 1.5]]);
});

test("新建默认一片，新增和编辑只接受半片的正整数倍", t => {
  const { act, state, web } = setup(t);
  assert.match(web.page, /每次服用（片）<input [^>]*min="0.5" step="0.5" value="1"/);
  act("add", plan);
  assert.equal(state().plans[0].tablets, 1);
  for (const tablets of [0, -0.5, 0.25, 1.1, NaN, Infinity, "1", null]) {
    for (const action of ["add", "edit"]) assert.throws(() => act(action, { ...plan, tablets }), /片数/);
  }
  act("edit", { ...plan, tablets: 2 });
  assert.deepEqual(state().plans.map(p => p.tablets), [2]);
});

test("旧计划编辑不默认片数，补填片数不改旧历史", t => {
  const old = { ...plan, dose: "10 mg", id: "old", revision: 1 };
  const { act, state, poll, card, messages } = setup(t, {
    plans: [{ ...old, end: "", paused: false, next: plan.start }],
    history: [{ ...old, scheduled: "2026-03-06 08:00", updated: 0, state: { status: "已服用" } }],
  });
  act("edit", { ...old, name: "乙" });
  assert.equal(state().plans[0].tablets, undefined);
  poll("07T08:00");
  assert.match(messages[0], /乙 · 10 mg\n/);
  assert.doesNotMatch(messages[0], /片/);
  card()("已服用");
  act("edit", { ...old, tablets: 2 });
  poll("08T08:00");
  assert.deepEqual(state().history.map(e => e.tablets), [2, undefined, undefined]);
});

test("网页分开显示计划和历史的片数，编辑旧计划留空，取消后恢复默认值", t => {
  const { web } = setup(t);
  const labels: string[] = [];
  const node = () => ({ append(child: { textContent: string }) { labels.push(child.textContent); } });
  const tablets = { name: "tablets", value: "1", required: true };
  const elements = Object.assign([tablets], { tablets, start: { value: "" } });
  const editor = { elements, reset() { tablets.value = "1"; } };
  const document = { getElementById: (id: string) => id === "editor" ? editor : node(), createElement: node };
  const script = web.page.split("<script>")[1].split("</script>")[0];
  const edit = new Function("document", "aoa", script + "\nreturn edit;")(document, {
    watch(render: (data: unknown) => void) {
      const old = { ...plan, id: "old", dose: "5 mg", updated: 0, state: { status: "已服用" } };
      render({ today: plan.start, plans: [{ ...old, tablets: 2 }], history: [old, { ...old, tablets: 0.5 }] });
    },
  });
  assert.ok(labels.includes("08:00 · 甲 · 5 mg · 每次 2 片"));
  assert.ok(labels.includes("已服用 · 甲 · 5 mg · 每次 0.5 片"));
  assert.ok(labels.includes("已服用 · 甲 · 5 mg"));
  edit({ id: "old" });
  assert.equal(tablets.value, "");
  assert.equal(tablets.required, false);
  edit({ id: "new", tablets: 1.5 });
  assert.equal(Number(tablets.value), 1.5);
  edit();
  assert.equal(tablets.value, "1");
  assert.equal(tablets.required, true);
});

test("昨天的确认卡过期后不能再提醒，补记只影响昨天", t => {
  const { act, poll, card, state, messages } = setup(t);
  act("add", plan);
  poll("07T08:00");
  const yesterday = card();
  poll("08T08:00");
  assert.deepEqual(state().history.map(e => e.state.status), ["待确认", "已过期，未确认"]);
  assert.match(yesterday("稍后提醒")!, /2026-03-07 08:00.*已过期/);
  poll("08T08:10");
  assert.equal(messages.length, 2);
  assert.match(yesterday("已服用")!, /2026-03-07 08:00.*已服用/);
  yesterday("跳过");
  assert.deepEqual(state().history.map(e => e.state.status), ["待确认", "已服用"]);
});

test("两小时整补发仍保留一分钟确认期，超期点击不等轮询就拒绝，仍能补记跳过", t => {
  const { act, poll, card, state, messages, at } = setup(t);
  act("add", plan);
  poll("07T10:00");
  const click = card();
  poll("07T10:01");
  assert.equal(state().history[0].state.status, "待确认");
  t.mock.timers.setTime(at("07T10:01:00.001"));
  assert.match(click("稍后提醒")!, /2026-03-07 08:00.*已过期/);
  assert.equal(state().history[0].state.status, "已过期，未确认");
  poll("07T10:12");
  assert.equal(messages.length, 1);
  assert.match(click("跳过")!, /跳过/);
  assert.equal(state().history[0].state.status, "跳过");
});

test("旧版未排队的待确认记录按保存的期限过期，不再发送确认卡", t => {
  const { records, telegram, state, at } = setup(t);
  records.set("meds", JSON.stringify({ plans: [], history: [{
    id: "old", revision: 1, name: "甲", dose: "一片", notes: "", scheduled: "2026-03-06 08:00",
    updated: at("06T08:00"), state: { status: "待确认", job: 42, queued: false, expires: at("06T10:00") },
  }] }));
  assert.deepEqual(telegram.scheduled("manager"), []);
  assert.equal(state().history[0].state.status, "已过期，未确认");
});

test("添加时今天唯一的服用时间已过，提示没有后续提醒，保留原时间且不补发", t => {
  const { act, state, poll, messages } = setup(t);
  const receipt = act("add", { ...plan, time: "06:30", end: plan.start });
  assert.match(receipt, /甲.*计划已保存.*没有后续提醒.*请检查服用时间、重复间隔和结束日期/);
  assert.equal(state().plans.length, 1);
  assert.equal(state().plans[0].time, "06:30");
  poll("07T07:01");
  poll("08T06:30");
  assert.deepEqual(messages, []);
  assert.deepEqual(state().history, []);
});

test("编辑和恢复按新药名和重复间隔提示，结束日当天仍可提醒", t => {
  const { act, poll, messages } = setup(t);
  const daily = { ...plan, time: "06:30", end: "2026-03-08" };
  assert.equal(act("add", daily), "用药计划已更新。");
  const warning = /乙.*计划已保存.*没有后续提醒.*请检查服用时间、重复间隔和结束日期/;
  assert.match(act("edit", { ...daily, name: "乙", every: 2 }), warning);
  assert.equal(act("pause"), "用药计划已更新。");
  assert.match(act("resume"), warning);
  assert.equal(act("edit", daily), "用药计划已更新。");
  poll("08T06:30");
  assert.equal(messages.length, 1);
  assert.match(messages[0], /吃药提醒 · 2026-03-08 06:30/);
});

const query = { manager: true, text: "/meds", chat: "1", binding: "telegram:bot:1", key: "k" };

test("菜单与手输 /meds 都只向管理私聊返回无按钮的查询结果", t => {
  const { telegram, act } = setup(t);
  const action = telegram.actions!.find(a => a.slash === query.text)!;
  assert.equal(action.scope, "manager");
  assert.equal(action.risk, "read");
  assert.deepEqual(action.menuCommand, { command: "meds", description: "查看今日服药情况和下次提醒时间" });
  assert.match(telegram.accept(query)!.body, /今天没有用药安排/);
  act("add", plan);
  assert.equal(telegram.accept({ ...query, manager: false }), undefined);
  assert.equal(telegram.accept({ ...query, text: "/meds skip" }), undefined);
  const reply = telegram.accept({ ...query, text: "/" + action.menuCommand.command })!;
  assert.deepEqual(reply, telegram.accept(query));
  assert.equal(reply.managed, true);
  assert.equal(reply.job, null);
  assert.match(reply.body, /甲\n08:00 · 尚未到点\n下次提醒：08:00/);
  assert.deepEqual(telegram.message({ ...reply, manager: true }), { text: reply.body });
  assert.equal(telegram.message({ ...reply, manager: false }), false);
});

test("按药名和时间列出今天的状态，查询不消耗待发卡片或推迟提醒", t => {
  const { act, poll, card, telegram, records, messages } = setup(t);
  for (const time of ["13:00", "08:00", "09:00", "11:55", "11:58", "12:15"]) act("add", { ...plan, time });
  act("add", { ...plan, name: "乙", time: "11:59", end: plan.start });
  poll("07T08:00");
  card()("已服用");
  poll("07T09:00");
  card()("跳过");
  poll("07T11:55");
  card()("稍后提醒");
  poll("07T11:59");
  const before = records.get("meds");
  const body = telegram.accept(query)!.body;
  assert.match(body, /甲\n08:00 · 已服用\n09:00 · 已跳过\n11:55 · 已推迟至 12:05\n11:58 · 待确认\n12:15 · 尚未到点\n13:00 · 尚未到点\n下次提醒：12:05/);
  assert.match(body, /乙\n11:59 · 待确认\n无后续提醒/);
  assert.equal(records.get("meds"), before);
  assert.equal(messages.length, 5);
  assert.deepEqual(telegram.scheduled("manager"), [4, 5]);
  poll("07T12:05");
  assert.equal(messages.length, 6);
  assert.match(telegram.accept(query)!.body, /11:55 · 待确认[\s\S]*下次提醒：12:15/);
});

test("跨日稍后提醒保留实际日期，次日不把昨天的服药算入今天", t => {
  const { act, poll, card, telegram } = setup(t);
  act("add", { ...plan, time: "23:55", every: 2 });
  poll("07T23:55");
  card()("稍后提醒");
  assert.match(telegram.accept(query)!.body, /下次提醒：2026-03-08 00:05/);
  poll("08T00:01");
  const body = telegram.accept(query)!.body;
  assert.match(body, /2026-03-08\n今天没有用药安排。\n\n甲\n下次提醒：00:05/);
  assert.doesNotMatch(body, /23:55/);
  poll("08T00:05");
  assert.match(telegram.accept(query)!.body, /下次提醒：2026-03-09 23:55/);
});

test("轮询前区分过期、错过与到点未发，忽略暂停计划，不代替轮询", t => {
  const { act, poll, telegram, records, messages, at } = setup(t);
  act("add", { ...plan, name: "乙" });
  act("pause");
  act("add", plan);
  act("add", { ...plan, time: "09:00" });
  act("add", { ...plan, time: "12:00" });
  poll("07T08:00");
  const before = records.get("meds");
  t.mock.timers.setTime(at("07T12:00:15"));
  const body = telegram.accept(query)!.body;
  assert.match(body, /乙\n无后续提醒/);
  assert.match(body, /甲\n08:00 · 已过期，未确认\n09:00 · 已错过\n12:00 · 已到点，待提醒\n下次提醒：12:00/);
  assert.equal(records.get("meds"), before);
  assert.equal(messages.length, 1);
  poll("07T12:00:30");
  assert.equal(messages.length, 2);
  assert.match(telegram.accept(query)!.body, /09:00 · 已错过\n12:00 · 待确认\n下次提醒：2026-03-08 08:00/);
});
