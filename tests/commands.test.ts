import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import type { Provider } from "../apps/news/types.ts";
import { enqueue, mail } from "../runtime/db.ts";
import { installMemory, readMemory, writeMemory } from "../core/memory.ts";
import { systemPrompt } from "../core/agent.ts";
import { workspace } from "./host-fixture.ts";

// 同一条命令，终端加 /aoa:，Telegram 只加 /，意思相同。
const wait = (...args: unknown[]) =>
  new Promise<never>((_, reject) => {
    const signal = args.find((arg) => arg instanceof AbortSignal);
    signal?.addEventListener("abort", () => reject(new DOMException("已取消", "AbortError")));
  });
const idle: Provider = {
  name: "模拟检索",
  model: "mock/local",
  search: wait,
  pick: wait,
  write: wait,
};

async function both(t: TestContext) {
  const c = workspace(t, {
    AOA_NEWS: "on",
    AOA_TELEGRAM: "on",
    TELEGRAM_BOT_TOKEN: "123:stub",
    AOA_CHANNELS: "channels.json",
  });
  writeFileSync("channels.json", JSON.stringify({ telegram: { chatIds: ["7"], interestChatId: "7", notify: true } }));
  const h = await c.boot({ news: idle });
  let update = 0;
  // 首次轮询只丢弃积压，之后的消息才处理。
  await c.until(() => assert.ok(c.polled() > 1));
  async function remote(text: string) {
    const from = c.sent.length;
    c.telegram(++update, text);
    await c.until(() => assert.ok(c.sent.length > from, "没有回应 " + text));
    return c.sent[from];
  }
  const local = (text: string) => {
    const [name, ...rest] = text.split(" ");
    return h.command(name, rest.join(" "));
  };
  return { ...c, count: c.count, get db() { return c.db; }, h, local, remote };
}

/** 直接写入一份已完成的结果，不调用模型。 */
function finished(db: Parameters<typeof enqueue>[0], app: string, kind: string, body: string) {
  const job = enqueue(db, app, { kind });
  db.prepare("UPDATE inbox SET status='done' WHERE id=?").run(job);
  mail(db, job, kind === "grade" ? "feedback" : kind, body, app);
  return job;
}

test("停在任何一级都只是查看，两边看到同样的内容", async (t) => {
  const c = await both(t);
  await c.local("news add 机器人");
  await c.local("bot goal new 了解机器人");
  await c.local("bot thread new 昆虫故事");
  await c.local("alwayson memory set likes 恐龙");
  const views: [string, RegExp, RegExp?][] = [
    ["bot", /青鸟.*长期目标 1.*昆虫故事/s, /青鸟.*长期目标 1.*thread：(?!.*昆虫故事)/s],
    ["bot identity", /使命/],
    ["bot goal", /G1.*了解机器人/s],
    ["bot goal G1", /了解机器人/],
    ["bot goal history", /设定长期目标/],
    ["bot thread", /昆虫故事/, /远程话题/],
    ["alwayson", /心跳.*Timer.*Inbox.*Outbox.*Memory.*Permission.*Telegram/s],
    ["alwayson heartbeat", /PID/],
    ["alwayson wake", /醒睡|暂无醒睡记录/],
    ["alwayson timer", /定时计划/],
    ["alwayson inbox", /Inbox/],
    ["alwayson outbox", /Outbox/],
    ["alwayson memory", /likes.*恐龙/s],
    ["alwayson permission", /待审批/],
    ["agent", /main.*worker/s],
    ["agent main", /model.*prompt.*context.*tools/s],
    ["agent main prompt", /青鸟/],
    ["agent worker tools", /工具/],
    ["news", /机器人/],
    ["words", /待复习|学习概览/],
    ["help", /bot.*alwayson.*agent.*words.*news.*help/s],
    ["help menu", /bot.*alwayson.*agent/s],
    ["help version", /\d+\.\d+\.\d+/],
  ] as [string, RegExp, RegExp?][];
  for (const [text, expected, remoteExpected = expected] of views) {
    assert.match(await c.local(text), expected, "终端 " + text);
    const reply = await c.remote("/" + text);
    assert.match(reply, remoteExpected, "Telegram " + text);
    assert.doesNotMatch(reply, /请在本机使用|无法执行|不认识/, text);
  }
  assert.deepEqual(c.db.prepare("SELECT app,kind,payload FROM inbox").all(), []);
  assert.equal(c.requests.length, 0);
});

