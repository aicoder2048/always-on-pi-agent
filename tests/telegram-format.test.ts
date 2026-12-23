import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatTelegramMarkdown } from "../runtime/telegram-format.ts";
import { connectTelegram } from "../runtime/telegram.ts";
import { openDb } from "../runtime/db.ts";

function sliceEntity(text: string, entity: { offset: number; length: number }) {
  return text.slice(entity.offset, entity.offset + entity.length);
}

test("UTF-16 偏移：表情符号、中文与粗体混排不串位", () => {
  const input = "🎉 你好 **重点** 和 🚀 **世界**！";
  const result = formatTelegramMarkdown(input);
  assert.equal(result.text, "🎉 你好 重点 和 🚀 世界！");
  assert.equal(result.entities.length, 2);
  assert.equal(result.entities[0].type, "bold");
  assert.equal(sliceEntity(result.text, result.entities[0]), "重点");
  assert.equal(result.entities[1].type, "bold");
  assert.equal(sliceEntity(result.text, result.entities[1]), "世界");
  assert.equal("parse_mode" in result, false);
});

test("标题转为 bold 并去掉前导 # 和空白", () => {
  const input = "# 一级标题\n### 三级 **重点**\n普通正文";
  const result = formatTelegramMarkdown(input);
  assert.equal(result.text, "一级标题\n三级 重点\n普通正文");
  assert.deepEqual(
    result.entities.map((e) => ({ type: e.type, text: sliceEntity(result.text, e) })),
    [
      { type: "bold", text: "一级标题" },
      { type: "bold", text: "三级 重点" },
    ],
  );
});

test("未配对的 ** 保持原样", () => {
  const input = "这里有 **未闭合 的星号";
  const result = formatTelegramMarkdown(input);
  assert.equal(result.text, input);
  assert.deepEqual(result.entities, []);
});

test("** 内侧紧邻空白时不视为粗体，保持原样", () => {
  const input = "2 ** 3 ** 4";
  const result = formatTelegramMarkdown(input);
  assert.equal(result.text, input);
  assert.deepEqual(result.entities, []);
});

test("格式化结果为空或仅空白时退回原文", () => {
  const emptyFence = "```\n```";
  assert.deepEqual(formatTelegramMarkdown(emptyFence), { text: emptyFence, entities: [] });

  const bareHeading = "#  ";
  assert.deepEqual(formatTelegramMarkdown(bareHeading), { text: bareHeading, entities: [] });
});

test("粗体包裹行内代码时不产生重叠 entity", () => {
  const onlyCode = "**`x`**";
  const res1 = formatTelegramMarkdown(onlyCode);
  assert.equal(res1.text, "x");
  assert.deepEqual(res1.entities, [{ type: "code", offset: 0, length: 1 }]);

  const mixed = "**a `x` b**";
  const res2 = formatTelegramMarkdown(mixed);
  assert.equal(res2.text, "a x b");
  assert.deepEqual(
    res2.entities.map((e) => ({ type: e.type, text: sliceEntity(res2.text, e) })),
    [
      { type: "bold", text: "a " },
      { type: "code", text: "x" },
      { type: "bold", text: " b" },
    ],
  );
  // Assert zero pairwise overlap
  for (let i = 1; i < res2.entities.length; i += 1) {
    assert.ok(res2.entities[i - 1].offset + res2.entities[i - 1].length <= res2.entities[i].offset);
  }
});

test("代码块与行内代码里的 ** 和语法保持原样", () => {
  const input = [
    "看行内 `**x**` 和代码块：",
    "```ts",
    "const s = '**bold**';",
    "# not heading",
    "```",
  ].join("\n");
  const result = formatTelegramMarkdown(input);
  assert.equal(result.text, "看行内 **x** 和代码块：\nconst s = '**bold**';\n# not heading");
  assert.equal(result.entities.length, 2);
  assert.equal(result.entities[0].type, "code");
  assert.equal(sliceEntity(result.text, result.entities[0]), "**x**");
  assert.equal(result.entities[1].type, "pre");
  assert.equal(result.entities[1].language, "ts");
  assert.equal(sliceEntity(result.text, result.entities[1]), "const s = '**bold**';\n# not heading");
});

