import assert from "node:assert/strict";
import { article as sampleArticle } from "./fixtures/article.ts";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRuntime, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { installGoals, goalsCommand } from "../../../core/goals.ts";
import { openDb } from "../../../runtime/db.ts";
import { installed } from "../../../runtime/registry.ts";
import { setNewsClock } from "../clock.ts";
import { createNews } from "../engine.ts";
import { loadTts } from "../config.ts";
import { loadRetrieval, parseRetrieval } from "../retrieval.ts";
import { end, fixture, validReplies } from "./fixtures/last30days.ts";

const defaults = "last30days/hn,last30days/devto,last30days/v2ex,last30days/juejin";
const file = "context/apps/news/config.json";
const config = { engine: "last30days", sources: ["hn"], agentReach: true };

async function workspace(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "news-skills-"));
  const cwd = process.cwd();
  const env = process.env;
  const db = openDb(":memory:");
  t.after(() => {
    process.chdir(cwd);
    process.env = env;
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  for (const path of ["apps/news/prompts", "apps/news/config.json", "core/models"])
    cpSync(path, join(dir, path), { recursive: true });
  process.chdir(dir);
  mkdirSync("context/apps/news", { recursive: true });
  process.env = { ...env };
  delete process.env.AOA_NEWS;
  delete process.env.AOA_NEWS_SOURCE;
  const requests = fixture(t, validReplies());
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
  });
  const faux = fauxProvider();
  runtime.registerNativeProvider(faux.provider);
  await runtime.refresh({ allowNetwork: false });
  const registry = new ModelRegistry(runtime);
  t.mock.method(registry, "find", () => faux.getModel());
  t.mock.method(globalThis, "fetch", async () => {
    throw new Error("禁止外部请求");
  });
  installGoals(db, "bird");
  let now = end * 1000;
  setNewsClock(db, () => now);
  const start = () => createNews(db, "test", undefined, registry, {
      resolve: async () => [],
      open: async () => assert.fail("不该连接"),
    });
  const brief = () =>
    faux.setResponses(
      [
        { kind: "terms", terms: ["robot", "robot arm", "机器人"], why: "从宽到窄" },
        {
          kind: "brief",
          title: "机械臂近况",
          summary: "机械臂有新讨论。",
          topics: [{ title: "照度变化", what: "有新试验。", why: "影响抓取。", sources: ["S1"] }],
          coverage: "只看公开帖子。",
        },
      ].map((value) => fauxAssistantMessage(JSON.stringify(value))),
    );
  const answer = (sources: string[]) =>
    faux.setResponses([
      fauxAssistantMessage(
        JSON.stringify({
          kind: "report",
          summary: "机械臂研究",
          article: sampleArticle(sources),
          changes: "新材料",
          sources,
        }),
      ),
    ]);
  return {
    db,
    start,
    requests,
    answer,
    brief,
    advance() {
      now += 86400000;
    },
  };
}

