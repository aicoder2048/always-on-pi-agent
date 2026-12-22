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

test("私有站点按需发布 HTML 避免漏发按钮，且 Tailscale 断线/后启动时告警并自动恢复", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "news-delivery-site-"));
  const cwd = process.cwd(),
    env = process.env;
  process.chdir(dir);
  process.env = { ...env, TELEGRAM_BOT_TOKEN: "111:stub", AOA_NEWS_TTS: "off" };
  const db = openDb(":memory:");
  let now = Date.now();
  setNewsClock(db, () => now);
  installGoals(db, "demo");
  let runSeq = 0;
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
              title: "实验进展",
              excerpt: "正文机密细节不可泄露。",
              published: null,
              fetched: now,
              fingerprint: `fp-${++runSeq}`,
            },
          ];
    },
    async pick() {
      return { kind: "new", question: `问题 ${runSeq}`, why: "新数据", needed: "数据", leads: ["S1"] };
    },
    async write() {
      return { kind: "report", summary: "核心结论。", changes: "首次记录。", sources: ["S1"] };
    },
  });

  const sent: Array<{ text: string; reply_markup?: unknown }> = [];
  let cursor = 0;
  let messages: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/sendMessage")) {
      sent.push(JSON.parse(String(init.body)));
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

  const domain = "mac.private.ts.net";
  const config = parseTelegram({ chatIds: ["42"], notify: true, tailscaleReports: domain });
  const warnings: string[] = [];
  let serveAttempts = 0;
  let releaseRetry!: () => void;
  const retryGate = new Promise<void>((resolve) => {
    releaseRetry = resolve;
  });
  let siteUp!: () => void;
  const siteReady = new Promise<void>((resolve) => {
    siteUp = resolve;
  });

  const delivery = createDelivery(db, news, process.env, {
    warn: (msg) => warnings.push(msg),
    retryDelayMs: 10,
    async serve(_site, host, signal, setOrigin) {
      serveAttempts++;
      if (serveAttempts === 1) {
        throw new Error("Tailscale Stopped");
      }
      await retryGate;
      if (signal.aborted) return;
      setOrigin("https://" + host);
      siteUp();
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    },
  });
  const telegram = openTelegram(db, config, [delivery.telegram]);
  delivery.startSite(domain);
  t.after(async () => {
    releaseRetry();
    await telegram.close();
    await delivery.close();
    await news.close();
    db.close();
    process.env = env;
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  });

  // 1. Tailscale 首次启动失败 → TUI 收到告警，且简报完成提示包含非敏感诊断提示（无正文、无域名）
  await t.waitFor(() => assert.equal(warnings.length, 1), { timeout: 2000 });
  assert.match(warnings[0], /Tailscale/);
  telegram.poll();
  await telegram.idle();

  messages = ["/news 固态电池"];
  telegram.poll();
  await telegram.idle();
  news.poll();
  await news.idle();
  telegram.poll();
  await telegram.idle();
  const downNotice = sent.at(-1)!;
  assert.match(downNotice.text, /本地报告 #1/);
  assert.match(downNotice.text, /Tailscale/);
  assert.equal(downNotice.reply_markup, undefined);
  assert.doesNotMatch(JSON.stringify(downNotice), /正文机密细节|mac\.private\.ts\.net/);

  // 2. Tailscale 恢复上线 → 自动重连，无需重启 Pi；新简报即使未先调用 delivery.poll() 也按需发布并附可点击 HTML 按钮
  releaseRetry();
  await siteReady;
  assert.equal(delivery.error(), "");
  assert.match(telegram.status(), /私有网页已连接/);

  messages = ["/news 人形机器人"];
  telegram.poll();
  await telegram.idle();
  news.poll();
  await news.idle();
  // Intentionally do NOT call delivery.poll() before telegram.poll() to verify on-demand ensurePublished!
  telegram.poll();
  await telegram.idle();

  const okNotice = sent.at(-1)!;
  assert.ok(okNotice.reply_markup, "expected clickable inline keyboard button");
  assert.ok(JSON.stringify(okNotice.reply_markup).includes(`https://${domain}/2.html`));
  assert.ok(JSON.stringify(okNotice.reply_markup).includes(`https://${domain}/index.html`));
  assert.match(readFileSync("context/apps/news/reports/2.html", "utf8"), /核心结论/);
  assert.doesNotMatch(JSON.stringify(okNotice), /正文机密细节/);
});
