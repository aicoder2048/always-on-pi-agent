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

test("模式分别保存闲聊规则和间隔，暂停时改频率不会恢复或移动复习时间", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  initialize(db, "minute");
  const timer = (id: string) => db.prepare("SELECT * FROM timers WHERE id=?").get(id)!;
  const review = timer("review");
  const command = (args: string) => timerCard(db, "minute", "chat " + args);
  command("pause");
  command("every 5m");
  const paused = timer("smalltalk");
  assert.equal(paused.every_ms, 300_000);
  assert.equal(paused.paused, 1);
  command("relaxed");
  assert.deepEqual(timer("smalltalk"), paused);
  assert.match(String(command("now")), /暂停/);
  command("resume");
  const resumed = timer("smalltalk");
  assert.ok(Number(resumed.due) > Date.now() + 299_000);
  initialize(db, "minute");
  assert.deepEqual(timer("smalltalk"), resumed);
  assert.deepEqual(timer("review"), review);

  initialize(db, "day");
  assert.equal(timer("smalltalk").every_ms, 7_200_000);
  const card = timerCard(db, "day", "chat");
  assert.ok(typeof card === "object" && card.rows.some((row) => row.text.includes("严格")));
  timerCard(db, "day", "chat every 24h");
  assert.equal(timer("smalltalk").every_ms, 86_400_000);
  initialize(db, "minute");
  assert.equal(timer("smalltalk").every_ms, 300_000);
  const restored = command("");
  assert.ok(typeof restored === "object" && restored.rows.some((row) => row.text.includes("宽松")));
  command("every default");
  assert.equal(timer("smalltalk").every_ms, 120_000);
  initialize(db, "day");
  assert.equal(timer("smalltalk").every_ms, 86_400_000);
});

test("闲聊间隔只接受 1 分钟到 24 小时的整数，输入有误不改变原计划", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  initialize(db, "day");
  const chat = () => db.prepare("SELECT * FROM timers WHERE id='smalltalk'").get()!;
  timerCard(db, "day", "chat every 1m");
  const before = chat();
  assert.equal(before.every_ms, 60_000);
  for (const value of ["", "-1m", "0m", "5", "30s", "1.5h", "25h", "1441m", "2h extra", "default 1m"]) {
    assert.match(String(timerCard(db, "day", "chat every " + value)), /1 分钟到 24 小时/);
    assert.deepEqual(chat(), before);
  }
  initialize(db, "day");
  assert.deepEqual(chat(), before);
});
