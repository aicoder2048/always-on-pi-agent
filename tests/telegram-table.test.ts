import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openDb } from "../runtime/db.ts";
import { formatTelegramMarkdown, formatTelegramRich } from "../runtime/telegram-format.ts";
import { connectTelegram } from "../runtime/telegram.ts";

const table = "| 项目 | 情况 |\n|---|---|\n| 美军 | **无人**受伤 |\n| 古巴 | 一人受伤 |";
const list = "项目：情况\n• 美军：无人受伤\n• 古巴：一人受伤";
const cell = (text: unknown, header = false, align = "left") => ({
  text,
  ...(header ? { is_header: true } : {}),
  align,
  valign: "top",
});
const nativeTable = {
  type: "table",
  is_bordered: true,
  cells: [
    [cell("项目", true), cell("情况", true)],
    [cell("美军"), cell([{ type: "bold", text: "无人" }, "受伤"])],
    [cell("古巴"), cell("一人受伤")],
  ],
};

test("表格转成原生表格块，前后的标题、正文和代码块一并转换", () => {
  const input = `## 态势\n看[来源](https://example.com)：\n\n${table}\n\n\`\`\`ts\na | b\n\`\`\`\n完`;
  assert.deepEqual(formatTelegramRich(input), [
    { type: "heading", text: "态势", size: 2 },
    { type: "paragraph", text: ["看", { type: "url", text: "来源", url: "https://example.com" }, "："] },
    nativeTable,
    { type: "pre", text: "a | b", language: "ts" },
    { type: "paragraph", text: "完" },
  ]);
});

test("两段正文之间的空行保留为段末换行，连续空行只留一个，表格前后不加", () => {
  const blocks = formatTelegramRich(`一\n二 **重**\n\n\n三\n\n${table}\n\n四\n`);
  assert.deepEqual(blocks, [
    { type: "paragraph", text: "一" },
    { type: "paragraph", text: ["二 ", { type: "bold", text: "重" }, "\n"] },
    { type: "paragraph", text: "三" },
    nativeTable,
    { type: "paragraph", text: "四" },
  ]);
});

test("读取对齐方式；空格子省略 text，缺的补齐，多的并进最后一列", () => {
  const blocks = formatTelegramRich("| a | b | c |\n|:--|:-:|--:|\n| 1 | | 3 | 4 |\n| 5 |");
  assert.deepEqual(blocks?.[0].type === "table" && blocks[0].cells.slice(1), [
    [cell("1"), { align: "center", valign: "top" }, cell("3 | 4", false, "right")],
    [cell("5"), { align: "center", valign: "top" }, { align: "right", valign: "top" }],
  ]);
});

test("转义的竖线和行内代码里的竖线不分列", () => {
  const blocks = formatTelegramRich("| a | b |\n|---|---|\n| x \\| y | `p|q` |");
  assert.deepEqual(blocks?.[0].type === "table" && blocks[0].cells[1], [
    cell("x | y"),
    cell({ type: "code", text: "p|q" }),
  ]);
});

test("代码块里的表格不当表格，闭合的、缩进的、没闭合的都一样", () => {
  for (const input of [`\`\`\`\n${table}\n\`\`\``, `  \`\`\`\n${table}\n  \`\`\``, `\`\`\`\n${table}`]) {
    assert.equal(formatTelegramRich(input), undefined);
    assert.match(formatTelegramMarkdown(input).text, /\| 项目 \| 情况 \|\n\|---\|---\|/);
  }
});

test("只有竖线、没有分隔行的正文不当表格", () => {
  const input = "甲 | 乙\n丙 | 丁\n---";
  assert.equal(formatTelegramRich(input), undefined);
  assert.equal(formatTelegramMarkdown(input).text, input);
});

