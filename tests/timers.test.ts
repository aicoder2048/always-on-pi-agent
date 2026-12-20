import assert from "node:assert/strict";
import { test } from "node:test";
import { CombinedAutocompleteProvider } from "@earendil-works/pi-tui";
import { openDb } from "../extensions/db.ts";
import { initialize } from "../extensions/loop.ts";
import { heartbeatCard, origin } from "../extensions/dashboard.ts";
import { completeTimer, timerCard, timerState } from "../extensions/timers.ts";

test("Timer 的两种任务独立暂停与恢复，心跳快照同步显示闲聊状态", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  initialize(db, "minute");
  const now = Date.now();
  db.prepare("INSERT INTO heartbeat VALUES ('main', 42, '待命', '', ?, 3, ?)").run(now, now);
  const chat = () => heartbeatCard(db).rows.find((row) => row.label === "主动闲聊")!.text;
  assert.match(chat(), /每 2 分钟.*下次.*timer chat/);
  timerCard(db, "minute", "chat pause");
  assert.match(chat(), /已暂停/);
  assert.equal(timerState(db, "review").paused, false);
  timerCard(db, "minute", "pause");
  timerCard(db, "minute", "chat resume");
  assert.match(chat(), /下次/);
  assert.equal(timerState(db, "review").paused, true);
  assert.equal(typeof timerCard(db, "minute", "chat stop"), "string");
  assert.equal(timerState(db, "smalltalk").paused, false);
  initialize(db, "day");
  assert.match(chat(), /每 2 小时/);
  assert.match(origin("smalltalk", "timer"), /定时器.*主动闲聊/);
});

test("Pi 用 Tab 补全 /timer chat 和暂停、恢复子命令", async (t) => {
  const provider = new CombinedAutocompleteProvider(
    [{ name: "timer", getArgumentCompletions: completeTimer }],
    process.cwd(),
  );
  async function apply(line: string) {
    const result = await provider.getSuggestions([line], 0, line.length, { signal: t.signal });
    assert.ok(result);
    return provider.applyCompletion([line], 0, line.length, result.items[0], result.prefix).lines[0];
  }
  assert.equal(await apply("/timer c"), "/timer chat ");
  assert.equal(await apply("/timer chat p"), "/timer chat pause");
  assert.equal(await apply("/timer chat r"), "/timer chat resume");
  assert.equal(await apply("/timer r"), "/timer resume");
});
