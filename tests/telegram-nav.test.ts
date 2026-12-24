import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { writeMemory } from "../core/memory.ts";
import { enqueue, mail } from "../runtime/db.ts";
import {
  createNavToken,
  decodeRichMessage,
  encodeRichMessage,
  installTelegramActionTables,
  TelegramActionRegistry,
} from "../runtime/telegram-actions.ts";
import { createTelegramRouter } from "../runtime/telegram-router.ts";
import { workspace } from "./host-fixture.ts";

type CapturedCall = { method: string; body: Record<string, unknown> };

function setupNavHost(t: TestContext, env: NodeJS.ProcessEnv = {}) {
  const c = workspace(t, {
    AOA_WORDS: "off",
    AOA_NEWS: "off",
    AOA_TELEGRAM: "on",
    AOA_TELEGRAM_CHAT: "on",
    TELEGRAM_BOT_TOKEN: "123:stub",
    AOA_CHANNELS: "channels.json",
    ...env,
  });
  writeFileSync(
    "channels.json",
    JSON.stringify({ telegram: { chatIds: ["7", "8"], interestChatId: "7", notify: true } }),
  );
  const calls: CapturedCall[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = url.split("/").pop() ?? "";
    if (method === "sendMessage" || method === "editMessageText") {
      calls.push({ method, body: JSON.parse(String(init?.body ?? "{}")) });
    }
    return origFetch(input, init);
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
  });
  return Object.assign(c, { calls });
}

function buttonsOf(body: Record<string, unknown>) {
  const markup = body.reply_markup as { inline_keyboard?: Array<Array<{ text: string; callback_data?: string }>> } | undefined;
  return (markup?.inline_keyboard ?? []).flat();
}

