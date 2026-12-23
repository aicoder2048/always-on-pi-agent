import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  InMemoryCredentialStore,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { defineTool, ModelRuntime, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { enqueue, openDb } from "../runtime/db.ts";
import { openSessionHost, type AppSessions } from "../runtime/session-host.ts";
import { TelegramActionRegistry } from "../runtime/telegram-actions.ts";
import { createTelegramRouter } from "../runtime/telegram-router.ts";
import { workspace } from "./host-fixture.ts";

async function setupJobHost(t: TestContext, opts: { enableApp?: boolean } = {}) {
  const cwd = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "aoa-job-report-"));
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
  const reports: unknown[] = [];
  const notifications: string[] = [];
  let appSessions: AppSessions | undefined;
  let appEnabled = opts.enableApp ?? true;

  const createHost = async () =>
    openSessionHost({
      db,
      modelRuntime,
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
      show() {},
      paint() {},
      busy: () => false,
      report(error) {
        reports.push(error);
      },
      open(sessions) {
        appSessions = sessions("words");
        if (!appEnabled) return [];
        return [
          {
            id: "words",
            toolUses: { make_job: "创建测试任务" },
            remoteTools: ["make_job"],
            tools: () => [
              defineTool({
                name: "make_job",
                label: "make_job",
                description: "Enqueue a background job",
                parameters: Type.Object({ kind: Type.String() }),
                async execute(_id, { kind }) {
                  const jobId = enqueue(db, "words", { kind, payloadSecret: "机密正文不要泄漏" });
                  return { content: [{ type: "text", text: `已入队 #${jobId}` }], details: { jobId } };
                },
              }),
            ],
          },
        ];
      },
      jobLabel: (app, kind) => (kind === "with_app_name" ? "Words · 专项出题" : kind === "quiz" ? "单词练习" : `${app} · ${kind}`),
    });

  let host = await createHost();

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

  async function restart(nextEnabled = appEnabled) {
    appEnabled = nextEnabled;
    await host.close();
    host = await createHost();
  }

  return {
    db,
    get host() {
      return host;
    },
    get appSessions() {
      return appSessions!;
    },
    requests,
    reports,
    notifications,
    responses,
    idle,
    restart,
  };
}

