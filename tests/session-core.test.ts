import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  openSessionManager,
  type History,
  type Notice,
  type Run,
  type Runtime,
} from "../runtime/sessions/index.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "session-core-"));
  const db = new DatabaseSync(join(root, "test.db"));
  const files = new Map<string, History>();
  const runs: Run[] = [];
  const notices: Notice[] = [];
  const runtime: Runtime = {
    inspect(_, file) {
      return files.get(file.piId);
    },
    async run(req) {
      runs.push(req);
      const { sessionId, eventId, runId } = req;
      const piId = req.file?.piId ?? String(sessionId);
      if (!req.file) req.reserve({ piId, relativePath: piId });
      const h = files.get(piId) ?? ({ applied: [], completed: [], preview: [] } as History);
      files.set(piId, h);
      h.applied.push(...req.context.map((item) => item.eventId));
      h.preview.push({ eventId, role: "user", text: req.text });
      req.delta(req.text);
      const reply = { entryId: runId, text: "答 " + req.text };
      h.completed.push({ eventId, runId, sessionId, ...reply });
      h.preview.push({ eventId, role: "assistant", text: reply.text });
      return reply;
    },
  };
  function open() {
    const manager = openSessionManager({ root, db, runtime });
    manager.subscribe((n) => notices.push(n));
    return manager;
  }
  const sm = open();
  t.after(async () => {
    await sm.close();
    db.close();
    rmSync(root, { force: true, recursive: true });
  });
  return { root, db, files, runs, notices, runtime, open, sm };
}

const input = (id: number, text: string) => ({ id, text, key: text, kind: "input" as const });