test("Batch E nav: /alwayson -> 任务 -> job -> 停止确认 -> expired token -> non-manager & forged callbacks (0 model calls, 1 msg edited in place)", async (t) => {
  const c = setupNavHost(t, { AOA_NEWS: "on" });
  const wait = (_: unknown, signal: AbortSignal) =>
    new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  const h = await c.boot({
    news: { name: "模拟检索", model: "mock/local", search: wait, pick: wait, write: wait },
  });
  await c.until(() => assert.ok(c.polled() > 1));

  for (let i = 1; i <= 9; i++) enqueue(c.db, "news", { kind: `job_${i}` });
  await h.command("news", "固态电池");

  let updateId = 1;
  const tap = (data: string, chat = "7", msgId = 9001, cbId = `cb-${++updateId}`) => {
    const id = ++updateId;
    c.updates.push({
      update_id: id,
      callback_query: {
        id: cbId,
        data,
        from: { id: Number(chat), is_bot: false },
        message: { message_id: msgId, chat: { id: Number(chat), type: "private" } },
      },
    } as { update_id: number });
  };

  // Send bare /alwayson -> 1 sendMessage
  c.telegram(++updateId, "/alwayson");
  await c.until(() => assert.equal(c.calls.filter((x) => x.method === "sendMessage").length, 1));
  const reqBefore = c.requests.length;

  const menuBtns = buttonsOf(c.calls[0].body);
  assert.ok(menuBtns.length >= 6 && menuBtns.length <= 10);
  for (const b of menuBtns) {
    if (b.callback_data) assert.ok(Buffer.byteLength(b.callback_data, "utf8") <= 64, b.callback_data);
  }
  const inboxBtn = menuBtns.find((b) => b.text.includes("任务"))!;
  assert.ok(inboxBtn?.callback_data);

  // Tap 任务 -> editMessageText in place (still only 1 sendMessage!)
  tap(inboxBtn.callback_data!);
  await c.until(() => assert.equal(c.calls.filter((x) => x.method === "editMessageText").length, 1));
  const inboxCall = c.calls.at(-1)!;
  assert.equal(inboxCall.body.message_id, 9001);
  const inboxBtns = buttonsOf(inboxCall.body);
  const jobBtns = inboxBtns.filter((b) => b.callback_data?.startsWith("nav:job:"));
  assert.equal(jobBtns.length, 8, "max 8 functional buttons per page");
  assert.ok(inboxBtns.some((b) => b.text.includes("下一页")));
  assert.ok(inboxBtns.some((b) => b.text.includes("返回")));
  for (const b of inboxBtns) {
    if (b.callback_data) assert.ok(Buffer.byteLength(b.callback_data, "utf8") <= 64, b.callback_data);
  }

  // Tap job -> details + 停止 button
  tap(jobBtns[0].callback_data!);
  await c.until(() => assert.equal(c.calls.filter((x) => x.method === "editMessageText").length, 2));
  const jobBtns2 = buttonsOf(c.calls.at(-1)!.body);
  const stopAskBtn = jobBtns2.find((b) => b.callback_data?.startsWith("nav:stopask:"))!;
  assert.ok(stopAskBtn);

  // Tap 停止 -> confirmation card ONLY (job still active, not cancelled!)
  tap(stopAskBtn.callback_data!);
  await c.until(() => assert.equal(c.calls.filter((x) => x.method === "editMessageText").length, 3));
  assert.match(String(c.calls.at(-1)!.body.text), /确定要停止/);
  const statusBefore = String(c.db.prepare("SELECT status FROM inbox WHERE id=10").get()?.status);
  assert.ok(statusBefore === "pending" || statusBefore === "running", statusBefore);

  // #1 Actually click 确认停止 -> job status becomes 'cancelled', updated in place!
  const confirmBtn = buttonsOf(c.calls.at(-1)!.body).find((b) => b.callback_data?.startsWith("cb:confirm:"))!;
  assert.ok(confirmBtn);
  tap(confirmBtn.callback_data!);
  await c.until(() => assert.equal(c.calls.filter((x) => x.method === "editMessageText").length, 4));
  assert.equal(c.db.prepare("SELECT status FROM inbox WHERE id=10").get()?.status, "cancelled");
  assert.match(String(c.calls.at(-1)!.body.text), /已停止/);

  // Repeated click on confirm -> stays cancelled, updated in place with expired/handled notice
  tap(confirmBtn.callback_data!);
  await c.until(() => assert.equal(c.calls.filter((x) => x.method === "editMessageText").length, 5));
  assert.match(String(c.calls.at(-1)!.body.text), /过期|已执行/);
  assert.equal(c.db.prepare("SELECT status FROM inbox WHERE id=10").get()?.status, "cancelled");

  // #6 Out-of-range page number clamps to last page (never 第 100/2 页)
  tap("nav:p:inbox:99");
  await c.until(() => assert.equal(c.calls.filter((x) => x.method === "editMessageText").length, 6));
  assert.match(String(c.calls.at(-1)!.body.text), /第 2\/2 页/);

  // Back -> inbox stays in same message
  const backToInbox = buttonsOf(c.calls.at(-1)!.body).find((b) => b.text.includes("返回"))!;
  tap(backToInbox.callback_data!);
  await c.until(() => assert.equal(c.calls.filter((x) => x.method === "editMessageText").length, 7));
  // Still only 1 sendMessage total!
  assert.equal(c.calls.filter((x) => x.method === "sendMessage").length, 1);

  // Expired nav token -> friendly message + 返回
  installTelegramActionTables(c.db);
  const expiredTok = createNavToken(c.db, {
    bot: "123",
    chat: "7",
    kind: "mem",
    target: "notes/gone.md",
    ttlMs: -1000,
  });
  tap(`nav:mem:${expiredTok}`);
  await c.until(() => assert.equal(c.calls.filter((x) => x.method === "editMessageText").length, 8));
  assert.match(String(c.calls.at(-1)!.body.text), /过期/);

  // Non-manager click does NOTHING
  const editsBefore = c.calls.length;
  tap(inboxBtn.callback_data!, "8", 9001, "cb-nonmgr");
  const pollsBefore = c.polled();
  await c.until(() => assert.ok(c.polled() > pollsBefore + 1));
  assert.equal(c.calls.length, editsBefore);

  // Forged dangerous callbacks do NOTHING
  for (const bad of [
    "nav:approve:1",
    "nav:deny:1",
    "nav:grant:G1",
    "nav:revoke:G1",
    "nav:memdel:notes/a.md",
    "nav:check:on",
    "nav:check:now",
    "nav:resolve:1",
    "nav:stop:10",
  ]) {
    tap(bad);
  }
  const pollsAfter = c.polled();
  await c.until(() => assert.ok(c.polled() > pollsAfter + 1));
  assert.equal(c.db.prepare("SELECT status FROM inbox WHERE id=9").get()?.status, "pending");
  assert.equal(c.requests.length, reqBefore);

  await h.close();
});

