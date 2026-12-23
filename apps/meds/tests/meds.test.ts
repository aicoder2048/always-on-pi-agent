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
  function card(inquiry = false) {
    const telegram = start(host).telegram!;
    const [job] = telegram.scheduled("manager");
    assert.ok(job);
    assert.deepEqual(telegram.scheduled("manager"), []);
    const message = telegram.message({ kind: "done", body: "", job, manager: true });
    assert.ok(message && message.reply_markup);
    assert.equal(message.text, messages[job - 1]);
    const buttons = message.reply_markup.inline_keyboard.flat();
    assert.deepEqual(buttons.map(b => b.text), inquiry ? ["已服用", "跳过"] : ["已服用", "稍后提醒", "跳过"]);
    return (text: string, manager = true) => telegram.acceptCallback!({
      manager, data: buttons.find(b => b.text === text)!.callback_data!, callbackId: "1", chat: "1", binding: "manager", key: "k",
    })?.body;
  }
  return { act, state, poll, card, messages, web, at, records, telegram: app.telegram!, app,
    command: (args: string) => String(start(host).command!(args)),
    send: (text: string) => start(host).telegram!.accept({ ...query, text })!.body };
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

test("按本地日期隔天重复，结束日仍提醒，跨日恢复每次只核对一次", t => {
  const { act, poll, messages, state } = setup(t);
  act("add", { ...plan, time: "23:00", every: 2, end: "2026-03-09" });
  poll("10T01:00");
  poll("10T01:00:20");
  poll("12T01:00");
  assert.equal(messages.length, 2);
  assert.match(messages[1], /状态确认 · 2026-03-09 23:00/);
  assert.match(messages[0], /请勿自行补服/);
  assert.deepEqual(state().history.map(e => [e.scheduled, e.state.status]), [
    ["2026-03-09 23:00", "未确认"], ["2026-03-07 23:00", "未确认"],
  ]);
});

test("超过两小时一毫秒不再补发", t => {
  const { act, poll, state, messages } = setup(t);
  act("add", plan);
  poll("07T10:00:00.001");
  assert.equal(messages.length, 1);
  assert.match(messages[0], /^状态确认/);
  assert.equal(state().history[0].state.status, "未确认");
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
  poll("07T09:40");
  assert.match(messages[0], /^补发提醒 · 2026-03-07 08:00\n甲 · 5 mg · 每次 1.5 片\n用户填写的注意事项\n仅作提醒，请勿自行补服。$/);
  card()("稍后提醒");
  poll("07T09:50");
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
  const { act, poll, card, state, messages, command } = setup(t);
  act("add", plan);
  poll("07T08:00");
  const yesterday = card();
  poll("08T08:00");
  assert.deepEqual(state().history.map(e => e.state.status), ["待确认", "未确认"]);
  assert.match(yesterday("稍后提醒")!, /已处理或失效/);
  poll("08T08:10");
  assert.equal(messages.length, 3);
  assert.match(yesterday("已服用")!, /已处理或失效/);
  assert.match(command(`backfill ${state().plans[0].id} 2026-03-07 08:00 2026-03-07 08:05`), /已服用/);
  yesterday("跳过");
  assert.deepEqual(state().history.map(e => e.state.status), ["待确认", "已服用"]);
});

