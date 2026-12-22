import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openDb } from "../../../runtime/db.ts";
import { goalsCommand, installGoals } from "../../../core/goals.ts";
import { setNewsClock } from "../clock.ts";
import { createDelivery } from "../delivery.ts";
import { createNews } from "../engine.ts";
import { openTelegram } from "../../../channels/telegram/index.ts";
import { parseTelegram } from "../../../channels/telegram/config.ts";

test("模拟 Telegram 管理私聊 → 本地授权 → 定时选题 → 网页和回执，重启不重复、不读走 Outbox", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "news-delivery-"));
  const cwd = process.cwd(),
    env = process.env;
  process.chdir(dir);
  process.env = {
    ...env,
    TELEGRAM_BOT_TOKEN: "111:stub",
    AOA_NEWS_TTS: "off",
  };
  const db = openDb(":memory:");
  let now = Date.now();
  setNewsClock(db, () => now);
  installGoals(db, "demo");
  await goalsCommand(db, "new 跟踪机器人", async () => "", false);
  const news = createNews(db, "test", {
    name: "mock",
    model: "stub",
    async search(r) {
      return r.pick
        ? []
        : [
            {
              id: "S1",
              url: "https://example.org/",
              origin: "https://example.org/",
              title: "新实验",
              excerpt: "十次成功九次。",
              published: null,
              fetched: now,
              fingerprint: "a",
            },
          ];
    },
    async pick() {
      return { kind: "new", question: "抓得稳吗？", why: "有数据", needed: "实验", leads: ["S1"] };
    },
    async write() {
      return { kind: "report", summary: "十次成功九次。", changes: "第一次看到数据。", sources: ["S1"] };
    },
  });
  const sent: string[] = [];
  let cursor = 0;
  let messages: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/sendMessage")) {
      sent.push(JSON.parse(String(init.body)).text);
      return Response.json({ ok: true });
    }
    assert.ok(url.endsWith("/getUpdates"));
    const result = messages.map((text) => ({
      update_id: ++cursor,
      message: {
        message_id: cursor,
        chat: { type: "private", id: 42 },
        from: { id: 42, is_bot: false },
        text,
      },
    }));
    messages = [];
    return Response.json({ ok: true, result });
  });
  const config = parseTelegram({ chatIds: ["42"], notify: true });
  let telegram: ReturnType<typeof openTelegram>;
  const status = () => telegram?.status() ?? "";
  let delivery = createDelivery(db, news, process.env, status);
  telegram = openTelegram(db, config, [delivery.telegram]);
  t.after(async () => {
    await telegram.close();
    await delivery.close();
    await news.close();
    db.close();
    process.env = env;
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  });
  assert.match(delivery.status(), /Telegram 等待首次轮询/);
  const poll = async (...args: string[]) => {
    messages = args;
    delivery.poll();
    telegram.poll();
    await Promise.all([delivery.idle(), telegram.idle()]);
  };
  await poll("/news 过期积压");
  assert.match(delivery.status(), /Telegram 收件与回执已开启/);
  await poll("/interest add robot", "/news grant G1 7 3 1 flex", "/timer every 2h");
  assert.equal(db.prepare("SELECT count(*) n FROM news_grants").get()?.n, 0);
  assert.match(sent.at(-1)!, /flex/);
  news.command("news", "grant G1 7 3 1 flex");
  await poll("/timer every 2h");
  assert.match(sent.at(-1)!, /2h/);
  now += 7200000;
  news.poll();
  await news.idle();
  await poll();
  assert.match(sent.at(-1)!, /抓得稳吗/);
  assert.doesNotMatch(sent.join(""), /十次成功|stub|context\//);
  assert.match(readFileSync("context/apps/news/reports/index.html", "utf8"), /抓得稳吗/);
  assert.match(readFileSync("context/apps/news/reports/1.html", "utf8"), /十次成功九次/);
  assert.equal(delivery.archive.published("/2.html"), undefined);
  const before = sent.length;
  await telegram.close();
  await delivery.close();
  delivery = createDelivery(db, news, process.env, status);
  telegram = openTelegram(db, config, [delivery.telegram]);
  assert.equal(delivery.error(), "");
  await poll();
  assert.equal(sent.length, before);
  assert.equal(db.prepare("SELECT count(*) n FROM outbox WHERE status='unread'").get()?.n, 1);
});