test("Batch E #2 & #4: job detail reuses openTask with Chinese status; bare /words attaches fallback read-only buttons", async (t) => {
  const c = setupNavHost(t, { AOA_WORDS: "on" });
  const h = await c.boot();
  await c.until(() => assert.ok(c.polled() > 1));

  // #2: Done job shows Chinese status and openTask content
  const jid = enqueue(c.db, "words", { kind: "quiz" });
  c.db.prepare("UPDATE inbox SET status='done' WHERE id=?").run(jid);
  mail(c.db, jid, "info", "词汇练习结果内容", "words");

  let updateId = 300;
  const tap = (data: string) => {
    const id = ++updateId;
    c.updates.push({
      update_id: id,
      callback_query: {
        id: `cb-${id}`,
        data,
        from: { id: 7, is_bot: false },
        message: { message_id: 9003, chat: { id: 7, type: "private" } },
      },
    } as { update_id: number });
  };

  tap(`nav:job:${jid}`);
  await c.until(() => assert.equal(c.calls.length, 1));
  assert.match(String(c.calls[0].body.text), /词汇练习结果内容/);
  assert.match(String(c.calls[0].body.text), /已完成/);
  assert.doesNotMatch(String(c.calls[0].body.text), /· done\b/);

  // #4: Bare /words returns reply with fallback buttons generated from zero-arg read-only manager actions
  c.telegram(++updateId, "/words");
  await c.until(() => assert.equal(c.calls.length, 2));
  const wordsBtns = buttonsOf(c.calls[1].body);
  assert.ok(wordsBtns.length > 0, "expected fallback buttons on bare /words");
  for (const b of wordsBtns) {
    assert.ok(b.callback_data?.startsWith("cb:run:"));
    assert.ok(Buffer.byteLength(b.callback_data!, "utf8") <= 64);
  }
  // Clicking a fallback button works with 0 model calls
  const reqBefore = c.requests.length;
  tap(wordsBtns[0].callback_data!);
  await c.until(() => assert.equal(c.calls.length, 3));
  assert.equal(c.requests.length, reqBefore);

  await h.close();
});