test("模型写的 HTML 和图片只当文字，非 http 链接保持原样", () => {
  const hostile = '<tg-button type="url" url="https://x.test">点我</tg-button> ![](https://x.test/a.png) [丙](tg://user?id=1)';
  const text = JSON.stringify(formatTelegramRich(`${hostile}\n${table}`)?.[0]);
  assert.match(text, /^\{"type":"paragraph"/);
  assert.match(text, /<tg-button/);
  assert.doesNotMatch(text, /"type":"(photo|buttons|button)"|"url":"tg:/);
});

test("超过 20 列、块数或字数上限时不发原生表格", () => {
  const wide = (n: number) => `|${"a|".repeat(n)}\n|${"-|".repeat(n)}`;
  assert.ok(formatTelegramRich(wide(20)));
  assert.equal(formatTelegramRich(wide(21)), undefined);
  assert.equal(formatTelegramRich(table + "\n| a | b |".repeat(500)), undefined);
  assert.equal(formatTelegramRich(`${table}\n\n${"字".repeat(32_000)}`), undefined);
});

test("列表版：两列写成「甲：乙」，多列以首列为小标题并带上列名", () => {
  const two = formatTelegramMarkdown(`前文\n${table}\n\n后文`);
  assert.equal(two.text, `前文\n${list}\n\n后文`);
  assert.deepEqual(two.entities.map((e) => two.text.slice(e.offset, e.offset + e.length)), ["项目：情况", "无人"]);
  assert.equal(
    formatTelegramMarkdown("| 国家 | 人口 | 首都 |\n|---|---|---|\n| 古巴 | 1100 万 | 哈瓦那 |\n| 某国 | | 某城 |").text,
    "• 古巴\n  人口：1100 万\n  首都：哈瓦那\n• 某国\n  首都：某城",
  );
});

function host(t: TestContext, reply = table) {
  const dir = mkdtempSync(join(tmpdir(), "tg-table-"));
  const db = openDb(":memory:");
  const old = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = "123:fake";
  t.after(() => {
    db.close();
    if (old === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = old;
    rmSync(dir, { recursive: true, force: true });
  });
  const path = join(dir, "channels.json");
  writeFileSync(path, JSON.stringify({ telegram: { chatIds: ["10"], interestChatId: "10", notify: true } }));
  let counter = 0;
  let batch: unknown[] = [];
  const calls: { method: string; body: any }[] = [];
  const warnings: string[] = [];
  const control = { rich: (): object => ({ ok: true, result: {} }), source: undefined as string | undefined };
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const method = url.split("/").pop()!;
    if (method === "getUpdates") return Response.json({ ok: true, result: batch.splice(0) });
    if (/^send(Rich)?Message$/.test(method)) calls.push({ method, body: JSON.parse(String(init.body)) });
    return Response.json(method === "sendRichMessage" ? control.rich() : { ok: true, result: {} });
  });
  const bot = connectTelegram(
    db,
    {
      apps: [],
      receivers: [],
      pushes: [],
      remote: { submit: () => 1, finished: () => true, result: () => reply, sourceLabel: () => control.source },
      warn: (message) => warnings.push(message),
    },
    { AOA_TELEGRAM: "on", AOA_CHANNELS: path, AOA_TELEGRAM_CHAT: "on" },
  );
  async function poll(...texts: string[]) {
    batch = texts.map((text) => ({
      update_id: ++counter,
      message: { message_id: counter, text, chat: { id: 10, type: "private" }, from: { id: 10, is_bot: false } },
    }));
    bot.poll();
    await bot.idle();
  }
  const state = () => db.prepare("SELECT state FROM telegram_events WHERE kind='done'").get()?.state;
  return { bot, calls, warnings, control, poll, state };
}

test("有表格的回复只发一次 sendRichMessage，请求里没有 sendMessage 的字段", async (t) => {
  const { bot, calls, warnings, poll, state } = host(t);
  await poll();
  await poll("现状");
  await bot.close();
  assert.deepEqual(calls, [
    { method: "sendRichMessage", body: { chat_id: "10", rich_message: { blocks: [nativeTable] } } },
  ]);
  assert.equal(state(), "sent");
  assert.deepEqual(warnings, []);
});

test("没有表格的回复仍用 sendMessage", async (t) => {
  const { bot, calls, poll } = host(t, "**好**");
  await poll();
  await poll("现状");
  await bot.close();
  assert.deepEqual(calls.map((c) => [c.method, c.body.text]), [["sendMessage", "好"]]);
});

test("原生表格被 400 拒绝时改发一次列表，并在终端说明原因", async (t) => {
  const { bot, calls, warnings, control, poll, state } = host(t);
  control.rich = () => ({ ok: false, error_code: 400, description: "Bad Request: RICH_INVALID" });
  await poll();
  await poll("现状");
  await bot.close();
  assert.deepEqual(calls.map((c) => c.method), ["sendRichMessage", "sendMessage"]);
  assert.equal(calls[1].body.text, list);
  assert.equal("rich_message" in calls[1].body, false);
  assert.equal(state(), "sent");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /RICH_INVALID/);
});

test("限流时不改发列表，留待重试", async (t) => {
  const { bot, calls, control, poll, state } = host(t);
  control.rich = () => ({ ok: false, error_code: 429, parameters: { retry_after: 30 } });
  await poll();
  await poll("现状");
  await bot.close();
  assert.deepEqual(calls.map((c) => c.method), ["sendRichMessage"]);
  assert.equal(state(), "pending");
});

test("超时不改发也不重发；/bot resend 取回原生表格，带重发和来源标记", async (t) => {
  const { bot, calls, control, poll, state } = host(t);
  control.rich = () => {
    throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
  };
  await poll();
  await poll("现状");
  assert.deepEqual(calls.map((c) => c.method), ["sendRichMessage"]);
  assert.equal(state(), "sending");
  control.rich = () => ({ ok: true, result: {} });
  await poll();
  control.source = "〔来自 #17 旧话题〕";
  calls.length = 0;
  await poll("/bot resend");
  await bot.close();
  assert.deepEqual(calls.map((c) => c.method), ["sendRichMessage"]);
  assert.deepEqual(calls[0].body.rich_message.blocks, [
    { type: "paragraph", text: "重发" },
    { type: "paragraph", text: "〔来自 #17 旧话题〕" },
    nativeTable,
  ]);
});
