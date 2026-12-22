import assert from "node:assert/strict";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { renderCard, type Palette } from "../channels/tui/cards.ts";
import { heartbeatCard } from "../runtime/heartbeat.ts";
import { openWordsDb as openDb } from "../apps/words/database/words-db.ts";


test("心跳快照只读，超过 12 秒才超时", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const beat = new Date(2026, 11, 19, 17, 2, 1).getTime();
  db.prepare("INSERT INTO heartbeat VALUES ('main', 42, '答题中', '', ?, 21, ?)").run(beat, beat - 63_000);
  db.exec("PRAGMA query_only = ON");
  const card = heartbeatCard(db, beat + 2000);
  const text = card.rows.map((row) => row.text).join("\n");
  assert.match(card.badge!, /快照.*17:02:03/);
  assert.match(text, /心跳正常.*答题中.*PID 42/);
  assert.match(text, /17:02:01.*2 秒前/);
  assert.match(text, /21 次.*1 分 5 秒/);
  assert.match(text, /每 3 秒.*SQLite/);
  assert.match(text, /超过 12 秒/);
  assert.match(text, /不调用模型/);
  assert.match(heartbeatCard(db, beat + 12_000).rows[0].text, /答题中/);
  assert.match(heartbeatCard(db, beat + 12_001).rows[0].text, /心跳超时.*晕倒了/);
});

test("无记录和已退出都不显示活跃心跳", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  assert.match(heartbeatCard(db).rows[0].text, /暂无记录/);
  db.exec("INSERT INTO heartbeat VALUES ('main', NULL, '已退出', '', 1000, 3, 0)");
  const card = heartbeatCard(db, 20000);
  assert.match(card.rows[0].text, /已退出/);
  assert.doesNotMatch(JSON.stringify(card), /晕倒|已运行|PID/);
});

test("首次心跳前不把启动时间当成心跳，宽窄屏表格都对齐", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  db.exec("INSERT INTO heartbeat VALUES ('main', 42, '启动中', '', 1000, 0, 1000)");
  const card = heartbeatCard(db, 1500);
  const theme: Palette = { appearance: "dark", style: (text) => text, bold: (text) => text };
  for (const width of [36, 80, 113, 114, 138, 180]) {
    const lines = renderCard(card, theme, width);
    assert.ok(lines.every((line) => visibleWidth(line) === width - 2));
    const divider = lines.find((line) => line.includes("┬"))!;
    const columns = (text: string, joint: string) => text.split(joint).map(visibleWidth);
    const widths = columns(divider.slice(3, -1), "┬");
    const rows = lines.slice(
      lines.indexOf(divider) + 1,
      lines.findIndex((line) => line.includes("┴")),
    );
    assert.equal(widths.length, width >= 114 ? 4 : 2);
    assert.ok(rows.length >= (width >= 114 ? 3 : 6));
    for (const line of rows) assert.deepEqual(columns(line.slice(3, -1), "│"), widths);
    if (width >= 114) assert.match(rows[0], /当前状态.*活性检测/);
    assert.match(lines.join(""), /等待首次心跳/);
  }
});