test("news 后面写兴趣名字出简报，写其他主题做调研，兴趣可按名字增删", async (t) => {
  const c = await both(t);
  await c.local("news add AI Agent");
  await c.local("news ai agent");
  await c.remote("/news AI Agent");
  await c.local("news 固态电池");
  await c.remote("/news 可控核聚变");
  await c.remote("/news 调研 AI Agent");
  assert.deepEqual(
    c.db.prepare("SELECT topic, interest IS NOT NULL brief FROM news_runs ORDER BY job_id").all().map((r) => [r.topic, r.brief]),
    [["AI Agent", 1], ["AI Agent", 1], ["固态电池", 0], ["可控核聚变", 0], ["AI Agent", 0]],
  );
  assert.match(await c.remote("/news remove ai agent"), /AI Agent.*已移除/);
  assert.match(await c.local("news remove ai agent"), /没有关注/);
  assert.equal(c.count("news_interests WHERE state='active'"), 0);
});

test("任务号在两边打开同一份结果，终端看过后可以再看", async (t) => {
  const c = await both(t);
  const job = finished(c.db, "words", "grade", "第 2 题答对了");
  for (const list of [await c.local("alwayson outbox"), await c.remote("/alwayson outbox")])
    assert.match(list, new RegExp("#" + job), list);
  for (const text of [`alwayson inbox ${job}`, `alwayson outbox ${job}`, `words ${job}`, `words open ${job}`])
    assert.match(await c.remote("/" + text), /第 2 题答对了/, text);
  assert.equal(c.count("outbox WHERE status='unread'"), 1);
  for (const text of [`alwayson inbox ${job}`, `alwayson outbox ${job}`, `news ${job}`, `words open ${job}`])
    assert.match(await c.local(text), /第 2 题答对了/, text);
  assert.equal(c.count("outbox WHERE status='unread'"), 0);
  assert.match(await c.local(`agent log ${job}`), /回查/);
  assert.match(await c.local("agent log main"), /回查/);
  assert.match(await c.local("agent log E1"), /用法/);
  assert.match(await c.local("alwayson inbox 999"), /没有任务 #999/);
  assert.match(await c.remote("/alwayson inbox 999"), /没有任务 #999/);
});

test("动词在前，旧顺序不执行。两边都能停止任务，审批只能在终端做", async (t) => {
  const c = await both(t);
  await c.local("news 固态电池");
  await c.local("news 可控核聚变");
  assert.match(await c.local("alwayson inbox 1 stop"), /用法.*stop 335/);
  assert.match(await c.remote("/alwayson inbox 2 stop"), /无法执行.*stop 335/s);
  assert.equal(c.count("inbox WHERE status='cancelled'"), 0);
  assert.match(await c.local("alwayson inbox stop 1"), /已停止/);
  assert.match(await c.remote("/alwayson inbox stop 2"), /已停止/);
  assert.equal(c.count("inbox WHERE status='cancelled'"), 2);

  const job = enqueue(c.db, "words", { kind: "chat_task", request: "删除 apple" });
  c.db
    .prepare("UPDATE inbox SET status='waiting',pending_action=? WHERE id=?")
    .run(JSON.stringify({ tool: "delete_word", input: { word: "apple" } }), job);
  const unread = finished(c.db, "words", "grade", "批改好了");
  for (let i = 0; i < 9; i++) c.db.prepare("UPDATE outbox SET status='read' WHERE job_id=?").run(finished(c.db, "words", "grade", "旧"));
  for (const list of [await c.local("alwayson inbox"), await c.remote("/alwayson inbox")]) {
    assert.ok(list.includes(`#${job}`) && list.includes(`#${unread}`), list);
    assert.ok(list.indexOf(`#${job}`) < list.indexOf(`#${unread}`), list);
  }
  assert.match(await c.remote(`/alwayson inbox approve ${job}`), /本机/);
  assert.match(await c.remote(`/aoa:alwayson inbox approve ${job}`), /本机/);
  assert.equal(c.db.prepare("SELECT status FROM inbox WHERE id=?").get(job)!.status, "waiting");
  assert.match(await c.local(`alwayson inbox ${job}`), /delete_word.*apple/);
  assert.match(await c.local(`alwayson inbox deny ${job}`), /已拒绝/);
});

test("改动本体、操作话题和看聊天原文只能在本机做", async (t) => {
  const c = await both(t);
  await c.local("bot goal new 了解机器人");
  await c.local("bot thread new 昆虫故事");
  const sessions = c.count("sm_sessions");
  for (const text of [
    "bot goal new 别的目标", "bot goal pause G1", "bot goal resume G1", "bot goal cancel G1 confirm",
    "bot goal grant G1 news 7 3", "bot goal revoke G1 news", "alwayson memory set likes 恐龙",
    "bot thread new 别的", "bot thread stop", "bot thread resolve 1",
    "alwayson inbox deny 1", "alwayson inbox resolve 1 confirm",
    "agent last", "agent main last", "agent planner", "agent log 1", "agent log main",
  ])
    assert.match(await c.remote("/" + text), /请在本机/, text);
  assert.equal(c.count("goals"), 1);
  assert.equal(c.count("goals WHERE state='active'"), 1);
  assert.equal(c.count("notes WHERE key LIKE '%likes%'"), 0);
  assert.equal(c.count("sm_sessions"), sessions);
});

test("话题写编号就切换，目标可暂停和恢复", async (t) => {
  const c = await both(t);
  await c.local("bot thread new 昆虫");
  await c.local("bot thread new 星星");
  const first = /"label":"(\d+)","text":"昆虫"/.exec(await c.local("bot thread"))![1];
  assert.match(await c.local(`bot thread ${first}`), /昆虫/);
  assert.match(await c.local("bot thread"), new RegExp(`▶ ${first}"`));
  await c.local("bot goal new 了解机器人");
  await c.local("bot goal pause G1");
  assert.equal(c.count("goals WHERE state='paused'"), 1);
});

test("words quiz 两边都能出题", async (t) => {
  const c = await both(t);
  assert.match(await c.local("words quiz"), /#1/);
  assert.match(await c.remote("/words quiz"), /处理中|未完成|#1/);
  assert.equal(c.count("inbox WHERE kind='quiz'"), 1);
});

test("旧命令名全部去掉，写错的命令会说明，粘贴终端写法也能用", async (t) => {
  const c = await both(t);
  assert.deepEqual(
    [...c.h.commands.keys()].sort(),
    ["agent", "alwayson", "bot", "help", "image", "news", "words"].map((name) => "aoa:" + name),
  );
  for (const old of ["identity", "goals", "status", "inbox", "outbox", "approvals", "apps", "timers", "timer list", "interest list", "reports", "quiz"])
    assert.match(await c.remote("/" + old), /不认识/, old);
  assert.match(await c.remote("/nwes"), /不认识.*\/nwes[^]*\/help/);
  assert.match(await c.remote("/news grant G1"), /无法执行.*\/news grant G1/);
  assert.match(await c.remote("/aoa:news open"), /简报/);
  assert.match(await c.local("news grant G1"), /用法/);
  for (const [text, usage] of [["alwayson timers", /timer/], ["bot goals", /goal/], ["alwayson timer pause", /alwayson timer/], ["help me", /version/]] as const) {
    assert.match(await c.local(text), usage);
    assert.match(await c.remote("/" + text), usage);
  }
  assert.equal(c.count("inbox"), 0);
});

test("输入空格后补全下一级", async (t) => {
  const c = await both(t);
  const names = (name: string, prefix: string) => (c.h.complete(name, prefix) as { value: string }[] | null)?.map((item) => item.value.trim());
  assert.deepEqual(names("bot", ""), ["identity", "goal", "thread"]);
  assert.match(await c.remote("/help"), /resend/);
  assert.deepEqual(names("alwayson", ""), ["heartbeat", "wake", "timer", "check", "inbox", "outbox", "memory", "permission"]);
  assert.deepEqual(names("alwayson", "me"), ["memory"]);
  assert.deepEqual(names("alwayson", "memory "), ["memory", "memory set", "memory show", "memory delete"]);
  await c.local("bot goal new 了解机器人");
  assert.deepEqual(names("bot", "goal pause "), ["goal pause G1"]);
  assert.ok(names("agent", "")!.includes("log"));
  assert.deepEqual(names("help", ""), ["", "menu", "version"]);

  // Batch E Slice 1 & #3: exact command name with NO trailing space returns null (Enter executes directly);
  // WITH trailing space prepends { value: sub, label: "直接查看" } so Pi's "/aoa:" + group + " " + value runs the subcommand!
  for (const [group, sub] of [
    ["alwayson", "check"],
    ["alwayson", "memory"],
    ["alwayson", "inbox"],
    ["alwayson", "outbox"],
    ["bot", "thread"],
    ["bot", "goal"],
  ] as const) {
    assert.equal(c.h.complete(group, sub), null, `${group} ${sub} without trailing space should return null`);
    const items = c.h.complete(group, `${sub} `) as { value: string; label: string; description?: string }[];
    assert.ok(items?.length, `${group} ${sub} with trailing space should return items`);
    assert.equal(items[0].value, sub, `${group} ${sub} first item value`);
    assert.equal(items[0].label, "直接查看", `${group} ${sub} first item label`);
    assert.equal(`/aoa:${group} ${items[0].value}`, `/aoa:${group} ${sub}`);
  }
  const checkCard = await c.local("alwayson check");
  assert.match(checkCard, /不带参数直接查看/);
  assert.match(checkCard, /on.*off.*HH:MM.*now/);
});

test("alwayson memory show/delete：看全文、预览确认、删除后提示词更新、提醒 index.md、Telegram 拒绝删除、补全路径", async (t) => {
  const c = await both(t);
  installMemory(c.db);
  await c.local("alwayson memory set likes 恐龙");
  writeMemory(c.db, {
    path: "instructions.md",
    kind: "instructions",
    summary: "回复规则",
    content: "ALWAYS_RULE_BODY_UNIQUE",
    now: Date.UTC(2026, 11, 23, 8, 0, 0),
  });
  writeMemory(c.db, {
    path: "index.md",
    kind: "index",
    summary: "记忆目录",
    content: "参见 notes/old-note.md 获取详情。",
    now: Date.UTC(2026, 11, 23, 8, 5, 0),
  });
  writeMemory(c.db, {
    path: "notes/old-note.md",
    kind: "note",
    summary: "旧笔记摘要",
    content: "OLD_NOTE_FULL_BODY_123",
    now: Date.UTC(2026, 11, 23, 8, 10, 0),
  });

  // 1. 列表标明哪些每次对话都会带上
  const listCard = await c.local("alwayson memory");
  assert.match(listCard, /instructions\.md.*每次对话带全文/s);
  assert.match(listCard, /index\.md.*每次对话带全文/s);
  assert.match(listCard, /notes\/old-note\.md.*每次对话带摘要/s);

  // 2. show 在终端与 Telegram 都能看全文、类型、更新时间（本地时间格式）
  const localShow = await c.local("alwayson memory show notes/old-note.md");
  assert.match(localShow, /notes\/old-note\.md/);
  assert.match(localShow, /note/);
  assert.match(localShow, /每次对话带摘要/);
  assert.match(localShow, /OLD_NOTE_FULL_BODY_123/);
  assert.ok(localShow.includes(new Date(Date.UTC(2026, 11, 23, 8, 10, 0)).toLocaleString("zh-CN")));
  assert.doesNotMatch(localShow, /2026-12-23T08:10:00\.000Z/);

  const remoteShow = await c.remote("/alwayson memory show notes/old-note.md");
  assert.match(remoteShow, /OLD_NOTE_FULL_BODY_123/);
  assert.match(remoteShow, /note/);

  // 3. 不存在时说明并列出相近路径
  const missingShow = await c.local("alwayson memory show notes/old");
  assert.match(missingShow, /没有找到|未找到/);
  assert.match(missingShow, /notes\/old-note\.md/);

  const missingDelete = await c.local("alwayson memory delete notes/old");
  assert.match(missingDelete, /没有找到|未找到/);
  assert.match(missingDelete, /notes\/old-note\.md/);

  // 4. Telegram 拒绝删除
  const remoteDelete = await c.remote("/alwayson memory delete notes/old-note.md confirm");
  assert.match(remoteDelete, /请在本机/);
  assert.ok(readMemory(c.db, "notes/old-note.md"));

  // 5. 终端补全支持 show / delete 路径
  const complete = (prefix: string) =>
    (c.h.complete("alwayson", prefix) as { value: string }[] | null)?.map((item) => item.value.trim());
  assert.ok(complete("memory show ")?.includes("memory show notes/old-note.md"));
  assert.ok(complete("memory delete ")?.includes("memory delete notes/old-note.md"));

  // 6. delete 不加 confirm 只预览不删除
  const preview = await c.local("alwayson memory delete notes/old-note.md");
  assert.match(preview, /OLD_NOTE_FULL_BODY_123/);
  assert.match(preview, /confirm/);
  assert.ok(readMemory(c.db, "notes/old-note.md"));

  // 7. delete 加 confirm 真删，提醒 index.md 但不自动改它，且不影响 memory set 偏好
  const deleted = await c.local("alwayson memory delete notes/old-note.md confirm");
  assert.match(deleted, /已删除/);
  assert.match(deleted, /index\.md/);
  assert.equal(readMemory(c.db, "notes/old-note.md"), undefined);
  assert.equal(readMemory(c.db, "index.md")?.content, "参见 notes/old-note.md 获取详情。");
  assert.equal(c.db.prepare("SELECT value FROM notes WHERE key='core.memory.likes'").get()?.value, "恐龙");

  // 8. 删除 instructions.md 后，下一次运行的系统提示词不再包含它
  assert.match(systemPrompt(c.db, []), /ALWAYS_RULE_BODY_UNIQUE/);
  await c.local("alwayson memory delete instructions.md confirm");
  assert.doesNotMatch(systemPrompt(c.db, []), /ALWAYS_RULE_BODY_UNIQUE/);
});

test("memory load mode label matches actual systemPrompt content (instructions.md / notes/pref.md / rules.md)", async (t) => {
  const c = await both(t);
  installMemory(c.db);
  writeMemory(c.db, {
    path: "instructions.md",
    kind: "instructions",
    content: "REAL_INSTRUCTIONS_BODY",
    now: Date.UTC(2026, 11, 23, 9, 0, 0),
  });
  writeMemory(c.db, {
    path: "notes/pref.md",
    kind: "note",
    summary: "PREF_SUMMARY_ONLY",
    content: "PREF_FULL_BODY_HIDDEN",
    now: Date.UTC(2026, 11, 23, 9, 5, 0),
  });
  writeMemory(c.db, {
    path: "rules.md",
    kind: "instructions",
    summary: "NON_BASELINE_SUMMARY",
    content: "NON_BASELINE_RULES_BODY",
    now: Date.UTC(2026, 11, 23, 9, 10, 0),
  });

  const list = await c.local("alwayson memory");
  const prompt = systemPrompt(c.db, []);

  // instructions.md -> 每次对话带全文 & present in systemPrompt
  assert.match(list, /instructions\.md.*每次对话带全文/);
  assert.match(await c.local("alwayson memory show instructions.md"), /每次对话带全文/);
  assert.match(await c.local("alwayson memory delete instructions.md"), /每次对话带全文/);
  assert.match(prompt, /REAL_INSTRUCTIONS_BODY/);

  // notes/pref.md (note) -> 每次对话带摘要 & summary present / body absent
  assert.match(list, /notes\/pref\.md.*每次对话带摘要/);
  assert.match(await c.local("alwayson memory show notes/pref.md"), /每次对话带摘要/);
  assert.match(prompt, /PREF_SUMMARY_ONLY/);
  assert.doesNotMatch(prompt, /PREF_FULL_BODY_HIDDEN/);

  // rules.md (kind: instructions, non-baseline path) -> 不会自动带上 & absent from systemPrompt
  assert.match(list, /rules\.md.*不会自动带上/);
  assert.match(await c.local("alwayson memory show rules.md"), /不会自动带上/);
  assert.match(await c.local("alwayson memory delete rules.md"), /不会自动带上/);
  assert.doesNotMatch(prompt, /NON_BASELINE_RULES_BODY/);
  assert.doesNotMatch(prompt, /NON_BASELINE_SUMMARY/);
});
