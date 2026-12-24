import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { analyze, parseDay, parseTicker, type Analysis } from "../analysis.ts";
import { flatVerdict, reportText, watchLine } from "../report.ts";
import { add, closedDay, load, record, remove } from "../state.ts";
import { receiver, type Desk } from "../telegram.ts";
import { analysis } from "./fixture.ts";

function folder(t: TestContext) {
  const cwd = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "wildgoose-"));
  process.chdir(dir);
  t.after(() => {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  });
}

test("股票代码统一成大写，选项、空格和路径都拒绝", () => {
  assert.equal(parseTicker(" brk.b "), "BRK.B");
  assert.equal(parseTicker("^gspc"), "^GSPC");
  for (const bad of ["", "--csv", "-X", "A B", "../x", "英伟达", "A".repeat(16)]) assert.throws(() => parseTicker(bad), /代码不对/);
});

test("回放日期要真实存在，不能是未来", () => {
  const now = Date.parse("2026-12-23");
  assert.equal(parseDay("2024-02-29", now), "2024-02-29");
  for (const bad of ["2025-02-29", "2027-01-01", "昨天", "2024-2-1"]) assert.throws(() => parseDay(bad, now), /YYYY-MM-DD/);
});

test("脚本只收到核对过的参数", async (t) => {
  folder(t);
  let given: string[] = [];
  const run = async (args: string[]) => {
    given = args;
    return JSON.stringify({ analysis: analysis() });
  };
  await analyze({ ticker: "NVDA", asof: "2024-04-19" }, run, new AbortController().signal);
  assert.deepEqual(given, ["NVDA", "--json", "--builtin-tones", "--asof", "2024-04-19"]);
});

test("报告写明判断、价位和风险，止损只留条件", () => {
  const text = reportText(analysis("NVDA", { warning: "K 线未完成" }));
  for (const part of ["NVDA · 2026-12-22 收盘 100.00（+1.5%）", "⚠️ K 线未完成", "明显偏空", "空仓　不做", "止损　95.00（-5.0%），跌破就走\n", "离现价 +10.0%", "不是投资建议"])
    assert.ok(text.includes(part), part);
  assert.doesNotMatch(text, /出处说明|下次财报/);
});

test("空仓结论：盈亏比不够不做，条件齐了可以做，其余等", () => {
  const plan = analysis().trade_plan.flat;
  const entry = { price: 100, condition: "", rule: "P14" };
  assert.equal(flatVerdict(plan), "不做");
  assert.equal(flatVerdict({ ...plan, entry, rr_verdict: "不做" }), "不做");
  assert.equal(flatVerdict({ ...plan, entry, rr_verdict: "可做" }), "可以做");
  assert.equal(flatVerdict({ ...plan, entry: { ...entry, rule: "P11" }, rr_verdict: "可做" }), "等");
  assert.equal(flatVerdict({ ...plan, entry: { ...entry, rule: "P11", far: {} }, rr_verdict: "不做" }), "等");
});

test("自选股可增删，重复添加不出错", (t) => {
  folder(t);
  assert.match(add("AMD"), /已把/);
  assert.match(add("AMD"), /已在/);
  assert.ok(load().watchlist.includes("AMD"));
  assert.match(remove("AMD"), /移出/);
  assert.match(remove("AMD"), /不在/);
});

test("判断和上一个交易日不同才提示，同一天重看不丢对比", (t) => {
  folder(t);
  const bull = { ...analysis().lean, label: "偏多" as const };
  const day = (date: string, change: Partial<Analysis> = {}) => watchLine("NVDA", record("NVDA", analysis("NVDA", { date, ...change })));
  assert.doesNotMatch(day("2026-12-21"), /🔔/);
  assert.doesNotMatch(day("2026-12-22"), /🔔/);
  assert.match(day("2026-12-23", { lean: bull }), /🔔.*偏多.*\n.*明显偏空.*2026-12-22/);
  assert.match(day("2026-12-23", { lean: bull }), /🔔/);
  assert.match(day("2026-12-20"), /偏多/, "旧数据不覆盖新的");
});

test("收盘日按纽约时间算，跳过周末", () => {
  assert.equal(closedDay(Date.parse("2026-12-23T21:29:00Z")), "2026-12-22");
  assert.equal(closedDay(Date.parse("2026-12-23T21:30:00Z")), "2026-12-23");
  assert.equal(closedDay(Date.parse("2026-12-27T20:00:00Z")), "2026-12-25");
  assert.equal(closedDay(Date.parse("2026-07-01T20:30:00Z")), "2026-07-01", "夏令时");
});

test("Telegram 只听管理私聊，按钮数据不超长，自然说法不抢普通聊天", (t) => {
  folder(t);
  const asked: string[] = [];
  const desk: Desk = {
    jobs: { find: () => ({ kind: "analyze", text: '{"ticker":"NVDA"}', status: "done", error: null, body: "结论" }), daily: () => [7] },
    overview: () => "概况",
    command: (args) => (asked.push(args), { body: "收到", job: 7 }),
  };
  const app = receiver(desk);
  const from = { chat: "1", binding: "b", key: "k", manager: true };
  assert.equal(app.accept({ ...from, manager: false, text: "/wildgoose NVDA" }), undefined);
  assert.equal(app.accept({ ...from, text: "/wildgoosex" }), undefined);
  assert.equal(app.accept({ ...from, text: "/wildgoose NVDA" })!.job, 7);
  const press = (data: string, manager = true) => app.acceptCallback!({ ...from, manager, data, callbackId: "1", messageId: 5 });
  const buttons = ["home", "done"].flatMap((kind) => {
    const view = app.message({ kind, job: 7, body: "", manager: true });
    return view && view.reply_markup ? view.reply_markup.inline_keyboard.flat() : [];
  });
  assert.ok(buttons.length > 8);
  for (const { callback_data } of buttons) {
    assert.ok(Buffer.byteLength(callback_data!) <= 64);
    assert.ok(press(callback_data!), callback_data);
    assert.equal(press(callback_data!, false), undefined);
  }
  assert.deepEqual([...new Set(asked)].sort(), ["AAPL", "GOOGL", "NVDA", "TSLA", "all", "daily on", "remove NVDA"].sort());
  assert.equal(press("nav:news:home"), undefined);
  assert.deepEqual(app.scheduled("b"), [], "没开启就不推送");

  const said = (text: string) => app.actions!.flatMap(({ nlRules = [] }) => nlRules.map((rule) => rule.match(text)?.args)).find((args) => args !== undefined);
  assert.equal(said("看看自选股"), "");
  assert.equal(said("AMD 均线怎么样？"), "AMD");
  assert.equal(said("用双均线看看 TSLA"), "TSLA");
  assert.equal(said("看看 NVDA"), "NVDA");
  assert.equal(said("NVDA 趋势怎么样？"), "NVDA");
  for (const chat of ["看看 GPT", "AI 怎么样", "AI 趋势怎么样", "GDP 走势如何", "ETF 走势怎么样", "看看进度", "NVDA 是做什么的公司", "nvda"]) assert.equal(said(chat), undefined, chat);
});