test("默认可直接 /news，四源技能与主模型共用任务号并生成一份简报", async (t) => {
  const { db, start, requests, brief } = await workspace(t);
  const active = () => installed().find((e) => e.id === "news")?.active;
  assert.equal(active(), true);
  process.env.AOA_NEWS = "off";
  assert.equal(active(), false);
  delete process.env.AOA_NEWS;
  const news = start();
  assert.equal(news.adapter.source, defaults);
  assert.equal(news.adapter.blocked, undefined);
  assert.match(news.command("news", "help"), /last30days\/hn/);
  news.command("interest", "add robot");
  assert.equal(requests().length, 0);
  assert.match(news.command("news", "", "manual"), /任务 #1/);
  assert.match(news.command("news", "", "manual"), /任务 #1/);
  brief();
  news.poll();
  await news.idle();
  assert.equal(requests().length, 12);
  const run = db.prepare("SELECT outcome, reason FROM news_runs").get()!;
  assert.equal(run.outcome, "report", String(run.reason));
  assert.match(String(db.prepare("SELECT body FROM news_reports").get()?.body), /主题 · 照度变化/);
  assert.equal(db.prepare("SELECT count(*) n FROM news_fetches WHERE job_id=1 AND state='done'").get()?.n, 4);
  assert.equal(db.prepare("SELECT count(*) n FROM model_calls WHERE ref='1'").get()?.n, 2);
  assert.equal(db.prepare("SELECT count(*) n FROM outbox WHERE kind='news' AND status='unread'").get()?.n, 1);
  await news.close();
});

test("本机选择 Agent Reach 后保留来源和限流记录，其他来源仍可出报告", async (t) => {
  const { db, start, requests, answer } = await workspace(t);
  writeFileSync(file, JSON.stringify(config));
  writeFileSync(
    "agent-reach",
    '#!/bin/sh\necho \'{"ok":false,"error":{"code":"RATE_LIMITED","message":"secret"}}\'\nexit 1\n',
    { mode: 0o700 },
  );
  process.env.PATH = process.cwd() + ":" + process.env.PATH;
  const news = start();
  assert.equal(news.adapter.source, "last30days/hn,agent-reach/exa");
  assert.match(news.command("news", "topic robot"), /agent-reach/);
  answer(["S1"]);
  news.poll();
  await news.idle();
  assert.equal(requests().length, 1);
  assert.equal(db.prepare("SELECT outcome FROM news_runs").get()?.outcome, "report");
  const row = db.prepare("SELECT state,detail FROM news_fetches WHERE source='agent-reach/exa'").get()!;
  assert.equal(row.state, "failed");
  assert.match(String(row.detail), /限流/);
  assert.doesNotMatch(String(row.detail), /secret/);
  await news.close();
});

test("补充来源成功时参与去重、选材和引用，缺失日期如实保留", async (t) => {
  const { db, start, answer } = await workspace(t);
  writeFileSync(file, JSON.stringify(config));
  const items = [
    { title: "原帖", url: "https://example.com/robot", text: "另一个摘要" },
    { title: "独立材料", url: "https://lab.example.org/robot", text: "独立测试" },
  ];
  writeFileSync("agent-reach", "#!/bin/sh\necho '" + JSON.stringify({ ok: true, items }) + "'\n", {
    mode: 0o700,
  });
  process.env.PATH = process.cwd() + ":" + process.env.PATH;
  const news = start();
  news.command("news", "topic robot");
  answer(["S2"]);
  news.poll();
  await news.idle();
  assert.equal(db.prepare("SELECT count(*) n FROM news_sources").get()?.n, 2);
  assert.equal(
    db.prepare("SELECT detail FROM news_fetches WHERE source='agent-reach/exa'").get()?.detail,
    "S2",
  );
  const report = db.prepare("SELECT body FROM news_reports").get();
  assert.match(String(report?.body), /独立材料 · 日期未知/);
  assert.match(String(report?.body), /lab.example.org/);
  await news.close();
});

test("切换技能或增加外发渠道不会继承已有定时授权或待发任务", async (t) => {
  const { db, start, requests, advance } = await workspace(t);
  await goalsCommand(db, "new 研究机械臂");
  process.env.AOA_NEWS_SOURCE = "hn";
  const legacy = start();
  assert.equal(legacy.adapter.source, "hn");
  legacy.command("interest", "add robot");
  assert.match(legacy.command("news", "grant G1 7 2 1"), /授权 N1/);
  legacy.command("news", "topic robot");
  await legacy.close();
  delete process.env.AOA_NEWS_SOURCE;
  writeFileSync(file, JSON.stringify({ ...config, agentReach: false }));
  const current = start();
  assert.equal(current.adapter.source, "last30days/hn");
  advance();
  current.poll();
  await current.idle();
  assert.equal(db.prepare("SELECT outcome FROM news_runs").get()?.outcome, "cancelled");
  assert.match(current.command("news", "status"), /数据源已变更/);
  current.command("news", "revoke G1");
  assert.match(current.command("news", "grant G1 7 2 1"), /授权 N2/);
  await current.close();
  writeFileSync(file, JSON.stringify(config));
  const expanded = start();
  advance();
  expanded.poll();
  await expanded.idle();
  assert.match(expanded.command("news", "status"), /数据源已变更/);
  assert.equal(db.prepare("SELECT sum(used) n FROM news_grants").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM news_fetches").get()?.n, 0);
  assert.equal(requests().length, 0);
  await expanded.close();
});

test("配置缺失、格式错误或来源不合法时阻止外发，不回退到其他来源", async (t) => {
  const { db, start, requests } = await workspace(t);
  for (const bad of [
    { ...config, engine: "shell" },
    { ...config, sources: [] },
    { ...config, sources: ["hn,devto"] },
    { ...config, agentReach: "false" },
    { ...config, token: "private" },
  ])
    assert.throws(() => parseRetrieval(bad));
  rmSync("apps/news/config.json");
  for (const body of [undefined, "{private", JSON.stringify({ ...config, sources: ["unknown"] })]) {
    if (body) writeFileSync(file, body);
    const news = start();
    const message = news.command("news", "topic robot");
    assert.match(message, /config.json/);
    assert.doesNotMatch(message, /private/);
    news.poll();
    await news.idle();
    await news.close();
  }
  assert.equal(db.prepare("SELECT count(*) n FROM inbox").get()?.n, 0);
  assert.equal(requests().length, 0);
});

test("语音和调研逐项覆盖，旧文件、环境变量及非法音色保持各自的边界", async (t) => {
  await workspace(t);
  const standard = { enabled: true, engine: "edge-tts", voice: "zh-CN-XiaoxiaoNeural", newOnly: true };
  assert.deepEqual(loadTts({}), standard);
  const initial = loadRetrieval();
  const local = (value: unknown) => writeFileSync(file, JSON.stringify(value));
  local(config);
  assert.deepEqual(loadTts({}), standard);
  assert.deepEqual(loadRetrieval(), config);
  local({ tts: { voice: "zh-CN-YunxiNeural", newOnly: false } });
  assert.deepEqual(loadRetrieval(), initial);
  assert.deepEqual(loadTts({}), { ...standard, voice: "zh-CN-YunxiNeural", newOnly: false });
  assert.deepEqual(loadTts({ AOA_NEWS_VOICE: standard.voice, AOA_NEWS_TTS_BACKFILL: "off" }), standard);
  local({ sources: ["hn"], tts: { enabled: false } });
  assert.deepEqual(loadRetrieval(), { ...initial, sources: ["hn"] });
  assert.equal(loadTts({}).enabled, false);
  assert.deepEqual(loadTts({ AOA_NEWS_TTS: "on", AOA_NEWS_TTS_BACKFILL: "on" }), {
    ...standard,
    newOnly: false,
  });
  process.env.AOA_NEWS_SOURCE = "devto";
  assert.deepEqual(loadRetrieval(), { engine: "native", sources: ["devto"], agentReach: false });
  assert.equal(loadTts({ AOA_NEWS_SOURCE: "devto" }).enabled, false);
  delete process.env.AOA_NEWS_SOURCE;
  for (const tts of [
    null,
    [],
    { engine: "shell" },
    { enabled: "false" },
    { newOnly: 0 },
    { voice: "--private" },
    { command: "private" },
  ]) {
    local({ tts });
    assert.throws(
      () => loadTts({}),
      (e: Error) => /config.json/.test(e.message) && !e.message.includes("private"),
    );
    assert.deepEqual(loadRetrieval(), initial);
  }
});
