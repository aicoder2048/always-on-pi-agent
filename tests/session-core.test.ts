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
  pendingSessions,
  type History,
  type Notice,
  type Run,
  type Runtime,
} from "../extensions/sessions/index.ts";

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
  cpSync("extensions/sessions", join(root, "sessions"), { recursive: true });
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { openSessionManager, pendingSessions } from "./sessions/index.ts";
    import { DatabaseSync } from "node:sqlite";
    import assert from "node:assert/strict";
    const db = new DatabaseSync(":memory:");
    assert.deepEqual(pendingSessions(db), []);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema").get().n, 0);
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
  assert.deepEqual(pendingSessions(db), [a, b]);
  assert.throws(() => sm.seen(b, first));
  sm.seen(a, last);
  sm.seen(a, first);
  assert.deepEqual(pendingSessions(db), [b]);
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
  assert.equal(notices.find((n) => n.eventId === held && n.type === "interrupted")?.sessionId, a);
  assert.deepEqual(
    runs.map((r) => r.text),
    ["hold", "other"],
  );
  await sm.close();
  const reopened = open();
  assert.equal(reopened.preview(a)[0].text, "hold");
  reopened.resolve(held);
  await setImmediate();
  assert.deepEqual(
    runs.map((r) => r.text),
    ["hold", "other", "next"],
  );
  await reopened.close();
});

test("完成标记优先，未知尝试暂停，不重放。文件截断或丢失时拒绝切换", async (t) => {
  const { db, files, sm, runs, open } = fixture(t);
  const a = sm.ensure("a", "甲");
  const b = sm.ensure("b", "乙");
  sm.select(b);
  const first = sm.accept(input(a, "a1"));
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