test("Batch E #4: router attaches fallbackAppButtons for a third app without reply_markup and preserves custom markup", () => {
  const db = new DatabaseSync(":memory:");
  installTelegramActionTables(db);
  const registry = new TelegramActionRegistry();
  for (const spec of [
    {
      id: "demo.home",
      app: "demo",
      slash: "/demo",
      description: "演示首页",
      risk: "read" as const,
      scope: "manager" as const,
      acceptsArgs: false,
    },
    {
      id: "demo.status",
      app: "demo",
      slash: "/demo status",
      description: "查看状态",
      risk: "read" as const,
      scope: "manager" as const,
      acceptsArgs: false,
    },
    {
      id: "custom.home",
      app: "custom",
      slash: "/custom",
      description: "自定义首页",
      risk: "read" as const,
      scope: "manager" as const,
      acceptsArgs: false,
    },
  ]) {
    registry.register(spec);
  }

  const appReceivers = new Map([
    [
      "demo",
      {
        app: "demo",
        help: "/demo",
        accept: (input: { text: string }) => ({
          app: "demo",
          managed: true,
          kind: "reply" as const,
          job: null,
          body: input.text === "/demo status" ? "状态正常" : "演示欢迎页",
        }),
        finished: (): boolean => false,
        scheduled: (): number[] => [],
        message: () => ({ text: "" }),
      },
    ],
    [
      "custom",
      {
        app: "custom",
        help: "/custom",
        accept: () => ({
          app: "custom",
          managed: true,
          kind: "rich" as const,
          job: null,
          body: encodeRichMessage({
            text: "自定义页面",
            reply_markup: { inline_keyboard: [[{ text: "自有按钮", callback_data: "cb:own" }]] },
          }),
        }),
        finished: (): boolean => false,
        scheduled: (): number[] => [],
        message: () => ({ text: "" }),
      },
    ],
  ]);

  const router = createTelegramRouter({
    db,
    registry,
    appReceivers,
    coreExecute: () => undefined,
    openTask: () => ({ app: "core", managed: true, kind: "reply", job: null, body: "" }),
  });

  const demoReply = router.accept({
    chat: "7",
    binding: "tg:bot",
    key: "k1",
    manager: true,
    text: "/demo",
  });
  assert.equal(demoReply?.kind, "rich");
  const demoPayload = decodeRichMessage(demoReply!.body);
  const demoBtns = demoPayload?.reply_markup?.inline_keyboard.flat() ?? [];
  assert.ok(demoBtns.some((b) => b.callback_data === "cb:run:demo.status"));

  const tapReply = router.acceptCallback({
    callbackId: "cb1",
    chat: "7",
    binding: "tg:bot",
    key: "k2",
    manager: true,
    data: "cb:run:demo.status",
    messageId: 42,
  });
  assert.equal(tapReply?.kind, "rich");
  assert.equal(tapReply?.editMessageId, 42);
  const tapPayload = decodeRichMessage(tapReply!.body);
  assert.equal(tapPayload?.text, "状态正常");
  const backBtn = tapPayload?.reply_markup?.inline_keyboard.flat().find((b) => b.text.includes("返回"));
  assert.equal(backBtn?.callback_data, "cb:run:demo.home");
  const homeAgain = router.acceptCallback({
    callbackId: "cb2",
    chat: "7",
    binding: "tg:bot",
    key: "k3",
    manager: true,
    data: backBtn!.callback_data!,
    messageId: 42,
  });
  assert.equal(homeAgain?.kind, "rich");
  assert.equal(homeAgain?.editMessageId, 42);
  const homeAgainBtns = decodeRichMessage(homeAgain!.body)?.reply_markup?.inline_keyboard.flat() ?? [];
  assert.ok(homeAgainBtns.some((b) => b.callback_data === "cb:run:demo.status"));

  const customReply = router.accept({
    chat: "7",
    binding: "tg:bot",
    key: "k3",
    manager: true,
    text: "/custom",
  });
  const customPayload = decodeRichMessage(customReply!.body);
  assert.deepEqual(customPayload?.reply_markup?.inline_keyboard, [
    [{ text: "自有按钮", callback_data: "cb:own" }],
  ]);
  db.close();
});