test("链接仅允许 http 和 https，其他协议保持原样", () => {
  const input =
    "安全 [甲](https://example.com) 与 [乙](http://example.org/a)；拦截 [丙](javascript:alert(1)) 与 [丁](file:///etc/passwd)";
  const result = formatTelegramMarkdown(input);
  assert.equal(
    result.text,
    "安全 甲 与 乙；拦截 [丙](javascript:alert(1)) 与 [丁](file:///etc/passwd)",
  );
  assert.deepEqual(
    result.entities.map((e) => ({ type: e.type, text: sliceEntity(result.text, e), url: e.url })),
    [
      { type: "text_link", text: "甲", url: "https://example.com" },
      { type: "text_link", text: "乙", url: "http://example.org/a" },
    ],
  );
});

test("超长截断不拆分代理对且不产生越界 entity", () => {
  const input = "**" + "🎉".repeat(20) + "末尾**";
  const result = formatTelegramMarkdown(input, 15);
  assert.ok(result.text.length <= 15);
  // Ensure trailing code unit is not a dangling high surrogate
  const last = result.text.charCodeAt(result.text.length - 1);
  assert.equal(last >= 0xd800 && last <= 0xdbff, false);
  for (const entity of result.entities) {
    assert.ok(entity.offset >= 0);
    assert.ok(entity.length > 0);
    assert.ok(entity.offset + entity.length <= result.text.length);
  }
});

test("runtime/telegram.ts 仅对 core 聊天回复应用 entities 格式化，应用推送不受影响", async (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), "tg-format-"));
  const db = openDb(":memory:");
  const old = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = "123:fake";
  t.after(() => {
    db.close();
    if (old === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = old;
    rmSync(dir, { recursive: true, force: true });
  });
  const cfgPath = join(dir, "channels.json");
  writeFileSync(
    cfgPath,
    JSON.stringify({
      telegram: { chatIds: ["10"], interestChatId: "10", notify: true },
    }),
  );
  let counter = 0;
  let batch: unknown[] = [];
  const sent: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/getUpdates")) return Response.json({ ok: true, result: batch.splice(0) });
    if (url.endsWith("/setMyCommands")) return Response.json({ ok: true, result: true });
    if (url.endsWith("/setMessageReaction")) return Response.json({ ok: true, result: true });
    if (url.endsWith("/sendChatAction")) return Response.json({ ok: true, result: true });
    sent.push(JSON.parse(String(init.body)));
    return Response.json({ ok: true });
  });
  const bot = connectTelegram(
    db,
    {
      apps: ["demo"],
      receivers: [],
      pushes: [{ app: "demo", title: "应用通知" }],
      remote: {
        submit: () => 1,
        finished: () => true,
        result: () => "### 标题\n🎉 **粗体** 回复",
      },
      warn: () => {},
    },
    { AOA_TELEGRAM: "on", AOA_CHANNELS: cfgPath, AOA_TELEGRAM_CHAT: "on" },
  );
  async function poll(...texts: string[]) {
    batch = texts.map((text) => ({
      update_id: ++counter,
      message: { message_id: counter, text, chat: { id: 10, type: "private" }, from: { id: 10, is_bot: false } },
    }));
    bot.poll();
    await bot.idle();
  }
  await poll();
  // Insert an outbox push for demo app
  db.prepare("INSERT INTO outbox(app,kind,body,status,created) VALUES ('demo','note','### **原始推送**','unread',?)").run(
    Date.now(),
  );
  await poll("你好");
  await poll();
  await bot.close();

  const chatReply = sent.find((m) => typeof m.text === "string" && m.text.includes("粗体"));
  assert.ok(chatReply);
  assert.equal(chatReply.text, "标题\n🎉 粗体 回复");
  assert.equal("parse_mode" in chatReply, false);
  assert.ok(Array.isArray(chatReply.entities));
  assert.equal((chatReply.entities as unknown[]).length, 2);

  const pushMsg = sent.find((m) => typeof m.text === "string" && m.text.includes("原始推送"));
  assert.ok(pushMsg);
  assert.equal(pushMsg.text, "应用通知\n### **原始推送**");
  assert.equal("entities" in pushMsg, false);
  assert.equal("parse_mode" in pushMsg, false);
});