test("两小时内补发保留确认期，超期点击不等轮询就拒绝，仍能补记跳过", t => {
  const { act, poll, card, state, messages, at } = setup(t);
  act("add", plan);
  poll("07T09:59");
  const click = card();
  assert.equal(state().history[0].state.status, "待确认");
  t.mock.timers.setTime(at("07T11:59:00.001"));
  assert.match(click("稍后提醒")!, /2026-03-07 08:00.*已过期/);
  assert.equal(state().history[0].state.status, "已过期，未确认");
  assert.match(click("跳过")!, /跳过/);
  poll("07T12:12");
  assert.equal(messages.length, 1);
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

test("菜单与手输 /meds 都只向管理私聊返回查询结果和常用按钮", t => {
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
  const message = telegram.message({ ...reply, manager: true });
  assert.ok(message && message.reply_markup);
  assert.equal(message.text, reply.body);
  assert.deepEqual(message.reply_markup.inline_keyboard.flat().map(b => b.text), ["记录吃药", "7 天总结", "21 天总结", "历史"]);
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
  assert.equal(messages.length, 4);
  assert.match(telegram.accept(query)!.body, /09:00 · 未确认\n12:00 · 待确认\n下次提醒：2026-03-08 08:00/);
});

test("五个子命令只对管理私聊开放，不占菜单，旧写法仍能用，终端提前记录后，同名同刻另一项仍补发", t => {
  const { act, state, poll, messages, telegram, command, send } = setup(t);
  act("add", plan);
  act("add", { ...plan, dose: "两片" });
  for (const op of ["log", "backfill", "history", "edit", "undo"]) {
    const action = telegram.actions!.find(a => a.slash === "/meds " + op)!;
    assert.equal(action.menuCommand, undefined);
    assert.deepEqual(action.aliases, ["/meds_" + op]);
    assert.equal(action.scope, "manager");
    assert.equal(action.risk, op === "history" ? "read" : "write");
    assert.equal(telegram.accept({ ...query, text: action.slash, manager: false }), undefined);
    if (op !== "history") assert.match(send(action.slash), /用法.*计划编号/);
  }
  const id = state().plans[0].id.slice(0, 8);
  const slot = `${id} 2026-03-07 08:00`;
  assert.ok(send("/meds_history 2026-03-07").includes(slot));
  assert.match(command(`log ${slot}`), /已服用.*实际 2026-03-07 07:00/);
  assert.match(send(`/meds log ${slot}`), /未重复/);
  assert.match(send(`/meds_log ${slot}`), /未重复/);
  poll("07T08:40");
  assert.equal(messages.length, 1);
  assert.match(messages[0], /两片/);
  assert.deepEqual(telegram.scheduled("manager"), [1]);
  assert.match(send("/meds_history"), /已服 1 次/);
  poll("08T08:01");
  assert.equal(messages.length, 4);
  assert.match(messages[1], /状态确认 · 2026-03-07 08:00/);
});

test("跨午夜补记多年前的计划，按实际时间判定宽限，修改和撤销同步两端统计", t => {
  const { act, state, command, send } = setup(t);
  act("add", { ...plan, start: "2010-05-01", time: "23:30", every: 2, end: "2010-05-03" });
  const id = state().plans[0].id, slot = `${id} 2010-05-03 23:30`;
  const receipt = send(`/meds_backfill ${slot} 2010-05-04 00:30`);
  assert.match(receipt, /已服用.*实际 2010-05-04 00:30/);
  assert.doesNotMatch(receipt, /晚了/);
  assert.match(command(`edit ${slot} 2010-05-04 00:31`), /吃了，但晚了/);
  assert.match(send("/meds_history 2010-05-03"), /已服 1 次（其中晚吃 1 次） · 错过 0 次/);
  assert.match(send("/meds_history 2010-05-04"), /已服 0 次/);
  assert.match(send(`/meds_edit ${slot} 2010-05-03 23:40`), /已修改/);
  assert.match(command("history"), /已服 1 次（其中晚吃 0 次）/);
  assert.match(command(`undo ${slot}`), /已撤销/);
  assert.match(send("/meds_history"), /已服 0 次/);
  assert.match(send(`/meds_undo ${slot}`), /没有可撤销/);
});

test("旧版错过的历史补记后撤销恢复原状态，不动后来一次", t => {
  const old = { ...plan, id: "old", revision: 1 };
  const { state, command, send, poll, messages } = setup(t, {
    plans: [{ ...old, paused: false, next: "2026-03-08", end: "" }],
    history: [{ ...old, scheduled: "2026-03-07 08:00", updated: 0, state: { status: "错过" } }],
  });
  poll("08T08:00");
  const slot = `${state().plans[0].id} 2026-03-07 08:00`;
  assert.match(command("summary"), /漏服日期：无\n未确认日期：2026-03-07/);
  assert.match(command(`backfill ${slot} 2026-03-07 09:10`), /吃了，但晚了/);
  assert.match(command("history"), /已服 1 次（其中晚吃 1 次） · 错过 0 次/);
  assert.match(send(`/meds_undo ${slot}`), /已撤销/);
  assert.match(command("history"), /已服 0 次.*错过 0 次/);
  assert.deepEqual(state().history.map(e => e.state.status), ["待确认", "未确认"]);
  assert.equal(messages.length, 2);
});

test("记录后不发排队卡片，旧按钮不能改记录，终端积压消息只显示已服结果", t => {
  const { act, state, app, telegram, poll, send, messages, at } = setup(t);
  act("add", plan);
  poll("07T08:00");
  assert.deepEqual(telegram.scheduled("manager"), [1]);
  t.mock.timers.setTime(at("07T09:00:00.001"));
  const slot = `${state().plans[0].id} 2026-03-07 08:00`;
  assert.match(send(`/meds_log ${slot}`), /吃了，但晚了/);
  assert.match(send("/meds"), /08:00 · 已服用（吃了，但晚了）/);
  assert.equal(telegram.message({ kind: "done", body: "", job: 1, manager: true }), false);
  const view = app.mail!.card!({ app: "meds", kind: "done", id: 99, job_id: 1, body: messages[0], payload: null });
  assert.match(view.rows[0].text, /已服用/);
  assert.doesNotMatch(view.rows[0].text, /请勿自行补服/);
  assert.match(telegram.acceptCallback!({ ...query, data: "meds:1:later", callbackId: "1" })!.body, /已处理/);
  poll("07T09:11");
  assert.equal(messages.length, 1);
});

test("稍后提醒期间记录会停止重发，撤销只恢复该次原定推迟时间", t => {
  const { act, state, poll, card, messages, command, send } = setup(t);
  act("add", plan);
  poll("07T08:00");
  card()("稍后提醒");
  const slot = `${state().plans[0].id} 2026-03-07 08:00`;
  assert.match(command(`log ${slot}`), /已记录/);
  poll("07T08:11");
  assert.equal(messages.length, 1);
  assert.match(command(`undo ${slot}`), /已撤销/);
  poll("07T08:12");
  assert.equal(messages.length, 2);
  assert.match(send(`/meds_log ${slot} 2026-03-07 08:01`), /实际 2026-03-07 08:01/);
  assert.match(send("/meds"), /下次提醒：2026-03-08 08:00/);
});

test("提前记录后轮询已越过计划，撤销可恢复窗口内补发且只发一次", t => {
  const { act, state, poll, command, messages } = setup(t);
  act("add", plan);
  const slot = `${state().plans[0].id} 2026-03-07 08:00`;
  command(`log ${slot}`);
  poll("07T08:01");
  assert.deepEqual(messages, []);
  command(`undo ${slot}`);
  poll("07T08:02");
  poll("07T08:03");
  assert.equal(messages.length, 1);
  assert.match(messages[0], /补发提醒/);
});

test("旧版已服不猜实际时间，删除的计划仍能按历史修改与撤销", t => {
  const { command, send } = setup(t, { plans: [], history: [
    { ...plan, id: "old", revision: 1, scheduled: "2020-01-02 08:00", updated: 0, state: { status: "已服用" } },
  ] });
  assert.match(command("history"), /已服 1 次（其中晚吃 0 次）[\s\S]*实际时间未知/);
  assert.match(send("/meds_edit old 2020-01-02 08:00 2020-01-02 09:05"), /吃了，但晚了/);
  assert.match(command("undo old 2020-01-02 08:00"), /已撤销/);
  assert.match(command("history"), /已服 0 次[\s\S]*old 2020-01-02 08:00/);
});

test("拒绝含糊、周期以外、非法和未来时间，保留原计划", t => {
  const { act, state, command, poll, messages } = setup(t);
  act("add", { ...plan, start: "2026-03-01", every: 2 });
  const id = state().plans[0].id;
  for (const input of ["log", "log 甲 2026-03-07 08:00", `log ${id} 2026-03-06 08:00`,
    `log ${id} 2026-03-07 09:00`, `log ${id} 2026-03-07 08:00 2026-03-07 07:01`,
    `backfill ${id} 2026-03-05 08:00 2026-02-30 09:00`, `edit ${id} 2026-03-07 08:00 2026-03-07 06:59`]) {
    assert.doesNotMatch(command(input), /已记录|已补记|已修改/);
  }
  assert.deepEqual(state().history, []);
  poll("07T08:01");
  assert.equal(messages.length, 1);
});

test("按钮按原计划计算晚吃，不以补发时间为准，改正实际时间后今日状态也更新", t => {
  const { act, state, poll, card, send, command } = setup(t);
  act("add", plan);
  poll("07T09:15");
  assert.match(card()("已服用")!, /吃了，但晚了.*实际 2026-03-07 09:15/);
  assert.match(command("history"), /已服 1 次（其中晚吃 1 次）/);
  const slot = `${state().plans[0].id} 2026-03-07 08:00`;
  assert.match(send(`/meds_edit ${slot} 2026-03-07 09:00`), /已修改/);
  assert.doesNotMatch(send("/meds"), /晚了/);
  assert.match(command("history"), /已服 1 次（其中晚吃 0 次）/);
});

test("在线从实际首次提醒起每满一小时追加一次，耗尽后不再发，始终未确认", t => {
  const { app, act, messages, at, command, poll, card } = setup(t);
  act("add", plan);
  for (let i = 0; i <= 180; i++) {
    t.mock.timers.setTime(at("07T08:05:25") + i * 60_000);
    app.poll!();
    assert.equal(messages.length, 1 + Math.min(2, Math.floor(i / 60)));
    if (i % 60 === 0 && i <= 120) card();
  }
  assert.match(messages[2], /再次提醒.*2026-03-07 08:00/);
  poll("07T18:00");
  assert.equal(messages.length, 3);
  assert.match(command("summary"), /漏服日期：无\n未确认日期：2026-03-07/);
});

test("重启满两小时只询问，不接受旧催服消息，填写实际时间才记入，撤销后不重发", t => {
  const { act, poll, card, command, send, messages, telegram } = setup(t);
  act("add", plan);
  poll("07T08:00");
  poll("07T09:00");
  poll("07T10:00");
  poll("07T10:01");
  assert.equal(messages.length, 3);
  assert.match(messages[2], /状态确认/);
  assert.doesNotMatch(messages[2], /一片|用户填写|再次提醒/);
  assert.equal(telegram.message({ manager: true, kind: "done", job: 2, body: "" }), false);
  const click = card(true);
  const reply = click("已服用")!;
  assert.match(reply, /实际服药.*\n\/meds backfill/);
  assert.match(command("history"), /已服 0 次/);
  const fill = reply.split("\n")[1].replace("YYYY-MM-DD HH:mm", "2026-03-07 09:01");
  assert.match(send(fill), /吃了，但晚了.*实际 2026-03-07 09:01/);
  assert.match(click("跳过")!, /已处理/);
  assert.match(send(fill.split(" ").slice(0, 5).join(" ").replace("backfill", "undo")), /已撤销/);
  poll("07T12:00");
  assert.equal(messages.length, 3);
  assert.match(click("跳过")!, /跳过/);
  assert.match(command("summary"), /漏服日期：2026-03-07\n未确认日期：无/);
});

test("同一进程睡眠归来合并错过的提醒，补记、确认或跳过后停止", t => {
  const { app, act, at, state, messages, card, command } = setup(t);
  for (const name of ["甲", "乙", "丙", "丁"]) act("add", { ...plan, name });
  t.mock.timers.setTime(at("07T08:00"));
  app.poll!();
  t.mock.timers.setTime(at("07T09:01"));
  app.poll!();
  const telegram = app.telegram!;
  assert.deepEqual(telegram.scheduled("manager"), [5, 6, 7, 8]);
  for (const data of ["meds:5:skip", "meds:6:taken"]) telegram.acceptCallback!({ ...query, data, callbackId: "c" });
  command(`backfill ${state().plans[2].id} 2026-03-07 08:00 2026-03-07 08:10`);
  t.mock.timers.setTime(at("07T13:00"));
  app.poll!();
  assert.equal(messages.length, 9);
  assert.match(messages[8], /状态确认.*\n丁/);
  card(true)("跳过");
  assert.match(command("summary"), /甲\n连续服药 0 天[\s\S]*乙\n连续服药 1 天[\s\S]*丙\n连续服药 1 天/);
});

test("总结菜单和终端只读，按本地计划日及药名合并，旧记录、补记、修改和撤销即时重算", t => {
  const old = (day: string, status: string, name = "甲", time = "08:00") => ({
    ...plan, name, id: name + time, scheduled: `${day} ${time}`, revision: 1, updated: 0, state: { status },
  });
  const { telegram, send, command, records, messages } = setup(t, { plans: [], history: [
    old("2026-02-14", "跳过"), old("2026-02-15", "已服用"), old("2026-02-28", "已服用"),
    old("2026-03-01", "已服用"), old("2026-03-02", "跳过"), old("2026-03-03", "已服用"),
    old("2026-03-03", "已服用", "甲", "16:00"), old("2026-03-04", "已过期，未确认"),
    old("2026-03-05", "已服用"), old("2026-03-06", "错过", "乙"),
  ] });
  const action = telegram.actions!.find(a => a.slash === "/meds summary")!;
  assert.equal(action.menuCommand, undefined);
  assert.equal(action.scope, "manager");
  assert.equal(action.risk, "read");
  assert.equal(telegram.accept({ ...query, text: action.slash, manager: false }), undefined);
  const before = records.get("meds");
  assert.equal(send(action.slash), command("summary 7"));
  assert.equal(send("/meds_summary 21"), command("summary 21"));
  assert.match(command("summary 3"), /用法/);
  assert.match(command("summary"), /2026-03-01 至 2026-03-07\n\n甲\n连续服药 2 天\n晚吃日期：无\n漏服日期：2026-03-02\n未确认日期：2026-03-04\n\n乙\n连续服药 0 天\n晚吃日期：无\n漏服日期：无\n未确认日期：2026-03-06/);
  assert.equal(records.get("meds"), before);
  const slot = "甲08:00 2026-03-02 08:00";
  command(`backfill ${slot} 2026-03-02 09:01`);
  assert.match(command("summary"), /连续服药 4 天\n晚吃日期：2026-03-02\n漏服日期：无/);
  send(`/meds_edit ${slot} 2026-03-02 09:00`);
  assert.match(command("summary 21"), /2026-02-15 至 2026-03-07\n\n甲\n连续服药 6 天\n晚吃日期：无\n漏服日期：无/);
  command(`undo ${slot}`);
  assert.match(send(action.slash), /连续服药 2 天\n晚吃日期：无\n漏服日期：2026-03-02/);
  assert.deepEqual(messages, []);
});

test("旧待确认从旧提醒时间续算，跨午夜恢复只按原计划日询问一次", t => {
  const old = { ...plan, id: "old", revision: 1, time: "23:30" };
  const { at, poll, messages, card, command, send, telegram } = setup(t, {
    plans: [{ ...old, end: plan.start, paused: false, next: "2026-03-08" }],
    history: [{ ...old, scheduled: "2026-03-07 23:30", updated: Date.parse("2026-03-07T23:35"),
      state: { status: "待确认", job: 42, queued: true, expires: Date.parse("2026-03-08T01:30") } }],
  });
  poll("08T00:34");
  assert.deepEqual(messages, []);
  poll("08T00:35");
  assert.match(messages[0], /再次提醒/);
  t.mock.timers.setTime(at("08T01:30"));
  assert.deepEqual(telegram.scheduled("manager"), []);
  poll("08T01:31");
  poll("08T01:32");
  assert.equal(messages.length, 2);
  assert.match(messages[1], /状态确认 · 2026-03-07 23:30/);
  card(true)("已服用");
  assert.match(command("summary"), /未确认日期：2026-03-07/);
  send("/meds_backfill old 2026-03-07 23:30 2026-03-08 00:31");
  assert.match(command("summary"), /连续服药 1 天\n晚吃日期：2026-03-07\n漏服日期：无\n未确认日期：无/);
});

test("查询不代替调度，同名同日多次到点只算一天，未确认不抵消已知的漏服", t => {
  const { act, at, command, state, messages, poll, card } = setup(t);
  act("add", plan);
  act("add", { ...plan, time: "09:00" });
  act("add", { ...plan, time: "10:00" });
  t.mock.timers.setTime(at("07T08:00"));
  command(`log ${state().plans[0].id} 2026-03-07 08:00`);
  assert.match(command("summary"), /连续服药 1 天/);
  t.mock.timers.setTime(at("07T09:01"));
  assert.match(command("summary"), /连续服药 0 天[\s\S]*未确认日期：2026-03-07/);
  assert.deepEqual(messages, []);
  poll("07T09:01");
  card()("跳过");
  poll("07T10:01");
  assert.match(command("summary"), /连续服药 0 天\n晚吃日期：无\n漏服日期：2026-03-07\n未确认日期：2026-03-07/);
});

// 运行随应用交付的网页脚本。模拟宿主的 watch / act 刷新，按页面文字操作。
class Element {
  children: Element[] = [];
  text = "";
  value = "";
  hidden = false;
  title = "";
  onclick!: () => unknown;
  onsubmit!: (event: { preventDefault(): void }) => unknown;
  append(child: Element) { this.children.push(child); }
  focus() {}
  set textContent(value: string) { this.text = String(value); this.children = []; }
  get textContent(): string { return this.text + this.children.map(c => c.textContent).join(""); }
  find(text: string): Element | undefined {
    if (this.text === text) return this;
    for (const child of this.children) {
      const result = child.find(text);
      if (result) return result;
    }
  }
}

function dashboard({ web, act }: ReturnType<typeof setup>) {
  const nodes = new Map(Array.from(web.page.matchAll(/ id="([^"]+)"/g), m => [m[1], new Element()]));
  const el = (id: string) => nodes.get(id)!;
  Object.assign(el("editor"), { elements: { start: {} } });
  const script = web.page.split("<script>")[1].split("</script>")[0];
  let refresh: () => void;
  new Function("document", "window", "aoa", script)(
    { getElementById: el, createElement: () => new Element() }, { scrollTo() {} }, {
      watch(render: (state: unknown) => void) {
        refresh = () => render(web.snapshot());
        refresh();
      },
      act(action: string, id: string, args: object) {
        act(action, args, id);
        refresh();
        return true;
      },
    });
  return {
    el, text: (id: string) => el(id).textContent,
    click: (id: string, label: string) => el(id).find(label)!.onclick(),
    save: (day: string, time: string) => {
      el("actualDay").value = day;
      el("actualTime").value = time;
      return el("actual").onsubmit({ preventDefault() {} });
    },
  };
}

test("网页按时间排序，同刻多药不合并，记录、跳过、撤销立刻更新进度和统计", async t => {
  const h = setup(t);
  h.act("add", { ...plan, time: "15:00", name: "丙" });
  h.act("add", plan);
  h.act("add", { ...plan, name: "乙" });
  const { el, text, click } = dashboard(h);
  assert.equal(text("count"), "0 / 3 次");
  assert.equal(text("when"), "08:00");
  assert.match(text("nextDrugs"), /甲.*乙/);
  assert.match(text("timeline"), /08:00.*待服用.*甲.*08:00.*乙.*15:00.*丙/);
  click("timeline", "已服用");
  assert.equal(text("percent"), "33%");
  assert.doesNotMatch(text("nextDrugs"), /甲/);
  click("timeline", "跳过");
  assert.equal(text("when"), "15:00");
  assert.match(text("stats"), /最近 7 天.*乙.*漏服 1 天.*最近 21 天.*乙.*漏服 1 天/);
  assert.match(text("timeline"), /✓ 已服用.*× 漏服/);
  await el("revert").onclick();
  assert.equal(text("when"), "08:00");
  assert.doesNotMatch(text("stats"), /漏服 1 天/);
  el("go-logbook").onclick();
  assert.equal(el("home").hidden, true);
  assert.equal(el("logbook").hidden, false);
  click("history", "撤销服药");
  assert.equal(text("percent"), "0%");
  assert.deepEqual(h.state().history, []);
});

test("日历点选旧日期可跨午夜补记、修改及撤销，保留计划日并区分两个统计周期", async t => {
  const h = setup(t);
  h.act("add", { ...plan, start: "2026-02-20", time: "23:30", every: 2 });
  const { el, text, click, save } = dashboard(h);
  el("prev").onclick();
  el("calendar").children.find(b => b.title.startsWith("2026-02-28"))!.onclick();
  assert.equal(el("fill").hidden, false);
  assert.match(text("dayTitle"), /2026-02-28 · 1 项/);
  click("entries", "补记实际时间");
  await save("2026-03-01", "00:31");
  assert.match(text("entries"), /吃了但晚了.*实际 2026-03-01 00:31/);
  assert.match(text("stats"), /最近 7 天.*晚吃 0 天.*最近 21 天.*晚吃 1 天/);
  assert.ok(el("calendar").children.some(b => b.title === "2026-02-28 吃了但晚了"));
  click("entries", "修改时间");
  await save("2026-03-01", "00:30");
  assert.doesNotMatch(text("history"), /吃了但晚了/);
  await el("revert").onclick();
  assert.match(text("entries"), /吃了但晚了/);
  assert.match(h.command("summary 21"), /晚吃日期：2026-02-28/);
  click("entries", "撤销服药");
  assert.equal(text("history"), "暂无服药记录。");
});

test("网页未确认不算漏服，询问卡要求实际时间，旧页面不能覆盖新确认", async t => {
  const h = setup(t);
  h.act("add", plan);
  h.poll("07T10:00");
  const { text, click, el, save } = dashboard(h);
  assert.match(text("timeline"), /\? 未确认/);
  assert.match(text("stats"), /漏服 0 天 · 未确认 1 天/);
  const staleSkip = el("timeline").find("跳过")!;
  click("timeline", "已服用");
  assert.equal(el("actual").hidden, false);
  await assert.rejects(async () => save(plan.start, "10:01"), /晚于现在/);
  await save(plan.start, "09:01");
  assert.throws(() => staleSkip.onclick(), /记录已变化/);
  assert.match(text("timeline"), /吃了但晚了/);
  const slot = h.state().plans[0].id + " 2026-03-07 08:00";
  h.command(`edit ${slot} 2026-03-07 08:30`);
  await assert.rejects(async () => el("revert").onclick(), /数据已更新/);
  assert.match(h.command("history"), /实际 2026-03-07 08:30/);
});

test("网页突出跨日稍后提醒，跳过和撤销后沿用原提醒时刻，不计入次日进度", async t => {
  const h = setup(t);
  h.act("add", { ...plan, time: "23:55", every: 2 });
  h.poll("07T23:55");
  h.card()("稍后提醒");
  const view = dashboard(h);
  assert.equal(view.text("when"), "2026-03-08 00:05");
  view.click("timeline", "跳过");
  assert.equal(view.text("when"), "2026-03-09 23:55");
  await view.el("revert").onclick();
  h.poll("08T00:01");
  const tomorrow = dashboard(h);
  assert.equal(tomorrow.text("count"), "0 / 0 次");
  assert.equal(tomorrow.text("when"), "00:05");
  assert.match(tomorrow.text("nextDrugs"), /甲.*稍后提醒/);
  h.poll("08T00:05");
  assert.equal(h.messages.length, 2);
});

test("点按钮就能记录和看总结，只列今天没记录的，旧按钮和别人点的都不算", t => {
  const { act, telegram, poll, at, command, state } = setup(t);
  const tap = (data: string, manager = true) => telegram.acceptCallback!({ ...query, manager, data, callbackId: "1" });
  const choices = () => {
    const reply = tap("meds:log")!;
    const message = telegram.message({ ...reply, manager: true });
    return message && message.reply_markup ? message.reply_markup.inline_keyboard.flat() : [];
  };
  assert.match(tap("meds:log")!.body, /没有还没记录/);
  act("add", plan);
  act("add", { ...plan, name: "乙", time: "20:00" });
  act("add", { ...plan, name: "明天的", start: "2026-03-08" });
  assert.deepEqual(choices().map(b => b.text), ["08:00 甲 · 一片", "20:00 乙 · 一片"]);
  const [first, second] = choices().map(b => b.callback_data!);
  for (const data of [first, second]) assert.ok(Buffer.byteLength(data) <= 64, data);
  assert.equal(tap("meds:log", false), undefined);
  assert.equal(tap(first, false), undefined);

  poll("07T08:00");
  t.mock.timers.setTime(at("07T08:20"));
  assert.match(tap(first)!.body, /已记录 甲 · 计划 2026-03-07 08:00 · 已服用 · 实际 2026-03-07 08:20/);
  assert.match(tap(first)!.body, /未重复/);
  assert.deepEqual(choices().map(b => b.text), ["20:00 乙 · 一片"]);
  assert.equal(tap("meds:summary 7")!.body, command("summary 7"));
  assert.match(tap("meds:history")!.body, /已服 1 次/);

  t.mock.timers.setTime(at("08T07:00"));
  assert.match(tap(second)!.body, /之前的按钮/);
  assert.equal(state().history.filter(e => e.state.status === "已服用").length, 1);
});

test("checkBrief 只返回昨天的次数汇总，不含任何药名", t => {
  const { act, app, poll, at } = setup(t);
  assert.deepEqual(app.checkBrief!(), []);
  act("add", { ...plan, name: "虚构演示名甲", time: "08:00" });
  act("add", { ...plan, name: "虚构演示名乙", time: "20:00" });
  poll("07T08:00");
  poll("07T20:00");
  // Next day: yesterday's reminders are unconfirmed (or missed)
  t.mock.timers.setTime(at("08T08:00"));
  const lines = app.checkBrief!();
  assert.ok(lines.length > 0);
  const joined = lines.join("\n");
  assert.match(joined, /昨天有 2 次/);
  assert.doesNotMatch(joined, /虚构演示名|甲|乙|一片|注意事项/);
});