test("Batch E nav: memory uses opaque short tokens, outbox preserves terminal unread state, bot thread rejects forged local ID", async (t) => {
  const c = setupNavHost(t, { AOA_WORDS: "on" });
  const h = await c.boot();
  await c.until(() => assert.ok(c.polled() > 1));

  writeMemory(c.db, {
    path: "notes/very/deeply/nested/folder/long_preference_filename_entry.md",
    kind: "note",
    summary: "深层笔记",
    content: "DEEP_SECRET_MEMORY_CONTENT",
  });

  const jid = enqueue(c.db, "words", { kind: "chat_task" });
  c.db.prepare("UPDATE inbox SET status='done' WHERE id=?").run(jid);
  mail(c.db, jid, "info", "未读测试结果", "words");

  let updateId = 100;
  const tap = (data: string) => {
    const id = ++updateId;
    c.updates.push({
      update_id: id,
      callback_query: {
        id: `cb-${id}`,
        data,
        from: { id: 7, is_bot: false },
        message: { message_id: 9002, chat: { id: 7, type: "private" } },
      },
    } as { update_id: number });
  };

  // Memory list -> button callback_data <= 64 bytes and does NOT contain raw path
  tap("nav:c:alwayson:memory");
  await c.until(() => assert.equal(c.calls.length, 1));
  const memBtn = buttonsOf(c.calls[0].body).find((b) => b.callback_data?.startsWith("nav:mem:"))!;
  assert.ok(memBtn?.callback_data);
  assert.ok(Buffer.byteLength(memBtn.callback_data!, "utf8") <= 64);
  assert.doesNotMatch(memBtn.callback_data!, /long_preference/);

  // Clicking memory button shows full content
  tap(memBtn.callback_data!);
  await c.until(() => assert.equal(c.calls.length, 2));
  assert.match(String(c.calls[1].body.text), /DEEP_SECRET_MEMORY_CONTENT/);

  // Outbox button opens content WITHOUT marking terminal unread state as read
  tap("nav:c:alwayson:outbox");
  await c.until(() => assert.equal(c.calls.length, 3));
  tap(`nav:out:${jid}`);
  await c.until(() => assert.equal(c.calls.length, 4));
  assert.match(String(c.calls[3].body.text), /未读测试结果/);
  assert.equal(c.db.prepare("SELECT status FROM outbox WHERE job_id=?").get(jid)?.status, "unread");

  // Forged local session ID in nav:thr returns 找不到这个会话
  await h.command("bot", "thread new 本地机密");
  const localId = Number(c.db.prepare("SELECT selected_id AS id FROM sm_selection").get()!.id);
  tap(`nav:thr:${localId}`);
  await c.until(() => assert.equal(c.calls.length, 5));
  assert.match(String(c.calls[4].body.text), /找不到这个会话/);

  await h.close();
});