test("tool-enqueued job reports back as passive context to original session without waking model", async (t) => {
  const c = await setupJobHost(t);
  c.host.thread("new 任务会话");
  const sessionId = Number(c.db.prepare("SELECT selected_id AS id FROM sm_selection").get()!.id);

  c.responses(
    fauxAssistantMessage(fauxToolCall("make_job", { kind: "quiz" }, { id: "c1" }), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("已帮你派单"),
  );
  c.host.input("出题吧");
  await c.idle();

  const row = c.db.prepare("SELECT id, origin_session_id, status FROM inbox").get()!;
  assert.equal(Number(row.origin_session_id), sessionId);

  // Completing the job and running reportFinishedJobs must NOT wake the model
  const requestsBefore = c.requests.length;
  c.db.prepare("UPDATE inbox SET status='done' WHERE id=?").run(row.id);
  const reportedCount = c.host.reportFinishedJobs();
  assert.equal(reportedCount, 1);
  await delay(30);
  assert.equal(c.requests.length, requestsBefore);

  // Next user turn receives the concise job-result context
  c.responses(fauxAssistantMessage("完成了"));
  c.host.input("做得怎么样");
  await c.idle();
  const promptText = JSON.stringify(c.requests.at(-1)!.messages);
  assert.match(promptText, new RegExp(`任务 #${row.id}`));
  assert.match(promptText, /完成/);
  assert.doesNotMatch(promptText, /机密正文不要泄漏/);

  // Re-running reportFinishedJobs must NOT duplicate
  assert.equal(c.host.reportFinishedJobs(), 0);
});

test("mid-flight /bot new still delivers job result to the original session; two sessions stay isolated", async (t) => {
  const c = await setupJobHost(t);
  const binding = "telegram:b1:u1";
  const s1 = c.host.remote.newTopic(binding, "旧话题");
  c.responses(
    fauxAssistantMessage(fauxToolCall("make_job", { kind: "alpha" }, { id: "j1" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("旧已派单"),
    fauxAssistantMessage(fauxToolCall("make_job", { kind: "beta" }, { id: "j2" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("新已派单"),
  );

  c.host.remote.submit(binding, "m1", "派第一个任务");
  await c.idle();

  // Switch to a new topic BEFORE job 1 completes
  const s2 = c.host.remote.newTopic(binding, "新话题");
  assert.notEqual(s2, s1);
  c.host.remote.submit(binding, "m2", "派第二个任务");
  await c.idle();

  const jobs = c.db.prepare("SELECT id, kind, origin_session_id FROM inbox ORDER BY id").all();
  assert.equal(jobs.length, 2);
  assert.equal(Number(jobs[0].origin_session_id), s1);
  assert.equal(Number(jobs[1].origin_session_id), s2);

  c.db.prepare("UPDATE inbox SET status='done'").run();
  assert.equal(c.host.reportFinishedJobs(), 2);

  const ctxFor = (sid: number) =>
    c.db
      .prepare("SELECT payload FROM sm_events WHERE session_id=? AND kind='context'")
      .all(sid)
      .map((r) => String(r.payload))
      .join("\n");

  assert.match(ctxFor(s1), new RegExp(`任务 #${jobs[0].id}`));
  assert.doesNotMatch(ctxFor(s1), new RegExp(`任务 #${jobs[1].id}`));
  assert.match(ctxFor(s2), new RegExp(`任务 #${jobs[1].id}`));
  assert.doesNotMatch(ctxFor(s2), new RegExp(`任务 #${jobs[0].id}`));
});

test("status variants (failed/cancelled/denied/unknown -> failed), restart dedup, timer NULL, disabled app, unavailable session, long kind", async (t) => {
  const c = await setupJobHost(t);
  c.host.thread("new 主会话");
  const sid = Number(c.db.prepare("SELECT selected_id AS id FROM sm_selection").get()!.id);

  // Unwrapped enqueue (timer / app self-created) leaves origin_session_id NULL
  const timerJob = enqueue(c.db, "words", { kind: "timer_quiz" });
  c.db.prepare("UPDATE inbox SET status='done' WHERE id=?").run(timerJob);
  assert.equal(c.host.reportFinishedJobs(), 0);
  assert.equal(c.db.prepare("SELECT origin_session_id FROM inbox WHERE id=?").get(timerJob)?.origin_session_id, null);

  // Insert terminal statuses directly linked to sid
  const add = (kind: string, status: string, origin: number | null = sid, err = "超长错误堆栈SECRET") => {
    const id = enqueue(c.db, "words", { kind, payload: "SECRET_BODY" });
    c.db.prepare("UPDATE inbox SET status=?, origin_session_id=?, error=? WHERE id=?").run(status, origin, err, id);
    return id;
  };
  const jFail = add("k_fail", "failed");
  const jCancel = add("k_cancel", "cancelled");
  const jDenied = add("k_denied", "denied");
  const jUnknown = add("k_unknown", "unknown");
  const jNamed = add("with_app_name", "done");
  const jLong = add("长".repeat(300), "done");
  // Real session marked storage_state='unavailable'
  const unavailSessionId = c.host.remote.newTopic("telegram:b1:unavail", "损坏会话");
  c.db.prepare("UPDATE sm_sessions SET storage_state='unavailable' WHERE id=?").run(unavailSessionId);
  const jUnavailSession = add("k_unavail", "done", unavailSessionId);
  const jBadSession = add("k_gone", "done", 999999);

  assert.equal(c.host.reportFinishedJobs(), 6); // 6 valid; 2 skipped (unavailable + missing) & warned once each
  assert.equal(c.reports.length, 2);
  // Unavailable session must NOT receive a context row
  assert.equal(
    c.db.prepare("SELECT count(*) AS n FROM sm_events WHERE session_id=? AND kind='context'").get(unavailSessionId)?.n,
    0,
  );
  assert.equal(c.db.prepare("SELECT reported_status FROM inbox WHERE id=?").get(jUnavailSession)?.reported_status, "done");

  const notes = c.db
    .prepare("SELECT payload FROM sm_events WHERE session_id=? AND kind='context' ORDER BY id")
    .all(sid)
    .map((r) => String(r.payload));
  assert.equal(
    notes[0],
    `[系统记录，非用户输入] 任务 #${jFail}（words · k_fail）已失败。手机发 /alwayson inbox ${jFail}，终端用 /aoa:alwayson inbox ${jFail} 查看。`,
  );
  assert.equal(notes[1], `[系统记录，非用户输入] 任务 #${jCancel}（words · k_cancel）已取消。`);
  assert.equal(notes[2], `[系统记录，非用户输入] 任务 #${jDenied}（words · k_denied）已拒绝。`);
  assert.equal(
    notes[3],
    `[系统记录，非用户输入] 任务 #${jUnknown}（words · k_unknown）结果未知，待本机核对。请在终端用 /aoa:alwayson inbox ${jUnknown} 核对。`,
  );
  assert.equal(
    notes[4],
    `[系统记录，非用户输入] 任务 #${jNamed}（Words · 专项出题）已完成。手机发 /alwayson inbox ${jNamed}，终端用 /aoa:alwayson inbox ${jNamed} 查看。`,
  );
  assert.ok(Array.from(notes[5]).length <= 200, `note too long: ${Array.from(notes[5]).length}`);
  assert.ok(
    notes[5].endsWith(`）已完成。手机发 /alwayson inbox ${jLong}，终端用 /aoa:alwayson inbox ${jLong} 查看。`),
    `command truncated: ${notes[5]}`,
  );
  assert.doesNotMatch(notes.join("\n"), /SECRET_BODY|超长错误堆栈SECRET/);

  // Unavailable/missing sessions were marked reported so they won't spam warnings
  assert.equal(c.host.reportFinishedJobs(), 0);
  assert.equal(c.reports.length, 2);
  assert.equal(c.db.prepare("SELECT reported_status FROM inbox WHERE id=?").get(jBadSession)?.reported_status, "done");

  // unknown -> failed re-reports once
  c.db.prepare("UPDATE inbox SET status='failed' WHERE id=?").run(jUnknown);
  assert.equal(c.host.reportFinishedJobs(), 1);
  assert.equal(c.host.reportFinishedJobs(), 0);

  // Restart with app disabled: still reports cleanly using appName(app)
  await c.restart(false);
  const jAfterDisable = add("after_disable", "done");
  assert.equal(c.host.reportFinishedJobs(), 1);
  assert.equal(c.host.reportFinishedJobs(), 0);
  const lastNote = String(
    c.db.prepare("SELECT payload FROM sm_events WHERE session_id=? AND kind='context' ORDER BY id DESC LIMIT 1").get(sid)!.payload,
  );
  assert.equal(
    lastNote,
    `[系统记录，非用户输入] 任务 #${jAfterDisable}（words · after_disable）已完成。手机发 /alwayson inbox ${jAfterDisable}，终端用 /aoa:alwayson inbox ${jAfterDisable} 查看。`,
  );
});

test("Telegram command/button wrapping records active remote route session as origin_session_id", async (t) => {
  const c = await setupJobHost(t);
  const binding = "telegram:b1:cmd";
  const remoteSessionId = c.host.remote.newTopic(binding, "远程命令");

  const registry = new TelegramActionRegistry();
  registry.register({
    id: "words.go",
    app: "words",
    slash: "/words go",
    scope: "manager",
    risk: "write",
    description: "派单",
  });

  let createdJob = 0;
  const router = createTelegramRouter({
    db: c.db,
    registry,
    appReceivers: new Map([
      [
        "words",
        {
          app: "words",
          accept: () => {
            createdJob = enqueue(c.db, "words", { kind: "tg_cmd" });
            return { app: "words", managed: true, kind: "reply", job: createdJob, body: "ok" };
          },
          finished: () => false,
          scheduled: () => [],
          message: () => false,
        },
      ],
    ]),
    coreExecute: () => undefined,
    openTask: () => ({ app: "core", managed: true, kind: "reply", job: null, body: "none" }),
    chat: c.host.remote,
  });

  const reply = router.accept({ binding, chat: "cmd", manager: true, key: "tg-1", text: "/words go" })!;
  assert.equal(reply.kind, "reply");
  assert.ok(createdJob > 0);
  assert.equal(
    Number(c.db.prepare("SELECT origin_session_id FROM inbox WHERE id=?").get(createdJob)?.origin_session_id),
    remoteSessionId,
  );
});

test("real host wraps local terminal command and polls reportFinishedJobs()", async (t) => {
  const c = workspace(t, { AOA_WORDS: "on", AOA_NEWS: "off", AOA_TELEGRAM: "off" });
  const h = await c.boot();
  await h.command("bot", "thread new 终端任务");
  const localId = Number(c.db.prepare("SELECT selected_id AS id FROM sm_selection").get()!.id);

  await h.command("words", "quiz");
  const job = c.db.prepare("SELECT id, origin_session_id FROM inbox ORDER BY id DESC LIMIT 1").get()!;
  assert.equal(Number(job.origin_session_id), localId);

  c.db.prepare("UPDATE inbox SET status='done' WHERE id=?").run(job.id);
  // Wait for host poll() to report finished job
  await c.until(() => {
    const row = c.db
      .prepare("SELECT payload FROM sm_events WHERE session_id=? AND kind='context' ORDER BY id DESC LIMIT 1")
      .get(localId);
    assert.ok(row && String(row.payload).includes(`任务 #${job.id}`));
  }, 3000);
});