test("核心复制到空目录后无需安装 Pi 或业务模块", (t) => {
  const { root } = fixture(t);
  cpSync("runtime/sessions", join(root, "sessions"), { recursive: true });
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { openSessionManager } from "./sessions/index.ts";
    import { DatabaseSync } from "node:sqlite";
    import assert from "node:assert/strict";
    const db = new DatabaseSync(":memory:");
    const sm = openSessionManager({db, root: ".", runtime: {}});
    const id = sm.ensure("topic", "测试");
    sm.select(id);
    assert.equal(sm.snapshot().selectedId, id);
    assert.ok(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all()
      .every(t => t.name.startsWith("sm_") || t.name === "sqlite_sequence"));
    await sm.close();
    db.close();
  `,
    ],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
});

test("事务回滚后不派发，引用幂等且隔离会话，按事件顺序注入上下文", async (t) => {
  const { db, sm, runs, open } = fixture(t);
  const a = sm.ensure("topic:1", "甲");
  const b = sm.ensure("topic:2", "乙");
  sm.select(b);
  assert.equal(sm.ensure("topic:1", "丙"), a);
  sm.bind("ticket:1", a);
  sm.bind("ticket:1", a);
  assert.throws(() => sm.bind("ticket:1", b));
  db.exec("BEGIN");
  sm.bind("ticket:2", b);
  sm.accept(input(b, "rollback"));
  db.exec("ROLLBACK");
  await setImmediate();
  assert.equal(runs.length, 0);
  assert.equal(sm.lookup("ticket:2"), undefined);
  const ctx = { id: sm.lookup("ticket:1")!, key: "c", kind: "context" as const, text: "资料" };
  sm.accept(ctx);
  await setImmediate();
  assert.equal(runs.length, 0);
  const first = sm.accept(input(a, "a1"));
  sm.accept(input(b, "b1"));
  sm.accept({ ...ctx, text: "补充", key: "d" });
  const last = sm.accept(input(a, "a2"));
  await setImmediate();
  assert.deepEqual(
    runs.map((r) => [r.sessionId, r.text, r.context.map((c) => c.text)]),
    [
      [a, "a1", ["资料"]],
      [b, "b1", []],
      [a, "a2", ["补充"]],
    ],
  );
  assert.equal(sm.accept(input(a, "a1")), first);
  assert.throws(() => sm.accept(input(b, "a1")));
  assert.throws(() => sm.accept({ ...ctx, text: "变更" }));
  assert.equal(sm.snapshot().selectedId, b);
  const unread = () => sm.snapshot().sessions.filter((s) => s.unread).map((s) => s.id).sort();
  assert.deepEqual(unread(), [a, b]);
  assert.throws(() => sm.seen(b, first));
  sm.seen(a, last);
  sm.seen(a, first);
  assert.deepEqual(unread(), [b]);
  await sm.close();
  const reopened = open();
  assert.equal(reopened.snapshot().selectedId, b);
  assert.deepEqual(
    reopened.preview(a).map((v) => v.text),
    ["a2", "答 a2"],
  );
  await reopened.close();
  assert.equal(runs.length, 3);
});

test("取消只影响对应尝试，迟到的增量无效，其他会话仍可继续", async (t) => {
  const { runtime, runs, notices, sm, open } = fixture(t);
  const a = sm.ensure("a", "甲");
  const b = sm.ensure("b", "乙");
  const normal = runtime.run;
  runtime.run = async (req) => {
    if (req.text !== "hold") return normal(req);
    runs.push(req);
    await new Promise((_, reject) => req.signal.addEventListener("abort", () => reject(req.signal.reason)));
    throw new Error();
  };
  const held = sm.accept(input(a, "hold"));
  await setImmediate();
  sm.accept(input(a, "next"));
  sm.accept(input(b, "other"));
  await setImmediate();
  assert.equal(runs.length, 1);
  sm.cancel("stale");
  assert.equal(runs[0].signal.aborted, false);
  sm.cancel(runs[0].runId);
  await setImmediate();
  runs[0].delta("迟到");
  assert.equal(
    notices.some((n) => n.text === "迟到"),
    false,
  );
  assert.equal(notices.find((n) => n.eventId === held && n.type === "stopped")?.sessionId, a);
  assert.deepEqual(
    runs.map((r) => r.text),
    ["hold", "next", "other"],
  );
  await sm.close();
  const reopened = open();
  assert.equal(reopened.snapshot().sessions.find((s) => s.id === a)?.interrupted, undefined);
  await reopened.close();
});

test("完成标记优先，未知尝试暂停，不重放。文件截断或丢失时拒绝切换", async (t) => {
  const { db, files, sm, runs, open } = fixture(t);
  const a = sm.ensure("a", "甲");
  const b = sm.ensure("b", "乙");
  sm.select(b);
  const first = sm.accept(input(a, "a1"));
  await setImmediate();
  const second = sm.accept(input(a, "a2"));
  const third = sm.accept(input(b, "b1"));
  await setImmediate();
  await sm.close();
  db.prepare("UPDATE sm_events SET status='running' WHERE id=? OR id=?").run(second, third);
  files.get(String(b))!.completed.length = 0;
  const recovered = open();
  assert.equal(recovered.snapshot().sessions.find((s) => s.id === a)?.unread, 2);
  assert.equal(recovered.snapshot().sessions.find((s) => s.id === b)?.interrupted, third);
  assert.equal(recovered.accept(input(a, "a1")), first);
  await setImmediate();
  assert.equal(runs.length, 3);
  const history = files.get(String(a))!;
  history.completed.pop();
  assert.throws(() => recovered.select(a));
  assert.equal(recovered.snapshot().selectedId, b);
  files.delete(String(a));
  assert.throws(() => recovered.preview(a));
  assert.equal(recovered.snapshot().sessions.find((s) => s.id === a)?.storage, "unavailable");
  await recovered.close();
});

test("关闭时等待清理，未领取输入留到重启", async (t) => {
  const { runtime, sm, open, runs } = fixture(t);
  const normal = runtime.run;
  let cleaned = false;
  runtime.run = async (req) => {
    await new Promise((done) => req.signal.addEventListener("abort", done));
    await setImmediate();
    cleaned = true;
    throw new Error("aborted");
  };
  sm.accept(input(sm.ensure("a", "甲"), "active"));
  sm.accept(input(sm.ensure("b", "乙"), "queued"));
  await setImmediate();
  await Promise.all([sm.close(), sm.close()]);
  assert.equal(cleaned, true);
  assert.throws(() => sm.accept(input(2, "closed")));
  runtime.run = normal;
  const reopened = open();
  await setImmediate();
  assert.deepEqual(
    runs.map((r) => r.text),
    ["queued"],
  );
  await reopened.close();
});

test("空队列检查与清理之间的新输入不会丢失", async (t) => {
  const { runs, sm } = fixture(t);
  const id = sm.ensure("a", "甲");
  await Promise.resolve();
  sm.accept(input(id, "微任务"));
  await setImmediate();
  assert.deepEqual(
    runs.map((r) => r.text),
    ["微任务"],
  );
});

test("已预留但未落盘的文件，确认中断后保留上下文并重新创建", async (t) => {
  const { runtime, sm, runs, open } = fixture(t);
  const id = sm.ensure("a", "甲");
  const normal = runtime.run;
  runtime.run = async (req) => {
    req.reserve({ piId: "lost", relativePath: "lost" });
    throw Object.assign(new Error("中断"), { name: "InterruptedError" });
  };
  sm.accept({ id, kind: "context", key: "old", text: "先前资料" });
  const held = sm.accept(input(id, "先前输入"));
  await setImmediate();
  sm.accept(input(id, "后来输入"));
  await setImmediate();
  await sm.close();
  runtime.run = normal;
  const reopened = open();
  await setImmediate();
  assert.equal(runs.length, 0);
  assert.deepEqual(
    reopened.preview(id).map((m) => m.text),
    ["先前资料", "先前输入"],
  );
  reopened.resolve(held);
  await setImmediate();
  assert.equal(runs[0].file, undefined);
  assert.equal(runs[0].context[0].text, "先前资料");
  assert.equal(reopened.snapshot().sessions[0].storage, "ready");
  await reopened.close();
});

test("连续 input 合并为一个批次，pending context 阻断合并，follower 可查 reply", async (t) => {
  const { db, sm, runs, notices } = fixture(t);
  const a = sm.ensure("batch:a", "批甲");
  const e1 = sm.accept({ id: a, key: "b1", kind: "input", text: "第一句", source: "user" });
  const e2 = sm.accept({ id: a, key: "b2", kind: "input", text: "第二句", source: "job" });
  const ctx = sm.accept({ id: a, key: "bc", kind: "context", text: "中间资料" });
  const e3 = sm.accept({ id: a, key: "b3", kind: "input", text: "第三句", source: "remote" });
  assert.equal(sm.accept({ id: a, key: "b2", kind: "input", text: "第二句", source: "job" }), e2);
  assert.throws(() => sm.accept({ id: a, key: "b2", kind: "input", text: "第二句", source: "user" }));
  await setImmediate();
  assert.equal(runs.length, 2);
  assert.deepEqual(runs[0].eventIds, [e1, e2]);
  assert.deepEqual(runs[0].messages, [
    { eventId: e1, text: "第一句", source: "user" },
    { eventId: e2, text: "第二句", source: "job" },
  ]);
  assert.equal(runs[0].eventId, e1);
  assert.deepEqual(runs[1].eventIds, [e3]);
  assert.deepEqual(
    runs[1].context.map((c) => c.eventId),
    [ctx],
  );
  const start = notices.find((n) => n.type === "start" && n.eventId === e1);
  const done = notices.find((n) => n.type === "completed" && n.eventId === e1);
  assert.deepEqual(start?.eventIds, [e1, e2]);
  assert.deepEqual(done?.eventIds, [e1, e2]);
  assert.equal(sm.reply(a, e1), sm.reply(a, e2));
  assert.equal(sm.reply(a, e2), "答 第一句\n第二句");
  const rows = db
    .prepare("SELECT id, status, run_id, batch_id, entry_id, source FROM sm_events WHERE id IN (?,?) ORDER BY id")
    .all(e1, e2) as { id: number; status: string; run_id: string | null; batch_id: string; entry_id: string; source: string }[];
  assert.equal(rows[0].status, "completed");
  assert.equal(rows[1].status, "completed");
  assert.equal(rows[0].run_id, runs[0].runId);
  assert.equal(rows[1].run_id, null);
  assert.equal(rows[0].batch_id, runs[0].runId);
  assert.equal(rows[1].batch_id, runs[0].runId);
  assert.equal(rows[0].entry_id, rows[1].entry_id);
  assert.equal(rows[1].source, "job");
});

test("批次中断恢复时按 leader 聚合 running 并一次 resolve 全部行", async (t) => {
  const { db, runtime, files, sm, runs, open } = fixture(t);
  const a = sm.ensure("batch:crash", "崩甲");
  const normal = runtime.run;
  runtime.run = async (req) => {
    runs.push(req);
    throw Object.assign(new Error("crash"), { name: "InterruptedError" });
  };
  const e1 = sm.accept({ id: a, key: "c1", kind: "input", text: "一" });
  const e2 = sm.accept({ id: a, key: "c2", kind: "input", text: "二" });
  const e3 = sm.accept({ id: a, key: "c3", kind: "input", text: "三" });
  await setImmediate();
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0].eventIds, [e1, e2, e3]);
  // 模拟崩在 running 状态且无完成标记
  db.prepare("UPDATE sm_events SET status='running' WHERE id IN (?,?,?)").run(e1, e2, e3);
  files.clear();
  await sm.close();
  runtime.run = normal;
  const reopened = open();
  await setImmediate();
  assert.equal(reopened.snapshot().sessions.find((s) => s.id === a)?.interrupted, e1);
  const states = db
    .prepare("SELECT status, payload FROM sm_events WHERE id IN (?,?,?) ORDER BY id")
    .all(e1, e2, e3) as { status: string; payload: string | null }[];
  assert.deepEqual(
    states.map((s) => s.status),
    ["interrupted", "interrupted", "interrupted"],
  );
  assert.deepEqual(
    states.map((s) => s.payload),
    ["一", "二", "三"],
  );
  reopened.resolve(e1);
  const resolved = db
    .prepare("SELECT status, payload FROM sm_events WHERE id IN (?,?,?) ORDER BY id")
    .all(e1, e2, e3) as { status: string; payload: string | null }[];
  assert.deepEqual(
    resolved.map((s) => [s.status, s.payload]),
    [
      ["resolved", null],
      ["resolved", null],
      ["resolved", null],
    ],
  );
  await reopened.close();
});

test("批次中断后 preview 返回全部中断消息，isFollower 区分 leader 和 follower", async (t) => {
  const { runtime, files, sm, open } = fixture(t);
  const a = sm.ensure("batch:preview", "预览甲");
  const normal = runtime.run;
  runtime.run = async () => {
    throw Object.assign(new Error("interrupted"), { name: "InterruptedError" });
  };
  const e1 = sm.accept({ id: a, key: "p1", kind: "input", text: "消息一", source: "user" });
  const e2 = sm.accept({ id: a, key: "p2", kind: "input", text: "消息二", source: "remote" });
  const e3 = sm.accept({ id: a, key: "p3", kind: "input", text: "消息三", source: "user" });
  await setImmediate();
  assert.equal(sm.isFollower(e1), false);
  assert.equal(sm.isFollower(e2), true);
  assert.equal(sm.isFollower(e3), true);
  assert.equal(sm.isFollower(99999), false);
  await sm.close();
  runtime.run = normal;
  const reopened = open();
  const shown = reopened.preview(a);
  assert.deepEqual(
    shown.map((m) => [m.eventId, m.role, m.text]),
    [
      [e1, "user", "消息一"],
      [e2, "user", "消息二"],
      [e3, "user", "消息三"],
    ],
  );
  // 若 history 已包含 leader 消息，不应重复出现
  const h = files.get(String(a));
  if (h) {
    h.preview.push({ eventId: e1, role: "user", text: "消息一" });
    const deduped = reopened.preview(a);
    assert.deepEqual(
      deduped.map((m) => m.eventId),
      [e1, e2, e3],
    );
  }
  await reopened.close();
});

test("已有 v1 表结构缺少 source 和 batch_id 时幂等升级", async (t) => {
  const { root, runtime } = fixture(t);
  const legacyDb = new DatabaseSync(join(root, "legacy.db"));
  t.after(() => legacyDb.close());
  legacyDb.exec(`
    CREATE TABLE sm_schema(version INTEGER PRIMARY KEY);
    INSERT INTO sm_schema VALUES (1);
    CREATE TABLE sm_sessions(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      last_seen_event_id INTEGER NOT NULL DEFAULT 0,
      pi_id TEXT UNIQUE, pi_file TEXT UNIQUE,
      storage_state TEXT NOT NULL DEFAULT 'draft'
        CHECK(storage_state IN ('draft','reserved','ready','unavailable'))
    );
    CREATE TABLE sm_selection(id INTEGER PRIMARY KEY CHECK(id=1), selected_id INTEGER REFERENCES sm_sessions(id));
    INSERT INTO sm_selection VALUES (1,NULL);
    CREATE TABLE sm_refs(ref TEXT PRIMARY KEY, session_id INTEGER NOT NULL REFERENCES sm_sessions(id));
    CREATE TABLE sm_events(
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER NOT NULL REFERENCES sm_sessions(id),
      source_key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, payload TEXT, digest TEXT NOT NULL,
      status TEXT NOT NULL, run_id TEXT UNIQUE, created_at INTEGER NOT NULL, error TEXT, entry_id TEXT,
      CHECK((kind='input' AND status IN ('queued','running','completed','interrupted','resolved','failed'))
        OR (kind='context' AND status IN ('pending','applied')))
    );
  `);
  const sm = openSessionManager({ db: legacyDb, root, runtime });
  t.after(() => sm.close());
  const cols = new Set(
    (legacyDb.prepare("SELECT name FROM pragma_table_info('sm_events')").all() as { name: string }[]).map(
      (c) => c.name,
    ),
  );
  assert.equal(cols.has("source"), true);
  assert.equal(cols.has("batch_id"), true);
  const tables = new Set(
    (
      legacyDb.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all() as {
        name: string;
      }[]
    ).map((t) => t.name),
  );
  assert.equal(tables.has("sm_wakes"), true);
  assert.deepEqual(sm.wakes(), []);
});

test("sm_wakes 记录完成、失败、取消、崩溃恢复（endedAt=null）与混合来源批次", async (t) => {
  const { db, runtime, files, sm, open } = fixture(t);
  const a = sm.ensure("wake:a", "醒睡甲");
  const normal = runtime.run;

  // 1. 混合来源批次完成
  sm.accept({ id: a, key: "w1", kind: "input", text: "一", source: "remote" });
  sm.accept({ id: a, key: "w2", kind: "input", text: "二", source: "job" });
  sm.accept({ id: a, key: "w3", kind: "input", text: "三", source: "remote" });
  await setImmediate();

  // 2. 运行失败
  runtime.run = async () => {
    throw new Error("boom");
  };
  sm.accept({ id: a, key: "w4", kind: "input", text: "会失败", source: "user" });
  await setImmediate();

  // 3. 用户取消（正常中断，有 endedAt）
  let cancelRunId = "";
  runtime.run = async (req) => {
    cancelRunId = req.runId;
    await new Promise((_, reject) => req.signal.addEventListener("abort", () => reject(req.signal.reason)));
    throw new Error();
  };
  const held = sm.accept({ id: a, key: "w5", kind: "input", text: "会取消", source: "timer" });
  await setImmediate();
  assert.equal(sm.wakes(1)[0].outcome, "running");
  assert.equal(sm.wakes(1)[0].endedAt, null);
  sm.cancel(cancelRunId);
  await setImmediate();
  assert.equal(held > 0, true);

  // 4. 崩溃遗留 running → 重启恢复为 interrupted 且 endedAt 为 null
  runtime.run = normal;
  const e6 = sm.accept({ id: a, key: "w6", kind: "input", text: "崩溃", source: "system" });
  await setImmediate();
  const row6 = db.prepare("SELECT run_id FROM sm_events WHERE id=?").get(e6) as { run_id: string };
  db.prepare("UPDATE sm_events SET status='running' WHERE id=?").run(e6);
  db.prepare("UPDATE sm_wakes SET outcome='running', ended_at=NULL WHERE run_id=?").run(row6.run_id);
  files.clear();
  await sm.close();

  const reopened = open();
  const list = reopened.wakes(10);
  assert.equal(list.length, 4);
  // 最新在前
  assert.equal(list[0].outcome, "interrupted");
  assert.equal(list[0].endedAt, null);
  assert.deepEqual(list[0].sources, ["system"]);
  assert.equal(list[0].count, 1);

  assert.equal(list[1].outcome, "stopped");
  assert.notEqual(list[1].endedAt, null);
  assert.deepEqual(list[1].sources, ["timer"]);

  assert.equal(list[2].outcome, "failed");
  assert.notEqual(list[2].endedAt, null);
  assert.deepEqual(list[2].sources, ["user"]);

  assert.equal(list[3].outcome, "completed");
  assert.notEqual(list[3].endedAt, null);
  assert.deepEqual(list[3].sources, ["remote", "job"]);
  assert.equal(list[3].count, 3);
  assert.equal(list[3].sessionId, a);

  // limit 生效
  assert.equal(reopened.wakes(2).length, 2);
  await reopened.close();
});

test("S1: 未调工具时用户停止结算为 stopped 且不暂停，调过工具或崩溃仍暂停，旧 sm_wakes/sm_events 幂等升级", async (t) => {
  const { db, runtime, files, notices, sm, open } = fixture(t);
  const a = sm.ensure("s1:notool", "无工具停止");
  const normal = runtime.run;

  let stopRunId = "";
  runtime.run = async (req) => {
    if (req.text === "cancel-no-tool\ncancel-no-tool-2" || req.text === "cancel-no-tool") {
      stopRunId = req.runId;
      await new Promise((_, reject) => req.signal.addEventListener("abort", () => reject(req.signal.reason)));
      throw new Error();
    }
    return normal(req);
  };
  const e1 = sm.accept({ id: a, key: "s1-1", kind: "input", text: "cancel-no-tool", source: "user" });
  const e2 = sm.accept({ id: a, key: "s1-2", kind: "input", text: "cancel-no-tool-2", source: "user" });
  await setImmediate();
  sm.cancel(stopRunId);
  await setImmediate();

  // 会话不应暂停
  assert.equal(sm.snapshot().sessions.find((s) => s.id === a)?.interrupted, undefined);
  assert.equal(notices.find((n) => n.eventId === e1)?.type, "start");
  assert.equal(notices.findLast((n) => n.eventId === e1)?.type, "stopped");
  const rows = db.prepare("SELECT status, payload FROM sm_events WHERE id IN (?,?) ORDER BY id").all(e1, e2) as {
    status: string;
    payload: string | null;
  }[];
  assert.deepEqual(
    rows.map((r) => [r.status, r.payload]),
    [
      ["stopped", null],
      ["stopped", null],
    ],
  );
  const wake1 = sm.wakes(1)[0];
  assert.equal(wake1.outcome, "stopped");
  assert.notEqual(wake1.endedAt, null);

  // 后续消息正常继续
  const e3 = sm.accept({ id: a, key: "s1-3", kind: "input", text: "继续聊", source: "user" });
  await setImmediate();
  assert.equal(sm.reply(a, e3), "答 继续聊");

  // 调过工具（history.toolUsedRuns 包含 runId）后停止 → 仍暂停
  const b = sm.ensure("s1:tool", "有工具停止");
  runtime.run = async (req) => {
    stopRunId = req.runId;
    const piId = req.file?.piId ?? String(req.sessionId);
    if (!req.file) req.reserve({ piId, relativePath: piId });
    const h = files.get(piId) ?? ({ applied: [], completed: [], preview: [], toolUsedRuns: [] } as History);
    files.set(piId, h);
    h.toolUsedRuns = [...(h.toolUsedRuns ?? []), req.runId];
    await new Promise((_, reject) => req.signal.addEventListener("abort", () => reject(req.signal.reason)));
    throw new Error();
  };
  const bt = sm.accept({ id: b, key: "s1-t", kind: "input", text: "tool-run", source: "user" });
  await setImmediate();
  sm.cancel(stopRunId);
  await setImmediate();
  assert.equal(sm.snapshot().sessions.find((s) => s.id === b)?.interrupted, bt);
  assert.equal(sm.wakes(1)[0].outcome, "interrupted");

  // 重启后 stopped 状态仍保留，a 会话不暂停，b 会话仍暂停
  await sm.close();
  runtime.run = normal;
  const reopened = open();
  assert.equal(reopened.snapshot().sessions.find((s) => s.id === a)?.interrupted, undefined);
  assert.equal(reopened.snapshot().sessions.find((s) => s.id === b)?.interrupted, bt);
  assert.equal(reopened.wakes(10).find((w) => w.sessionId === a && w.outcome === "stopped")?.endedAt != null, true);
  await reopened.close();
});

test("S1: 旧版 sm_events 与 sm_wakes 表缺少 stopped CHECK 时幂等升级并保留全部记录", async (t) => {
  const { root, runtime } = fixture(t);
  const legacyDb = new DatabaseSync(join(root, "legacy-s1.db"));
  t.after(() => legacyDb.close());
  legacyDb.exec(`
    CREATE TABLE sm_schema(version INTEGER PRIMARY KEY);
    INSERT INTO sm_schema VALUES (1);
    CREATE TABLE sm_sessions(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      last_seen_event_id INTEGER NOT NULL DEFAULT 0,
      pi_id TEXT UNIQUE, pi_file TEXT UNIQUE,
      storage_state TEXT NOT NULL DEFAULT 'draft'
        CHECK(storage_state IN ('draft','reserved','ready','unavailable'))
    );
    CREATE TABLE sm_selection(id INTEGER PRIMARY KEY CHECK(id=1), selected_id INTEGER REFERENCES sm_sessions(id));
    INSERT INTO sm_selection VALUES (1,NULL);
    CREATE TABLE sm_refs(ref TEXT PRIMARY KEY, session_id INTEGER NOT NULL REFERENCES sm_sessions(id));
    CREATE TABLE sm_events(
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER NOT NULL REFERENCES sm_sessions(id),
      source_key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, payload TEXT, digest TEXT NOT NULL,
      status TEXT NOT NULL, run_id TEXT UNIQUE, created_at INTEGER NOT NULL, error TEXT, entry_id TEXT,
      source TEXT NOT NULL DEFAULT 'user', batch_id TEXT,
      CHECK((kind='input' AND status IN ('queued','running','completed','interrupted','resolved','failed'))
        OR (kind='context' AND status IN ('pending','applied')))
    );
    CREATE TABLE sm_wakes(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT UNIQUE NOT NULL,
      session_id INTEGER NOT NULL,
      sources TEXT NOT NULL,
      count INTEGER NOT NULL,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      outcome TEXT NOT NULL CHECK(outcome IN ('running','completed','failed','interrupted'))
    );
    INSERT INTO sm_sessions(title,kind,created_at,updated_at) VALUES ('旧会话','chat',1,1);
    INSERT INTO sm_events(session_id,source_key,kind,payload,digest,status,run_id,created_at,source)
      VALUES (1,'old-k','input','旧消息','d1','completed','r-old',1,'user');
    INSERT INTO sm_wakes(run_id,session_id,sources,count,started_at,ended_at,outcome)
      VALUES ('r-old',1,'["user"]',1,1,2,'completed');
  `);
  const sm = openSessionManager({ db: legacyDb, root, runtime });
  t.after(() => sm.close());
  assert.equal(sm.wakes().length, 1);
  assert.equal(sm.wakes()[0].runId, "r-old");
  assert.equal(
    (legacyDb.prepare("SELECT payload FROM sm_events WHERE source_key='old-k'").get() as { payload: string }).payload,
    "旧消息",
  );
  // 升级后允许写入 stopped
  const id = sm.ensure("new", "新");
  const e = sm.accept({ id, key: "k-stop", kind: "input", text: "stop" });
  legacyDb.prepare("UPDATE sm_events SET status='stopped' WHERE id=?").run(e);
  legacyDb
    .prepare(
      "INSERT INTO sm_wakes(run_id,session_id,sources,count,started_at,ended_at,outcome) VALUES ('r-stop',1,'[\"user\"]',1,10,11,'stopped')",
    )
    .run();
  assert.equal(sm.wakes(1)[0].outcome, "stopped");
});

test("S1: close() 中途退出中止未调工具的运行时仍结算为 interrupted 并保留 payload", async (t) => {
  const { db, runtime, sm, open } = fixture(t);
  const a = sm.ensure("s1:close", "退出中断");
  const normal = runtime.run;
  let started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  runtime.run = async (req) => {
    started();
    await new Promise((_, reject) => req.signal.addEventListener("abort", () => reject(req.signal.reason)));
    throw new Error();
  };
  const e = sm.accept({ id: a, key: "s1-close-1", kind: "input", text: "退出前消息", source: "user" });
  await ready;
  await sm.close();

  const row = db.prepare("SELECT status, payload FROM sm_events WHERE id=?").get(e) as {
    status: string;
    payload: string | null;
  };
  assert.equal(row.status, "interrupted");
  assert.equal(row.payload, "退出前消息");

  runtime.run = normal;
  const reopened = open();
  assert.equal(reopened.snapshot().sessions.find((s) => s.id === a)?.interrupted, e);
  assert.equal(reopened.wakes(1)[0].outcome, "interrupted");
  assert.deepEqual(
    reopened.preview(a).map((m) => [m.eventId, m.text]),
    [[e, "退出前消息"]],
  );
  await reopened.close();
});

test("T1: 用户主动停止设置 stop_notice（含已排队/有工具/连续停止/重启），正常完成后清除，close/崩溃/失败不设置，不破坏批次", async (t) => {
  const { db, runtime, files, sm, runs, open } = fixture(t);
  const a = sm.ensure("t1:a", "停止提示甲");
  const normal = runtime.run;

  // 1. 先排队两条消息，第一条主动停止后，第二条（停止前已排队）应收到 stoppedNotice
  let cancelRunId = "";
  runtime.run = async (req) => {
    runs.push(req);
    if (req.text === "stop-me") {
      cancelRunId = req.runId;
      await new Promise((_, reject) => req.signal.addEventListener("abort", () => reject(req.signal.reason)));
      throw new Error();
    }
    return normal(req);
  };
  sm.accept({ id: a, key: "t1-1", kind: "input", text: "stop-me", source: "user" });
  await setImmediate();
  sm.accept({ id: a, key: "t1-2", kind: "input", text: "已排队消息", source: "user" });
  sm.cancel(cancelRunId);
  await setImmediate();
  const afterQueued = runs.find((r) => r.text === "已排队消息");
  assert.equal(afterQueued?.stoppedNotice, true);
  // 正常完成后应清除，下一条不应再带 stoppedNotice
  sm.accept({ id: a, key: "t1-3", kind: "input", text: "正常下一条", source: "user" });
  await setImmediate();
  assert.equal(runs.find((r) => r.text === "正常下一条")?.stoppedNotice, undefined);

  // 2. 连续两次停止只保留一次提示；两条快速消息仍合并为 1 批；失败不清除 stop_notice；重启不丢失
  let stopCount = 0;
  runtime.run = async (req) => {
    runs.push(req);
    if (req.text === "s1" || req.text === "s2") {
      stopCount++;
      cancelRunId = req.runId;
      await new Promise((_, reject) => req.signal.addEventListener("abort", () => reject(req.signal.reason)));
      throw new Error();
    }
    if (req.text === "fail-after-stop") {
      throw new Error("boom");
    }
    return normal(req);
  };
  sm.accept({ id: a, key: "t1-s1", kind: "input", text: "s1", source: "user" });
  await setImmediate();
  sm.cancel(cancelRunId);
  await setImmediate();
  sm.accept({ id: a, key: "t1-s2", kind: "input", text: "s2", source: "user" });
  await setImmediate();
  sm.cancel(cancelRunId);
  await setImmediate();
  assert.equal(stopCount, 2);

  // 失败不应清除 stop_notice
  sm.accept({ id: a, key: "t1-fail", kind: "input", text: "fail-after-stop", source: "user" });
  await setImmediate();
  assert.equal(runs.at(-1)?.stoppedNotice, true);

  // 重启后 stop_notice 仍在，且两条快速消息仍合并为 1 批
  await sm.close();
  runtime.run = normal;
  const reopened = open();
  const rBefore = runs.length;
  reopened.accept({ id: a, key: "t1-b1", kind: "input", text: "批一", source: "user" });
  reopened.accept({ id: a, key: "t1-b2", kind: "input", text: "批二", source: "user" });
  await setImmediate();
  assert.equal(runs.length, rBefore + 1);
  assert.deepEqual(runs.at(-1)?.messages?.map((m) => m.text), ["批一", "批二"]);
  assert.equal(runs.at(-1)?.stoppedNotice, true);

  // 3. 调过工具后停止 (interrupted) → resolve() → 下一条也应收到 stoppedNotice
  const b = reopened.ensure("t1:b", "工具停止乙");
  runtime.run = async (req) => {
    runs.push(req);
    if (req.text === "tool-stop") {
      cancelRunId = req.runId;
      const piId = req.file?.piId ?? String(req.sessionId);
      if (!req.file) req.reserve({ piId, relativePath: piId });
      const h = files.get(piId) ?? ({ applied: [], completed: [], preview: [], toolUsedRuns: [] } as History);
      files.set(piId, h);
      h.toolUsedRuns = [...(h.toolUsedRuns ?? []), req.runId];
      await new Promise((_, reject) => req.signal.addEventListener("abort", () => reject(req.signal.reason)));
      throw new Error();
    }
    return normal(req);
  };
  const bt = reopened.accept({ id: b, key: "t1-bt", kind: "input", text: "tool-stop", source: "user" });
  await setImmediate();
  reopened.cancel(cancelRunId);
  await setImmediate();
  reopened.resolve(bt);
  reopened.accept({ id: b, key: "t1-bn", kind: "input", text: "恢复后新消息", source: "user" });
  await setImmediate();
  assert.equal(runs.find((r) => r.text === "恢复后新消息")?.stoppedNotice, true);

  // 4. close() 中途退出不设置 stop_notice
  const c = reopened.ensure("t1:c", "退出丙");
  let cStarted!: () => void;
  const cReady = new Promise<void>((r) => {
    cStarted = r;
  });
  runtime.run = async (req) => {
    runs.push(req);
    if (req.text === "close-me") {
      cStarted();
      await new Promise((_, reject) => req.signal.addEventListener("abort", () => reject(req.signal.reason)));
      throw new Error();
    }
    return normal(req);
  };
  const ce = reopened.accept({ id: c, key: "t1-c1", kind: "input", text: "close-me", source: "user" });
  await cReady;
  await reopened.close();
  assert.equal(
    (db.prepare("SELECT stop_notice FROM sm_sessions WHERE id=?").get(c) as { stop_notice: number }).stop_notice,
    0,
  );
  runtime.run = normal;
  const reopened2 = open();
  reopened2.resolve(ce);
  reopened2.accept({ id: c, key: "t1-c2", kind: "input", text: "退出后新消息", source: "user" });
  await setImmediate();
  assert.equal(runs.find((r) => r.text === "退出后新消息")?.stoppedNotice, undefined);
  await reopened2.close();
});

test("T1: 旧版 sm_sessions 表缺少 stop_notice 列时幂等升级", async (t) => {
  const { root, runtime } = fixture(t);
  const legacyDb = new DatabaseSync(join(root, "legacy-t1.db"));
  t.after(() => legacyDb.close());
  legacyDb.exec(`
    CREATE TABLE sm_schema(version INTEGER PRIMARY KEY);
    INSERT INTO sm_schema VALUES (1);
    CREATE TABLE sm_sessions(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      last_seen_event_id INTEGER NOT NULL DEFAULT 0,
      pi_id TEXT UNIQUE, pi_file TEXT UNIQUE,
      storage_state TEXT NOT NULL DEFAULT 'draft'
        CHECK(storage_state IN ('draft','reserved','ready','unavailable'))
    );
    CREATE TABLE sm_selection(id INTEGER PRIMARY KEY CHECK(id=1), selected_id INTEGER REFERENCES sm_sessions(id));
    INSERT INTO sm_selection VALUES (1,NULL);
    CREATE TABLE sm_refs(ref TEXT PRIMARY KEY, session_id INTEGER NOT NULL REFERENCES sm_sessions(id));
    CREATE TABLE sm_events(
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER NOT NULL REFERENCES sm_sessions(id),
      source_key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, payload TEXT, digest TEXT NOT NULL,
      status TEXT NOT NULL, run_id TEXT UNIQUE, created_at INTEGER NOT NULL, error TEXT, entry_id TEXT,
      source TEXT NOT NULL DEFAULT 'user', batch_id TEXT,
      CHECK((kind='input' AND status IN ('queued','running','completed','interrupted','resolved','failed','stopped'))
        OR (kind='context' AND status IN ('pending','applied')))
    );
    INSERT INTO sm_sessions(title,kind,created_at,updated_at) VALUES ('旧会话','chat',1,1);
  `);
  const sm = openSessionManager({ db: legacyDb, root, runtime });
  t.after(() => sm.close());
  const row = legacyDb.prepare("SELECT stop_notice FROM sm_sessions WHERE id=1").get() as {
    stop_notice: number;
  };
  assert.equal(row.stop_notice, 0);
});

test("D: sm_wakes 增加 note 列并幂等升级，noteWake() 写入备注且 wakes() 可读取", async (t) => {
  const { root, runtime } = fixture(t);
  const legacyDb = new DatabaseSync(join(root, "legacy-d-note.db"));
  t.after(() => legacyDb.close());
  legacyDb.exec(`
    CREATE TABLE sm_schema(version INTEGER PRIMARY KEY);
    INSERT INTO sm_schema VALUES (1);
    CREATE TABLE sm_sessions(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      last_seen_event_id INTEGER NOT NULL DEFAULT 0,
      pi_id TEXT UNIQUE, pi_file TEXT UNIQUE,
      storage_state TEXT NOT NULL DEFAULT 'draft'
        CHECK(storage_state IN ('draft','reserved','ready','unavailable')),
      stop_notice INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE sm_selection(id INTEGER PRIMARY KEY CHECK(id=1), selected_id INTEGER REFERENCES sm_sessions(id));
    INSERT INTO sm_selection VALUES (1,NULL);
    CREATE TABLE sm_refs(ref TEXT PRIMARY KEY, session_id INTEGER NOT NULL REFERENCES sm_sessions(id));
    CREATE TABLE sm_events(
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER NOT NULL REFERENCES sm_sessions(id),
      source_key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, payload TEXT, digest TEXT NOT NULL,
      status TEXT NOT NULL, run_id TEXT UNIQUE, created_at INTEGER NOT NULL, error TEXT, entry_id TEXT,
      source TEXT NOT NULL DEFAULT 'user', batch_id TEXT,
      CHECK((kind='input' AND status IN ('queued','running','completed','interrupted','resolved','failed','stopped'))
        OR (kind='context' AND status IN ('pending','applied')))
    );
    CREATE TABLE sm_wakes(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT UNIQUE NOT NULL,
      session_id INTEGER NOT NULL,
      sources TEXT NOT NULL,
      count INTEGER NOT NULL,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      outcome TEXT NOT NULL CHECK(outcome IN ('running','completed','failed','interrupted','stopped'))
    );
    INSERT INTO sm_wakes(run_id,session_id,sources,count,started_at,ended_at,outcome)
      VALUES ('r-legacy',1,'["timer"]',1,100,200,'completed');
  `);
  const sm = openSessionManager({ db: legacyDb, root, runtime });
  t.after(() => sm.close());
  assert.equal(sm.wakes().length, 1);
  assert.equal(sm.wakes()[0].runId, "r-legacy");
  assert.equal(sm.wakes()[0].note, null);

  sm.noteWake("r-legacy", "看过了，没事");
  assert.equal(sm.wakes()[0].note, "看过了，没事");
});

test("hasRunnableQueued 忽略已暂停与不可用会话的排队消息，仅在有可领取输入时返回 true", async (t) => {
  const { db, runtime, files, sm } = fixture(t);
  assert.equal(sm.hasRunnableQueued(), false);

  // 1. 已暂停会话里有排队输入 → false
  const paused = sm.ensure("hq:paused", "暂停会话");
  const p1 = sm.accept({ id: paused, key: "hq-p1", kind: "input", text: "一", source: "user" });
  const p2 = sm.accept({ id: paused, key: "hq-p2", kind: "input", text: "二", source: "user" });
  // 直接将 p1 标为 interrupted，p2 保持 queued
  db.prepare("UPDATE sm_events SET status='interrupted' WHERE id=?").run(p1);
  db.prepare("UPDATE sm_events SET status='queued' WHERE id=?").run(p2);
  assert.equal(sm.snapshot().queued >= 1, true);
  assert.equal(sm.hasRunnableQueued(), false);

  // 2. 不可用会话里有排队输入 → false
  const broken = sm.ensure("hq:broken", "不可用会话");
  const b1 = sm.accept({ id: broken, key: "hq-b1", kind: "input", text: "损坏前", source: "user" });
  await setImmediate();
  files.delete(String(broken));
  db.prepare("UPDATE sm_sessions SET storage_state='unavailable' WHERE id=?").run(broken);
  db.prepare("UPDATE sm_events SET status='queued' WHERE id=?").run(b1);
  assert.equal(sm.hasRunnableQueued(), false);

  // 3. 正常会话里有排队输入 → true（直接插入一条 queued，避免立即被消费）
  const ok = sm.ensure("hq:ok", "正常会话");
  db.prepare(
    "INSERT INTO sm_events(session_id,source_key,kind,payload,digest,status,created_at,source) VALUES (?,?,?,?,?,?,?,?)",
  ).run(ok, "hq-ok-1", "input", "可执行", "d-hq", "queued", Date.now(), "user");
  assert.equal(sm.hasRunnableQueued(), true);
});

/** 领取排队消息时抛错，直到 `broken` 变回 false。 */
function failingClaims(t: TestContext) {
  const f = fixture(t);
  const errors = t.mock.method(console, "error", () => {});
  const state = { broken: true, tries: 0 };
  f.db.function("maybe_fail", () => {
    state.tries++;
    if (state.broken) throw new Error("领取失败");
    return 0;
  });
  f.db.exec(
    "CREATE TEMP TRIGGER fail_claim BEFORE UPDATE ON sm_events WHEN NEW.status='running' BEGIN SELECT maybe_fail(); END",
  );
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const id = f.sm.ensure("topic", "测试");
  return { ...f, id, state, errors };
}

test("领取失败后自动重试，间隔逐次加长，恢复后只运行一次", async (t) => {
  const { sm, id, runs, state, errors } = failingClaims(t);
  sm.accept(input(id, "你好"));
  await setImmediate();
  assert.equal(state.tries, 1);
  for (const wait of [500, 1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
    const before: number = state.tries;
    t.mock.timers.tick(wait - 1);
    await setImmediate();
    assert.equal(state.tries, before, `${wait} 毫秒前不重试`);
    t.mock.timers.tick(1);
    await setImmediate();
    assert.equal(state.tries, before + 1);
  }
  assert.equal(errors.mock.callCount(), 1);
  state.broken = false;
  t.mock.timers.tick(30000);
  await setImmediate();
  assert.deepEqual(runs.map((r) => r.text), ["你好"]);
  t.mock.timers.tick(60000);
  await setImmediate();
  assert.equal(runs.length, 1);

  state.broken = true;
  sm.accept(input(id, "再来"));
  await setImmediate();
  state.broken = false;
  t.mock.timers.tick(500);
  await setImmediate();
  assert.equal(runs.length, 2, "成功后间隔重新从 500 毫秒算起");
});

test("等待重试时有新消息会立即再试", async (t) => {
  const { sm, id, runs, state } = failingClaims(t);
  sm.accept(input(id, "一"));
  await setImmediate();
  state.broken = false;
  sm.accept(input(id, "二"));
  await setImmediate();
  assert.equal(runs.length, 1);
  assert.match(runs[0].text, /一[\s\S]*二/);
});

test("等待重试时关闭，之后不再领取", async (t) => {
  const { sm, id, state } = failingClaims(t);
  sm.accept(input(id, "你好"));
  await setImmediate();
  await sm.close();
  t.mock.timers.tick(60000);
  await setImmediate();
  assert.equal(state.tries, 1);
});

test("带图输入重启后仍有原附件，同键不能调换图片，前后纯文字仍可各自合并", async (t) => {
  const { sm, open, runs } = fixture(t);
  const id = sm.ensure("topic:1", "甲");
  const image = { type: "image" as const, data: "Bwk=", mimeType: "image/png" as const };
  sm.accept(input(id, "一"));
  sm.accept(input(id, "二"));
  const message = { ...input(id, "看图"), images: [image] };
  const event = sm.accept(message);
  assert.equal(sm.accept(message), event);
  assert.throws(() => sm.accept({ ...message, images: [{ ...image, data: "CA==" }] }));
  sm.accept(input(id, "四"));
  sm.accept(input(id, "五"));
  await sm.close();
  assert.equal(runs.length, 0);
  const restarted = open();
  await setImmediate();
  assert.deepEqual(runs.map(({ text, images }) => [text, images?.map(i => i.data)]), [
    ["一\n二", undefined], ["看图", ["Bwk="]], ["四\n五", undefined],
  ]);
  await restarted.close();
});
