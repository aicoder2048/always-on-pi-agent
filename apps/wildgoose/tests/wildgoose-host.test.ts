import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { workspace } from "../../../tests/host-fixture.ts";
import { closedDay } from "../state.ts";
import { analysis } from "./fixture.ts";

/** 完整宿主。只把 `uv` 换成按代码返回固定行情的脚本。 */
function setup(t: TestContext, state?: object) {
  const c = workspace(t, { AOA_WORDS: "off", AOA_WILDGOOSE: "on", AOA_TELEGRAM: "on", TELEGRAM_BOT_TOKEN: "123:stub" });
  for (const ticker of ["NVDA", "TSLA"]) writeFileSync(ticker + ".json", JSON.stringify({ analysis: analysis(ticker) }));
  writeFileSync("uv", '#!/bin/sh\nif [ -f "$5.json" ]; then exec /bin/cat "$5.json"; fi\necho "Traceback" >&2; echo "取不到 $5 的行情" >&2; exit 1\n', { mode: 0o700 });
  writeFileSync("context/channels.json", JSON.stringify({ telegram: { chatIds: ["7"], notify: true } }));
  mkdirSync("context/apps/wildgoose", { recursive: true });
  if (state) writeFileSync("context/apps/wildgoose/state.json", JSON.stringify(state));
  return c;
}
/** 首次连接只记水位，之后的消息才处理。 */
async function connected(c: ReturnType<typeof setup>) {
  await c.until(() => assert.ok(c.polled() > 0));
}

test("菜单里有归雁，发代码先收到回执，再收到结论，只送一次", async (t) => {
  const c = setup(t);
  await c.boot();
  await connected(c);
  await c.until(() => assert.ok(c.menus.at(-1)?.includes("wildgoose")));
  c.telegram(1, "/wildgoose nvda");
  await c.until(() => assert.ok(c.sent.some((text) => text.includes("NVDA · 2026-12-22 收盘"))));
  assert.match(c.sent[0], /正在看 NVDA/);
  for (let i = 0; i < 5; i++) await c.until(() => {});
  assert.equal(c.sent.length, 2);
});

test("点按钮也能看，取不到行情时说明原因，代码不对不派任务", async (t) => {
  const c = setup(t);
  await c.boot();
  await connected(c);
  c.updates.push({
    update_id: 1,
    callback_query: { id: "q", data: "wildgoose:look:TSLA", from: { id: 7, is_bot: false }, message: { message_id: 9, chat: { id: 7, type: "private" } } },
  } as { update_id: number });
  await c.until(() => assert.ok(c.sent.some((text) => text.includes("TSLA · 2026-12-22 收盘"))));
  c.telegram(2, "/wildgoose ZZZZ");
  await c.until(() => assert.ok(c.sent.some((text) => /ZZZZ 没看成\n取不到 ZZZZ 的行情/.test(text))));
  const jobs = c.count("inbox");
  c.telegram(3, "/wildgoose --csv");
  await c.until(() => assert.ok(c.sent.some((text) => text.includes("股票代码不对"))));
  assert.equal(c.count("inbox"), jobs);
});

test("开启后，新的收盘日自动播报一次，一只失败不影响其他，重启不重复", async (t) => {
  const c = setup(t, { watchlist: ["NVDA", "ZZZZ"], daily: true, lastDaily: "2020-01-01", seen: {} });
  const first = await c.boot();
  const reports = () => c.sent.filter((text) => text.includes("🪿 自选股 · 数据到 2026-12-22"));
  await c.until(() => assert.equal(reports().length, 1));
  assert.match(reports()[0], /第一次看/);
  assert.match(reports()[0], /NVDA 100\.00 · 明显偏空.*❌ ZZZZ 没看成/s);
  assert.equal(JSON.parse(readFileSync("context/apps/wildgoose/state.json", "utf8")).lastDaily, closedDay(Date.now()));
  await first.close();
  await c.boot();
  for (let i = 0; i < 8; i++) await c.until(() => {});
  assert.equal(reports().length, 1);
});

test("终端命令和聊天工具用同一份分析", async (t) => {
  const c = setup(t);
  const h = await c.boot();
  assert.match(await h.command("wildgoose"), /归雁 · 自选股 4 只/);
  assert.match(await h.command("wildgoose", "add AMD"), /已把 AMD 加入自选股/);
  assert.match(await h.command("wildgoose", "daily on"), /从下一次收盘开始/);
  assert.match(await h.command("wildgoose", "NVDA"), /任务 #\d+/);
  await connected(c);
  c.replies.push({ tool: "wildgoose_analyze", args: { ticker: "NVDA" } }, "反弹是减仓机会。");
  c.telegram(1, "英伟达现在能加仓吗");
  await c.until(() => assert.ok(c.sent.some((text) => text.includes("反弹是减仓机会。"))));
  assert.match(JSON.stringify(c.requests.at(-1)!.messages), /NVDA · 2026-12-22 收盘/);
});

test("没有 uv 时只停用归雁，并说明原因", async (t) => {
  const c = setup(t);
  chmodSync("uv", 0o600);
  const h = await c.boot();
  assert.equal(h.down(), false);
  assert.match(await h.command("wildgoose"), /缺少命令 uv/);
});
