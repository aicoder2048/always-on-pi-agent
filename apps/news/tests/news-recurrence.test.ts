import assert from "node:assert/strict";
import test from "node:test";
import { parseRule } from "../recurrence.ts";

const at = (time: string) => new Date(time).getTime();

test("按星期和时刻排序去重，存储后的规则可重读", () => {
  for (const [input, key] of [
    ["FRI, mon,wed,MON 17:00, 08:05,17:00", "mon,wed,fri 08:05,17:00"],
    ["tue,wed,thu,fri,mon 08:00", "weekdays 08:00"],
    ["sun,sat 08:00-17:00 60m", "weekends 08:00-17:00 1h"],
    ["every 120m", "every 2h"],
  ]) {
    const rule = parseRule(input)!;
    assert.equal(rule.key, key);
    assert.equal(parseRule(rule.key)?.label, rule.label);
  }
});

test("一天内多次执行保留时分配对，周五过后跳至周一", () => {
  const work = parseRule("weekdays 08:15,08:45,17:00")!;
  assert.equal(work.next(at("2026-12-18T08:15")), at("2026-12-18T08:45"));
  assert.equal(work.next(at("2026-12-18T08:45:00.005")), at("2026-12-18T17:00"));
  assert.equal(work.next(at("2026-12-18T17:00")), at("2026-12-21T08:15"));
  assert.equal(parseRule("weekends 10:00")!.next(at("2026-12-18T17:00")), at("2026-12-19T10:00"));
  assert.equal(parseRule("mon,wed,fri 08:00")!.next(at("2026-12-21T08:00")), at("2026-12-23T08:00"));
});

test("时段从起点开始递增，整点含终点共十次，步长不整除不越界", () => {
  const rule = parseRule("daily 08:00-17:00 1h")!;
  let due = at("2026-12-18T07:59:59.999");
  for (let hour = 8; hour <= 17; hour++) {
    due = rule.next(due);
    assert.equal(due, new Date(2026, 11, 18, hour).getTime());
  }
  assert.equal(rule.next(due), at("2026-12-19T08:00"));
  const half = parseRule("weekdays 08:15-17:00 30m")!;
  assert.equal(half.next(at("2026-12-18T08:45")), at("2026-12-18T09:15"));
  assert.equal(half.next(at("2026-12-18T16:45")), at("2026-12-21T08:15"));
});

test("固定间隔保留秒与毫秒", () => {
  const rule = parseRule("every 2h")!;
  assert.equal(rule.everyMs, 7_200_000);
  assert.equal(rule.next(42), 7_200_042);
});

test("本地时间跨夏令时不漂移，跳过缺失小时，秋季回拨不重复", (t) => {
  const previous = process.env.TZ;
  process.env.TZ = "America/Los_Angeles";
  t.after(() => {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  });
  const morning = parseRule("daily 08:00")!;
  assert.equal(morning.next(at("2026-03-07T08:00-08:00")), at("2026-03-08T08:00-07:00"));
  const spring = parseRule("daily 02:30,03:15")!;
  assert.equal(spring.next(at("2026-03-08T00:00-08:00")), at("2026-03-08T03:15-07:00"));
  const autumn = parseRule("daily 01:30")!;
  assert.equal(autumn.next(at("2026-11-01T00:30-07:00")), at("2026-11-01T01:30-07:00"));
  for (const time of ["01:30-07:00", "01:05-08:00"]) {
    assert.equal(autumn.next(at("2026-11-01T" + time)), at("2026-11-02T01:30-08:00"));
  }
});

test("无效星期、时间、间隔和额外参数都被拒绝", () => {
  for (const input of [
    "",
    "daily",
    "mon,bad 08:00",
    "weekdays,sun 08:00",
    "daily 24:00",
    "daily 08:60",
    "daily 8:00",
    "daily 08:00,",
    "daily 08:00 extra",
    "daily 08:00-17:00",
    "daily 08:00-17:00 0m",
    "daily 17:00-08:00 1h",
    "daily 01:00-02:00 30m garbage",
    "every 0m",
    "every -1h",
    "every 1.5h",
    "every 1000000000000000000000h",
    "every 2h 1m",
  ])
    assert.equal(parseRule(input), undefined, input);
});