test("Batch E round-2 #1: encodeRichMessage safely truncates 1100 lines, quotes, and emoji for jobs and memory while keeping ← 返回", async (t) => {
  const { encodeRichMessage } = await import("../runtime/telegram-actions.ts");
  const cases = [
    { name: "lines", content: "ab\n".repeat(1100) },
    { name: "quotes", content: '"'.repeat(2600) },
    { name: "emoji", content: "😀".repeat(2100) },
  ];

  for (const tc of cases) {
    const encoded = encodeRichMessage({
      text: tc.content,
      reply_markup: { inline_keyboard: [[{ text: "← 返回", callback_data: "nav:c:alwayson:inbox" }]] },
    });
    assert.ok(encoded.length <= 4000, `${tc.name} encoded json too long: ${encoded.length}`);
    const parsed = JSON.parse(encoded) as { text: string; reply_markup: { inline_keyboard: Array<Array<{ text: string }>> } };
    assert.ok(parsed.text.length <= 4000, `${tc.name} text too long: ${parsed.text.length}`);
    assert.match(parsed.text, /完整内容请到本机查看。/);
    assert.equal(parsed.reply_markup.inline_keyboard[0][0].text, "← 返回");
  }

  const c = setupNavHost(t, { AOA_WORDS: "on" });
  const h = await c.boot();
  await c.until(() => assert.ok(c.polled() > 1));

  let updateId = 300;
  const tap = (data: string) => {
    const id = ++updateId;
    c.updates.push({
      update_id: id,
      callback_query: {
        id: `cb-${id}`,
        data,
        from: { id: 7, is_bot: false },
        message: { message_id: 9010, chat: { id: 7, type: "private" } },
      },
    } as { update_id: number });
  };

  for (const tc of cases) {
    const jid = enqueue(c.db, "words", { kind: "chat_task" });
    c.db.prepare("UPDATE inbox SET status='done' WHERE id=?").run(jid);
    mail(c.db, jid, "info", tc.content, "words");
    const before = c.calls.length;
    tap(`nav:job:${jid}`);
    await c.until(() => assert.equal(c.calls.length, before + 1));
    const sent = c.calls.at(-1)!.body;
    const text = String(sent.text);
    assert.doesNotMatch(text, /^\s*\{[\s\S]*"reply_markup"/);
    assert.match(text, /完整内容请到本机查看。/);
    assert.ok(buttonsOf(sent).some((b) => b.text.includes("返回")));

    writeMemory(c.db, { path: `notes/${tc.name}.md`, kind: "note", summary: tc.name, content: tc.content });
    tap("nav:c:alwayson:memory");
    await c.until(() => assert.equal(c.calls.length, before + 2));
    const memBtn = buttonsOf(c.calls.at(-1)!.body).find(
      (b) => b.callback_data?.startsWith("nav:mem:") && b.text.includes(tc.name),
    );
    assert.ok(memBtn?.callback_data, `missing memory button for ${tc.name}`);
    tap(memBtn!.callback_data!);
    await c.until(() => assert.equal(c.calls.length, before + 3));
    const memSent = c.calls.at(-1)!.body;
    const memText = String(memSent.text);
    assert.doesNotMatch(memText, /^\s*\{[\s\S]*"reply_markup"/);
    assert.match(memText, /完整内容请到本机查看。/);
    assert.ok(buttonsOf(memSent).some((b) => b.text.includes("返回")));
  }

  await h.close();
});

test("Batch E round-2 #2: /words, synthetic app, and /help buttons all return cleanly via ← 返回", async (t) => {
  const c = setupNavHost(t, { AOA_WORDS: "on" });
  const h = await c.boot();
  await c.until(() => assert.ok(c.polled() > 1));

  let updateId = 400;
  const tap = (data: string) => {
    const id = ++updateId;
    c.updates.push({
      update_id: id,
      callback_query: {
        id: `cb-${id}`,
        data,
        from: { id: 7, is_bot: false },
        message: { message_id: 9020, chat: { id: 7, type: "private" } },
      },
    } as { update_id: number });
  };

  // /words -> click every fallback button -> non-home has ← 返回 back to /words with buttons; home keeps buttons
  c.telegram(++updateId, "/words");
  await c.until(() => assert.equal(c.calls.length, 1));
  const wordsStartBtns = buttonsOf(c.calls[0].body);
  assert.ok(wordsStartBtns.length > 0);
  for (const btn of wordsStartBtns) {
    assert.ok(btn.callback_data && Buffer.byteLength(btn.callback_data, "utf8") <= 64);
    const before = c.calls.length;
    tap(btn.callback_data!);
    await c.until(() => assert.equal(c.calls.length, before + 1));
    const detailBtns = buttonsOf(c.calls.at(-1)!.body);
    assert.ok(detailBtns.length > 0, `expected buttons after clicking ${btn.text}`);
    const backBtn = detailBtns.find((b) => b.text.includes("返回"));
    if (backBtn?.callback_data) {
      assert.ok(Buffer.byteLength(backBtn.callback_data, "utf8") <= 64);
      tap(backBtn.callback_data);
      await c.until(() => assert.equal(c.calls.length, before + 2));
      assert.ok(buttonsOf(c.calls.at(-1)!.body).length > 0, `expected buttons after ← 返回 from ${btn.text}`);
    }
  }

  // /help -> 任务/审批 opens buttoned job list (nav:c:alwayson:inbox); every quick button has ← 返回 -> /help
  const beforeHelp = c.calls.length;
  c.telegram(++updateId, "/help");
  await c.until(() => assert.equal(c.calls.length, beforeHelp + 1));
  const helpBtns = buttonsOf(c.calls.at(-1)!.body);
  const inboxQuick = helpBtns.find((b) => b.text.includes("任务"));
  assert.equal(inboxQuick?.callback_data, "nav:c:alwayson:inbox");
  for (const btn of helpBtns) {
    if (btn.callback_data === "nav:c:alwayson:inbox") continue;
    assert.ok(btn.callback_data && Buffer.byteLength(btn.callback_data, "utf8") <= 64);
    const before = c.calls.length;
    tap(btn.callback_data!);
    await c.until(() => assert.equal(c.calls.length, before + 1));
    const backBtn = buttonsOf(c.calls.at(-1)!.body).find((b) => b.text.includes("返回"));
    assert.ok(backBtn?.callback_data, `missing ← 返回 after clicking /help button ${btn.text}`);
    tap(backBtn!.callback_data!);
    await c.until(() => assert.equal(c.calls.length, before + 2));
    assert.match(String(c.calls.at(-1)!.body.text), /命令/);
    assert.ok(buttonsOf(c.calls.at(-1)!.body).length > 0);
  }

  await h.close();
});

for (const chat of ["on", "off"])
  test(`手机上看不到本机会话标题，也切不动本机会话 · 远程私聊 ${chat}`, async (t) => {
    const c = setupNavHost(t, { AOA_TELEGRAM_CHAT: chat });
    const h = await c.boot();
    await h.command("bot", "thread new 本机私密标题甲");
    await h.command("bot", "thread new 本机私密标题乙");
    await c.until(() => assert.ok(c.polled() > 1));
    const local = () => [
      c.db.prepare("SELECT selected_id FROM sm_selection").get(),
      c.db.prepare("SELECT id,last_seen_event_id FROM sm_sessions ORDER BY id").all(),
    ];
    const before = local();
    let updateId = 0;
    const ask = async (send: () => void) => {
      const from = c.calls.length;
      send();
      await c.until(() => assert.ok(c.calls.length > from));
      return String(c.calls.at(-1)!.body.text);
    };
    const say = (text: string) => ask(() => c.telegram(++updateId, text));
    const tap = (data: string) =>
      ask(() =>
        c.updates.push({
          update_id: ++updateId,
          callback_query: {
            id: `t${updateId}`,
            data,
            from: { id: 7, is_bot: false },
            message: { message_id: 9001, chat: { id: 7, type: "private" } },
          },
        } as { update_id: number }),
      );
    const off = "远程对话未开启，手机上没有话题可以查看或切换。";
    const switched = await say("/bot thread 1");
    assert.equal(switched, chat === "on" ? "找不到这个会话" : off);
    for (const reply of [
      await say("/bot thread"),
      await tap("cb:run:core.thread"),
      await tap("nav:h:core.thread"),
      await tap("nav:c:bot:thread"),
    ])
      assert.match(reply, chat === "on" ? /还没有远程话题/ : new RegExp(off));
    for (const reply of [await say("/bot"), await tap("nav:g:bot")])
      assert.match(reply, chat === "on" ? /thread：发 \/bot thread 查看/ : /thread：远程对话未开启/);
    await say("/agent main context");
    await tap("nav:ags:main:context");
    for (const item of ["identity", "goal"]) await tap(`nav:c:bot:${item}`);
    for (const item of ["heartbeat", "wake", "timer", "check", "inbox", "outbox", "memory", "permission"])
      await tap(`nav:c:alwayson:${item}`);
    for (const text of ["/alwayson", "/agent", "/agent main", "/agent main prompt", "/help"]) await say(text);
    assert.doesNotMatch(JSON.stringify(c.calls), /本机私密标题/);
    assert.deepEqual(local(), before);

    assert.match(await h.command("bot"), /本机私密标题乙/);
    assert.match(await h.command("bot", "thread"), /本机私密标题甲/);
    assert.match(await h.command("agent", "main context"), /本机私密标题乙/);
    if (chat === "off") return;
    assert.match(await say("/bot new 手机话题"), /已开启新话题/);
    const id = /#(\d+)/.exec(await say("/bot thread"))![1];
    assert.match(await say(`/bot thread ${id}`), /已切换到会话.*手机话题/);
    assert.match(await tap("cb:run:core.thread"), /手机话题/);
    assert.match(await tap("nav:c:bot:thread"), /手机话题/);
    assert.deepEqual(local()[0], before[0]);
  });
