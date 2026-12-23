import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  fauxAssistantMessage,
  fauxProvider,
  getCurrentTools,
  InMemoryCredentialStore,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { ModelRuntime, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readMemory } from "../core/memory.ts";
import { openDb } from "../runtime/db.ts";
import { getRoute, installRoutes, resolveRemoteSession } from "../runtime/routing.ts";
import { formatWakeLine, openSessionHost, wakesCard, type AppSessions } from "../runtime/session-host.ts";
import { openSessionManager } from "../runtime/sessions/index.ts";
import { TelegramActionRegistry } from "../runtime/telegram-actions.ts";
import { createTelegramRouter } from "../runtime/telegram-router.ts";

async function setupHost(
  t: TestContext,
  opts: { remoteIdleMs?: number; memoryTools?: boolean; now?: () => number } = {},
) {
  const cwd = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "aoa-routing-"));
  cpSync("core/prompts", join(dir, "core/prompts"), { recursive: true });
  process.chdir(dir);

  const db = openDb(":memory:");

  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
  });
  const faux = fauxProvider({ tokenSize: { min: 1, max: 1 } });
  modelRuntime.registerNativeProvider(faux.provider);

  const requests: TranscriptContext[] = [];
  const notifications: string[] = [];
  const display: string[] = [];
  let appSessions: AppSessions | undefined;

  const host = await openSessionHost({
    db,
    modelRuntime,
    remoteIdleMs: opts.remoteIdleMs,
    memoryTools: opts.memoryTools,
    now: opts.now,
    ctx: {
      model: faux.getModel(),
      ui: {
        notify(msg: string) {
          notifications.push(msg);
        },
        setWidget() {},
      },
    } as unknown as ExtensionContext,
    pi: { getThinkingLevel: () => "off" } as ExtensionAPI,
    show(item) {
      display.push(JSON.stringify(item));
    },
    paint() {},
    busy: () => false,
    open(sessions) {
      appSessions = sessions("test-app");
      return [];
    },
  });

  t.after(async () => {
    await host.close();
    db.close();
    process.chdir(cwd);
    rmSync(dir, { recursive: true });
  });

  function responses(...replies: ReturnType<typeof fauxAssistantMessage>[]) {
    faux.setResponses(
      replies.map((reply) => (ctx) => {
        requests.push(ctx);
        return reply;
      }),
    );
  }

  async function idle() {
    for (let i = 0; i < 500 && host.activity().busy; i++) await delay(10);
    assert.equal(host.activity().busy, false);
  }

  return { db, host, appSessions: appSessions!, requests, notifications, display, responses, idle };
}

test("resolveRemoteSession: first uses remote:<binding>, resumes by default across 2 hours, splits only on forceNew or explicit idleMs", (t) => {
  const cwd = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "aoa-routes-unit-"));
  process.chdir(dir);
  const db = openDb(":memory:");
  const sm = openSessionManager({
    db,
    root: join(dir, "sessions"),
    runtime: {
      inspect: () => undefined,
      run: async () => ({ entryId: "e1", text: "ok" }),
    },
  });
  installRoutes(db);
  t.after(async () => {
    await sm.close();
    db.close();
    process.chdir(cwd);
    rmSync(dir, { recursive: true });
  });

  const binding = "telegram:bot1:42";
  const twoHours = 2 * 60 * 60 * 1000;
  const s1 = resolveRemoteSession(sm, db, binding, { now: 100 });
  assert.equal(sm.lookup("remote:" + binding), s1);
  assert.deepEqual(getRoute(db, "remote:" + binding), { sessionId: s1, updatedAt: 100 });

  // Default (no idleMs): resumes same session even 2 hours later
  const s2 = resolveRemoteSession(sm, db, binding, { now: 100 + twoHours });
  assert.equal(s2, s1);
  assert.deepEqual(getRoute(db, "remote:" + binding), { sessionId: s1, updatedAt: 100 + twoHours });

  // Explicit forceNew splits into a fresh remote session
  const s3 = resolveRemoteSession(sm, db, binding, {
    now: 200 + twoHours,
    forceNew: true,
    title: "新话题",
  });
  assert.notEqual(s3, s1);
  assert.equal(db.prepare("SELECT title FROM sm_sessions WHERE id=?").get(s3)?.title, "新话题");
  assert.deepEqual(getRoute(db, "remote:" + binding), { sessionId: s3, updatedAt: 200 + twoHours });

  const s3Row = db
    .prepare("SELECT r.ref, s.kind FROM sm_sessions s JOIN sm_refs r ON r.session_id=s.id WHERE s.id=?")
    .get(s3)!;
  assert.match(String(s3Row.ref), /^remote:telegram:bot1:42:[a-f0-9]{8}$/);
  assert.equal(s3Row.kind, "remote");

  // Explicit finite idleMs still splits when caller opts in
  const s4 = resolveRemoteSession(sm, db, binding, {
    idleMs: 1000,
    now: 200 + twoHours + 2000,
  });
  assert.notEqual(s4, s3);
  assert.deepEqual(getRoute(db, "remote:" + binding), { sessionId: s4, updatedAt: 200 + twoHours + 2000 });
});

