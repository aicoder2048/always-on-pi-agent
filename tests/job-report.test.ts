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
import { enqueue, openDb, withOriginSession } from "../runtime/db.ts";
import { openSessionHost, type AppSessions } from "../runtime/session-host.ts";
import { TelegramActionRegistry } from "../runtime/telegram-actions.ts";
import { createTelegramRouter } from "../runtime/telegram-router.ts";
import { workspace } from "./host-fixture.ts";

async function setupJobHost(t: TestContext, opts: { enableApp?: boolean; now?: () => number; followUp?: string[] } = {}) {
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
  const shown: string[] = [];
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
      show: (content) => shown.push(JSON.stringify(content)),
      paint() {},
      followUp: (_app, kind) => !!opts.followUp?.includes(kind),
      now: opts.now,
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
    shown,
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

/** 让写回会话的下一步抛出指定错误，直到 `error` 清空。 */
async function setupFailingReport(t: TestContext) {
  let clock = 1_800_000_000_000;
  const c = await setupJobHost(t, { now: () => clock });
  c.host.thread("new 任务会话");
  const sid = Number(c.db.prepare("SELECT selected_id AS id FROM sm_selection").get()!.id);
  const fault: { error?: Error } = {};
  let tries = 0;
  c.db.function("maybe_fail", (payload) => {
    if (!String(payload).includes("k_bad")) return 0;
    tries++;
    if (fault.error) throw fault.error;
    return 0;
  });
  c.db.exec(
    "CREATE TEMP TRIGGER fail_report BEFORE INSERT ON sm_events WHEN NEW.kind='context' BEGIN SELECT maybe_fail(NEW.payload); END",
  );
  const add = (kind: string) => {
    const id = enqueue(c.db, "words", { kind });
    c.db.prepare("UPDATE inbox SET status='done', origin_session_id=? WHERE id=?").run(sid, id);
    return id;
  };
  return Object.assign(c, {
    add,
    fault,
    tries: () => tries,
    /** 过一段时间后再检查一次。 */
    after(ms: number) {
      clock += ms;
      return c.host.reportFinishedJobs();
    },
    notes: () => Number(c.db.prepare("SELECT count(*) n FROM sm_events WHERE kind='context'").get()!.n),
    reportedStatus: (id: number) => c.db.prepare("SELECT reported_status s FROM inbox WHERE id=?").get(id)!.s,
  });
}

test("a failed write-back is retried later and lands exactly once, without holding up other jobs", async (t) => {
  const c = await setupFailingReport(t);
  c.fault.error = new Error("偶发");
  const bad = c.add("k_bad");
  c.add("k_good");
  assert.equal(c.after(0), 1, "另一个任务照常写回");
  assert.equal(c.reportedStatus(bad), null);
  assert.equal(c.reports.length, 1);
  c.fault.error = undefined;
  assert.equal(c.after(4_999), 0, "没到重试时间");
  assert.equal(c.after(1), 1);
  assert.equal(c.after(600_000), 0);
  assert.equal(c.notes(), 2);
  assert.equal(c.reports.length, 1);
});

test("a write-back that keeps failing stops after five tries and says so once", async (t) => {
  const c = await setupFailingReport(t);
  c.fault.error = new Error("一直坏");
  const bad = c.add("k_bad");
  c.after(0);
  for (const wait of [5_000, 30_000, 120_000]) {
    c.after(wait - 1);
    c.after(1);
  }
  assert.equal(c.tries(), 4);
  assert.equal(c.reportedStatus(bad), null);
  assert.equal(c.reports.length, 1);
  c.after(600_000);
  assert.equal(c.tries(), 5);
  assert.equal(c.reportedStatus(bad), "done");
  assert.equal(c.reports.length, 2);
  c.after(600_000);
  assert.equal(c.tries(), 5);
  assert.equal(c.reports.length, 2);
});

test("a database outage never gives up on the write-back, and a restart retries at once", async (t) => {
  const c = await setupFailingReport(t);
  c.fault.error = Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
  const bad = c.add("k_bad");
  for (let i = 0; i < 12; i++) c.after(600_000);
  assert.equal(c.tries(), 12);
  assert.equal(c.reportedStatus(bad), null);
  assert.equal(c.reports.length, 1);
  c.fault.error = undefined;
  await c.restart();
  assert.equal(c.after(0), 1);
  assert.equal(c.notes(), 1);
});

/** 在新会话里派出几项已经结束的任务，返回会话编号和添加任务的函数。 */
function finished(c: Awaited<ReturnType<typeof setupJobHost>>) {
  c.host.thread("new 跟进会话");
  const sid = Number(c.db.prepare("SELECT selected_id AS id FROM sm_selection").get()!.id);
  const add = (kind: string, status = "done", origin = sid) => {
    const id = enqueue(c.db, "words", { kind });
    c.db.prepare("UPDATE inbox SET status=?, origin_session_id=?, origin_followup=1 WHERE id=?").run(status, origin, id);
    return id;
  };
  return { sid, add };
}
const runs = (c: Awaited<ReturnType<typeof setupJobHost>>) =>
  c.db.prepare("SELECT sources, count FROM sm_wakes ORDER BY id").all().map((row) => `${row.sources} ${row.count}`);

test("声明跟进的任务做完，用户没说话也叫醒青鸟一次，重启后不再叫", async (t) => {
  const c = await setupJobHost(t, { followUp: ["quiz"] });
  const { add } = finished(c);
  const job = add("quiz");
  c.responses(fauxAssistantMessage("练习出好了"));
  assert.equal(c.host.reportFinishedJobs(), 1);
  await c.idle();
  assert.equal(c.requests.length, 1);
  assert.match(JSON.stringify(c.requests[0].messages), new RegExp(`系统记录，非用户输入\\] 任务 #${job}（.*已完成`));
  assert.match(c.shown.join("\n"), /练习出好了/);
  assert.equal(c.host.reportFinishedJobs(), 0);

  await c.restart();
  // 就算没来得及记下已汇报，同一个事件键也只叫醒一次。
  c.db.prepare("UPDATE inbox SET reported_status=NULL WHERE id=?").run(job);
  c.host.reportFinishedJobs();
  await c.idle();
  assert.equal(runs(c).length, 1);
});

test("几项任务同时做完只叫醒一次，其中不用跟进的只作背景", async (t) => {
  const c = await setupJobHost(t, { followUp: ["quiz"] });
  const { add } = finished(c);
  // 不用跟进的夹在中间，也不能把一次断成两次。
  const [first, plain, last] = [add("quiz"), add("other"), add("quiz")];
  c.responses(fauxAssistantMessage("都好了"));
  assert.equal(c.host.reportFinishedJobs(), 3);
  await c.idle();
  assert.deepEqual(runs(c), ['["job"] 2']);
  const seen = JSON.stringify(c.requests[0].messages);
  for (const id of [first, plain, last]) assert.match(seen, new RegExp(`任务 #${id}（`));
});

test("两次回写之间夹了不用跟进的记录时，分成两次运行，各看到自己那份", async (t) => {
  const c = await setupJobHost(t, { followUp: ["quiz"] });
  const { add } = finished(c);
  c.responses(fauxAssistantMessage("第一项好了"), fauxAssistantMessage("第二项好了"));
  // 三次回写都赶在模型开始之前。记录按先后插入，不能越过后面的输入。
  for (const kind of ["quiz", "other", "quiz"]) {
    add(kind);
    c.host.reportFinishedJobs();
  }
  await c.idle();
  assert.deepEqual(runs(c), ['["job"] 1', '["job"] 1']);
  assert.doesNotMatch(JSON.stringify(c.requests[0].messages), /other/);
  assert.match(JSON.stringify(c.requests[1].messages), /other/);
});

test("取消、拒绝和结果未知不叫醒，核对出结果后才叫醒一次", async (t) => {
  const c = await setupJobHost(t, { followUp: ["quiz"] });
  const { add } = finished(c);
  add("quiz", "cancelled");
  add("quiz", "denied");
  const unknown = add("quiz", "unknown");
  assert.equal(c.host.reportFinishedJobs(), 3);
  await c.idle();
  assert.deepEqual(runs(c), []);
  c.responses(fauxAssistantMessage("核对过了"));
  c.db.prepare("UPDATE inbox SET status='failed' WHERE id=?").run(unknown);
  assert.equal(c.host.reportFinishedJobs(), 1);
  await c.idle();
  assert.equal(c.requests.length, 1);
});

test("青鸟被叫醒后自己派的任务，做完不再叫醒它", async (t) => {
  const c = await setupJobHost(t, { followUp: ["quiz"] });
  const { add } = finished(c);
  add("quiz");
  c.responses(
    fauxAssistantMessage(fauxToolCall("make_job", { kind: "quiz" }, { id: "again" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("又派了一项"),
  );
  c.host.reportFinishedJobs();
  await c.idle();
  assert.equal(Number(c.db.prepare("SELECT count(*) AS n FROM inbox").get()!.n), 2);
  c.db.prepare("UPDATE inbox SET status='done'").run();
  assert.equal(c.host.reportFinishedJobs(), 1);
  await c.idle();
  assert.equal(runs(c).length, 1);

  // 用户自己开口派的，照常叫醒。
  c.responses(
    fauxAssistantMessage(fauxToolCall("make_job", { kind: "quiz" }, { id: "user" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("派好了"),
    fauxAssistantMessage("做完了"),
  );
  c.host.input("再来一套");
  await c.idle();
  c.db.prepare("UPDATE inbox SET status='done'").run();
  c.host.reportFinishedJobs();
  await c.idle();
  assert.equal(c.requests.length, 5);
});

test("会话已暂停时只留记录，不让宿主一直算忙", async (t) => {
  const c = await setupJobHost(t, { followUp: ["quiz"] });
  const { sid, add } = finished(c);
  c.db
    .prepare(
      `INSERT INTO sm_events(session_id,source_key,kind,payload,digest,status,run_id,batch_id,created_at)
       VALUES (?,'paused','input','卡住了','d','interrupted','run-p','run-p',1)`,
    )
    .run(sid);
  add("quiz");
  assert.equal(c.host.reportFinishedJobs(), 1);
  assert.equal(c.host.activity().busy, false);
  assert.equal(c.requests.length, 0);
});

test("叫醒在排队时会话暂停了，改成普通记录，不让宿主一直算忙", async (t) => {
  const c = await setupJobHost(t, { followUp: ["quiz"] });
  const { sid } = finished(c);
  c.db
    .prepare(
      `INSERT INTO sm_events(session_id,source_key,kind,payload,digest,status,run_id,batch_id,source,created_at)
       VALUES (?,'paused','input','卡住了','d','interrupted','run-p','run-p','user',1),
              (?,'job-result:77:done','input','[系统记录，非用户输入] 任务 #77 已完成。','d','queued',NULL,NULL,'job',2)`,
    )
    .run(sid, sid);
  assert.equal(c.host.activity().busy, true);
  c.host.reportFinishedJobs();
  assert.equal(c.host.activity().busy, false);
  const row = c.db.prepare("SELECT kind,status FROM sm_events WHERE source_key='job-result:77:done'").get();
  assert.deepEqual({ ...row }, { kind: "context", status: "pending" });
});

test("用命令派出的任务做完，只留记录，不叫醒", async (t) => {
  const c = await setupJobHost(t, { followUp: ["quiz"] });
  const { sid } = finished(c);
  withOriginSession(sid, () => enqueue(c.db, "words", { kind: "quiz" }));
  c.db.prepare("UPDATE inbox SET status='done'").run();
  assert.equal(c.host.reportFinishedJobs(), 1);
  await c.idle();
  assert.deepEqual(runs(c), []);
});

test("手机话题里叫醒后的回复送到手机；和手机消息合成一批时，只由那条消息带回", async (t) => {
  const c = await setupJobHost(t, { followUp: ["quiz"] });
  const { add } = finished(c);
  const binding = "telegram:b1:u1";
  const topic = c.host.remote.newTopic(binding, "手机话题");
  add("quiz", "done", topic);
  c.responses(fauxAssistantMessage("练习出好了"), fauxAssistantMessage("一起回答"));
  c.host.reportFinishedJobs();
  await c.idle();
  const [wake, ...more] = c.host.remote.wakes(binding);
  assert.deepEqual(more, []);
  assert.equal(c.host.remote.result(wake), "练习出好了");
  assert.deepEqual(c.host.remote.wakes("telegram:b1:other"), []);

  add("quiz", "done", topic);
  c.host.reportFinishedJobs();
  const asked = c.host.remote.submit(binding, "m1", "好了吗");
  await c.idle();
  assert.deepEqual(runs(c), ['["job"] 1', '["job","remote"] 2']);
  assert.equal(c.host.remote.result(asked), "一起回答");
  assert.deepEqual(c.host.remote.wakes(binding), [wake]);
});

test("重看历史时，任务记录不显示成用户说的话", async (t) => {
  const c = await setupJobHost(t, { followUp: ["quiz"] });
  const { sid, add } = finished(c);
  c.responses(fauxAssistantMessage("练习出好了"), fauxAssistantMessage("一起回答"));
  add("quiz");
  c.host.reportFinishedJobs();
  await c.idle();
  add("quiz");
  c.host.reportFinishedJobs();
  c.host.input("顺便问一句");
  await c.idle();
  // 换到别的会话再回来，未读的全部重看一遍。
  c.host.thread("new 别的会话");
  c.db.prepare("UPDATE sm_sessions SET last_seen_event_id=0 WHERE id=?").run(sid);
  c.shown.length = 0;
  c.host.thread(String(sid));
  const text = c.shown.join("\n");
  assert.match(text, /练习出好了/);
  assert.match(text, /顺便问一句/);
  assert.doesNotMatch(text, /系统记录/);
});

test("从真实入口：手机上派的任务做完后，手机没再说话也收到一次回复，重启后不重发", async (t) => {
  const source = `
    import { existsSync } from "node:fs";
    import { defineTool } from "@earendil-works/pi-coding-agent";
    export const tools = { fire: "烧一窑" };
    export const followUp = ["fire"];
    export const tasks = { async fire(_, signal) {
      while (!existsSync("context/fired")) {
        if (signal.aborted) throw new Error("停了");
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return "窑里的细节";
    } };
    export const start = ({ api }) => ({ tools: () => [defineTool({
      name: "fire", label: "fire", description: "烧一窑", parameters: { type: "object", properties: {} },
      async execute() { return { content: [{ type: "text", text: "任务 #" + api.submit("fire", "") }], details: {} }; },
    })] });`;
  const c = workspace(
    t,
    { AOA_WORDS: "off", AOA_TELEGRAM: "on", AOA_TELEGRAM_CHAT: "on", TELEGRAM_BOT_TOKEN: "123:stub" },
    { kiln: { allow: ["tools", "jobs", "mail"], manifest: { remoteTools: ["fire"] }, source } },
  );
  writeFileSync("context/channels.json", JSON.stringify({ telegram: { chatIds: ["7"], notify: true } }));
  let h = await c.boot();
  c.replies.push({ tool: "fire", args: {} }, "开始烧了", { tool: "task_result", args: { id: 1 } }, "窑烧好了");
  c.telegram(1, "替我烧一窑吧");
  await c.until(() => assert.ok(c.sent.includes("开始烧了"), c.sent.join("\n")));
  writeFileSync("context/fired", "");
  await c.until(() => assert.ok(c.sent.includes("窑烧好了"), c.sent.join("\n")));
  assert.doesNotMatch(JSON.stringify(c.requests[2]), /窑里的细节/);
  assert.match(JSON.stringify(c.requests[3].messages.at(-1)), /已完成[^]*只当资料看[^]*窑里的细节/);
  await h.close();
  h = await c.boot();
  const polled = c.polled();
  await c.until(() => assert.ok(c.polled() > polled + 2));
  assert.equal(c.sent.filter((text) => text === "窑烧好了").length, 1);
  assert.equal(c.requests.length, 4);
  await h.close();
});

test("followUp 里写了没登记的任务，不启动这个应用", async (t) => {
  const source = `export const followUp = ["ghost"]; export const tasks = { fire: () => "" };`;
  const c = workspace(t, { AOA_WORDS: "off" }, { kiln: { allow: ["jobs"], source } });
  const h = await c.boot();
  assert.match(await h.command("help"), /Kiln[^}]*启动失败.*ghost/);
});