test("Telegram /bot new creates a new remote topic and routes subsequent messages there; top-level /new is not a command", async (t) => {
  let clock = 10_000;
  const c = await setupHost(t, { now: () => clock });
  c.responses(fauxAssistantMessage("旧回复"), fauxAssistantMessage("新回复"));

  const router = createTelegramRouter({
    db: c.db,
    registry: new TelegramActionRegistry(),
    appReceivers: new Map(),
    coreExecute: () => undefined,
    openTask: () => ({ app: "core", managed: true, kind: "reply", job: null, body: "none" }),
    chat: c.host.remote,
    now: () => clock,
  });

  const binding = "telegram:b1:99";
  const first = router.accept({ binding, chat: "99", manager: true, key: "k1", text: "第一条" })!;
  assert.equal(first.kind, "ack");
  await c.idle();
  const s1 = Number(
    c.db.prepare("SELECT session_id FROM sm_events WHERE id=?").get(first.job!)!.session_id,
  );
  assert.equal(
    c.db.prepare("SELECT ref FROM sm_refs WHERE session_id=?").get(s1)?.ref,
    "remote:" + binding,
  );

  // Top-level /new is no longer a topic command
  const oldCmd = router.accept({ binding, chat: "99", manager: true, key: "k-old", text: "/new 旧命令" })!;
  assert.equal(oldCmd.kind, "reply");
  assert.match(oldCmd.body, /不认识/);

  clock += 2 * 60 * 60 * 1000;
  // Non-manager /bot new should NOT create a topic
  const denied = router.accept({ binding, chat: "99", manager: false, key: "k2", text: "/bot new 偷偷建" });
  assert.equal(denied, undefined);

  // Manager /bot new creates a new topic and returns confirmation
  const created = router.accept({ binding, chat: "99", manager: true, key: "k3", text: "/bot new 学习计划" })!;
  assert.equal(created.kind, "reply");
  assert.match(created.body, /已开启新话题 #\d+.*学习计划/);

  // Subsequent message routes to the new topic
  const second = router.accept({ binding, chat: "99", manager: true, key: "k4", text: "第二条" })!;
  assert.equal(second.kind, "ack");
  await c.idle();
  const s2 = Number(
    c.db.prepare("SELECT session_id FROM sm_events WHERE id=?").get(second.job!)!.session_id,
  );
  assert.notEqual(s2, s1);
  assert.equal(c.db.prepare("SELECT title FROM sm_sessions WHERE id=?").get(s2)?.title, "学习计划");
  assert.equal(c.host.remote.result(second.job!), "新回复");
});

test("batched remote.submit messages produce exactly 1 reply (followers suppressed)", async (t) => {
  const c = await setupHost(t);
  c.responses(fauxAssistantMessage("合并后的唯一回复"));

  const binding = "telegram:b1:batch";
  const e1 = c.host.remote.submit(binding, "b1", "第一句");
  const e2 = c.host.remote.submit(binding, "b2", "第二句");
  const e3 = c.host.remote.submit(binding, "b3", "第三句");
  await c.idle();

  assert.equal(c.requests.length, 1);
  const results = [e1, e2, e3].map((id) => ({
    id,
    finished: c.host.remote.finished(id),
    result: c.host.remote.result(id),
  }));
  assert.ok(results.every((r) => r.finished));
  const nonEmpty = results.filter((r) => r.result !== undefined);
  assert.equal(nonEmpty.length, 1);
  assert.equal(nonEmpty[0].result, "合并后的唯一回复");
  assert.equal(nonEmpty[0].id, e1);
  assert.equal(c.host.remote.result(e2), undefined);
  assert.equal(c.host.remote.result(e3), undefined);
});

test("sessions.wake enqueues job/timer events without changing selected(), deduplicates by key, and records reported.md", async (t) => {
  const c = await setupHost(t);
  c.host.thread("new 本地话题");
  const localSelected = c.db.prepare("SELECT selected_id AS id FROM sm_selection").get()?.id;
  assert.ok(localSelected);

  c.responses(fauxAssistantMessage("后台任务已总结"), fauxAssistantMessage("定时器已处理"));

  const jobEventId = c.appSessions.wake({
    ref: "job:42",
    key: "job:42:done",
    title: "后台任务 #42",
    source: "job",
    text: "任务完成",
  });
  // Dedup by key
  const dupJobEventId = c.appSessions.wake({
    ref: "job:42",
    key: "job:42:done",
    title: "后台任务 #42",
    source: "job",
    text: "任务完成",
  });
  assert.equal(dupJobEventId, jobEventId);

  const timerEventId = c.host.wake({
    ref: "timer:morning:2026-12-23",
    key: "timer:morning:2026-12-23",
    title: "晨间提醒",
    source: "timer",
    text: "该复习了",
  });

  await c.idle();

  assert.equal(
    c.db.prepare("SELECT selected_id AS id FROM sm_selection").get()?.id,
    localSelected,
  );
  assert.equal(
    c.db.prepare("SELECT source FROM sm_events WHERE id=?").get(jobEventId)?.source,
    "job",
  );
  assert.equal(
    c.db.prepare("SELECT source FROM sm_events WHERE id=?").get(timerEventId)?.source,
    "timer",
  );
  // No user "你" card emitted for background wake-ups
  assert.doesNotMatch(c.display.join("\n"), /"title":"你"/);
  // Reported entry written for background wake-ups
  const reported = readMemory(c.db, "reported.md");
  assert.ok(reported);
  assert.match(reported.content, /后台任务已总结/);
  assert.match(reported.content, /定时器已处理/);
});

test("memoryTools: true equips list/read/write for local sessions and read-only for remote sessions", async (t) => {
  const c = await setupHost(t, { memoryTools: true });
  c.host.thread("new 本地记忆测试");
  c.responses(fauxAssistantMessage("本地回复"), fauxAssistantMessage("远程回复"));

  c.host.input("记下来");
  await c.idle();
  assert.deepEqual(
    getCurrentTools(c.requests[0].messages).map((tool) => tool.name).sort(),
    ["memory_list", "memory_read", "memory_write"],
  );

  c.host.remote.submit("telegram:b1:1", "m1", "查记忆");
  await c.idle();
  assert.deepEqual(
    getCurrentTools(c.requests[1].messages).map((tool) => tool.name).sort(),
    ["memory_list", "memory_read"],
  );
});

test("remote.submit retry with existing key is idempotent after /new and after idleMs", async (t) => {
  let clock = 1_000;
  const idleMs = 5_000;
  const c = await setupHost(t, { remoteIdleMs: idleMs, now: () => clock });
  c.responses(fauxAssistantMessage("第一条回复"), fauxAssistantMessage("新话题回复"));

  const binding = "telegram:b1:77";
  const firstId = c.host.remote.submit(binding, "retry-k1", "你好");
  await c.idle();

  // Explicit /new switches sm_routes to a new session
  const s2 = c.host.remote.newTopic(binding, "话题2");
  assert.equal(c.host.remote.submit(binding, "retry-k1", "你好"), firstId);

  // Advance clock past idleMs
  clock += idleMs + 1_000;
  assert.equal(c.host.remote.submit(binding, "retry-k1", "你好"), firstId);

  // Different content for the same key still throws digest mismatch
  assert.throws(() => c.host.remote.submit(binding, "retry-k1", "改过的消息"));

  // A brand-new key routes to a fresh session (idle split from s2)
  const nextId = c.host.remote.submit(binding, "fresh-k2", "再聊");
  await c.idle();
  const nextSession = Number(
    c.db.prepare("SELECT session_id FROM sm_events WHERE id=?").get(nextId)!.session_id,
  );
  assert.notEqual(nextSession, s2);
});

test("formatWakeLine & wakesCard format mixed sources, running, interrupted without endTime, completed duration, and no chat text", async (t) => {
  const base = new Date(2026, 11, 23, 11, 40, 48).getTime();
  const prevDay = new Date(2026, 11, 22, 8, 0, 3).getTime();

  const yesterday = formatWakeLine(
    {
      id: 0,
      runId: "r0",
      sessionId: 17,
      sources: ["remote"],
      count: 1,
      startedAt: prevDay,
      endedAt: prevDay + 5_000,
      outcome: "completed",
    },
    base,
  );
  assert.equal(yesterday, "12-22 08:00:03 醒 · Telegram 1 条 · 会话 17 · 用时 5 秒 · 完成");

  const completed = formatWakeLine(
    {
      id: 1,
      runId: "r1",
      sessionId: 17,
      sources: ["remote"],
      count: 2,
      startedAt: base,
      endedAt: base + 12_000,
      outcome: "completed",
    },
    base,
  );
  assert.equal(completed, "11:40:48 醒 · Telegram 2 条 · 会话 17 · 用时 12 秒 · 完成");

  const mixed = formatWakeLine(
    {
      id: 2,
      runId: "r2",
      sessionId: 5,
      sources: ["user", "job", "timer", "system"],
      count: 4,
      startedAt: base,
      endedAt: base + 3_000,
      outcome: "failed",
    },
    base,
  );
  assert.equal(mixed, "11:40:48 醒 · 本机、任务、定时、系统 4 条 · 会话 5 · 用时 3 秒 · 失败");

  const running = formatWakeLine(
    {
      id: 3,
      runId: "r3",
      sessionId: 9,
      sources: ["remote"],
      count: 1,
      startedAt: base,
      endedAt: null,
      outcome: "running",
    },
    base,
  );
  assert.equal(running, "11:40:48 醒 · Telegram 1 条 · 会话 9 · 还醒着");
  assert.doesNotMatch(running, /用时/);

  const interrupted = formatWakeLine(
    {
      id: 4,
      runId: "r4",
      sessionId: 12,
      sources: ["user"],
      count: 1,
      startedAt: base,
      endedAt: null,
      outcome: "interrupted",
    },
    base,
  );
  assert.equal(interrupted, "11:40:48 醒 · 本机 1 条 · 会话 12 · 中断");
  assert.doesNotMatch(interrupted, /用时/);

  // Empty card
  const emptyCard = wakesCard([]);
  assert.match(emptyCard.badge ?? "", /暂无醒睡记录/);

  // Integration: host.wakes() records real wake without leaking chat text
  const c = await setupHost(t);
  c.responses(fauxAssistantMessage("保密回复正文"));
  c.host.remote.submit("telegram:b1:wake", "w1", "保密用户聊天");
  await c.idle();
  const card = wakesCard(c.host.wakes(10));
  const serialized = JSON.stringify(card);
  assert.match(serialized, /Telegram 1 条/);
  assert.match(serialized, /完成/);
  assert.doesNotMatch(serialized, /保密用户聊天|保密回复正文/);
});
