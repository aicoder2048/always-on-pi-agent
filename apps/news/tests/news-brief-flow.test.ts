import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openDb } from "../../../runtime/db.ts";
import { scopedDatabase } from "../../../runtime/app-api.ts";
import { webActions } from "../../../runtime/web-actions.ts";
import { goalsCommand, installGoals } from "../../../core/goals.ts";
import { setNewsClock } from "../clock.ts";
import { newsWeb } from "../database/web.ts";
import { beginStage, claimNews, installNews, saveStage } from "../database/state.ts";
import { createDelivery } from "../delivery.ts";
import { createNews } from "../engine.ts";
import { completion } from "../telegram/completion.ts";
import { notices, reportBody } from "../database/access.ts";
import { readReports } from "../web/reports.ts";
import { parseReport, renderReport } from "../web/report-page.ts";
import type { Brief, Provider, Research, Source } from "../types.ts";

const material = (n: number, now: number): Source => ({
  id: "S" + n,
  title: "Agent " + n,
  url: "https://news.ycombinator.com/item?id=" + n,
  origin: "https://example.com/" + n,
  published: new Date(now - 3600000).toISOString(),
  excerpt: "Excerpt " + n,
  fingerprint: "f" + n,
  fetched: now,
  heat: n === 2 ? null : { points: 94, comments: 58 },
});
const written: Extract<Brief, { kind: "brief" }> = {
  kind: "brief",
  title: "架构还重要吗",
  summary: "最近在聊架构与分工。",
  topics: [
    { title: "AI 写代码后的架构", what: "有人提问。", views: "看法不一。", why: "关系到分工。", sources: ["S1"] },
    { title: "多智能体工作台", what: "新工具公开。", why: "可以少切窗口。", sources: ["S1", "S2"] },
  ],
  coverage: "只看了一个社区。",
};

async function setup(t: TestContext) {
  const cwd = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "news-brief-"));
  process.chdir(dir);
  const db = openDb(":memory:");
  let now = new Date(2026, 11, 22, 8).getTime();
  setNewsClock(db, () => now);
  installGoals(db, "bird");
  await goalsCommand(db, "new 了解智能体");
  const seen: { stage: string; input: Research }[] = [];
  const reply: { brief: Brief; items: number[]; bare: number[]; title?: string } = {
    brief: written,
    items: [1, 2],
    bare: [],
  };
  const provider: Provider = {
    name: "mock",
    model: "stub",
    async expand(input) {
      seen.push({ stage: "expand", input: structuredClone(input) });
      return { kind: "terms", terms: ["agents", "software factory", "agent cost"], why: "三个角度" };
    },
    async search(input) {
      seen.push({ stage: "search", input: structuredClone(input) });
      return input.direct
        ? [{ ...material(input.sources.length + 1, now), title: "更多", url: "https://dev.to/a/b", fingerprint: "new" }]
        : reply.items.map((n) => ({
            ...material(n, now),
            ...(reply.title && { title: reply.title }),
            ...(reply.bare.includes(n) && { excerpt: "仅标题 Agent " + n }),
          }));
    },
    async brief(input) {
      seen.push({ stage: "brief", input: structuredClone(input) });
      return reply.brief;
    },
    async pick() {
      throw new Error("简报不应走问题追踪");
    },
    async write(input) {
      seen.push({ stage: "write", input: structuredClone(input) });
      return { kind: "report", summary: "深入结果", changes: "补充", sources: ["S1"] };
    },
  };
  const news = createNews(db, "v1", provider);
  const delivery = createDelivery(db, news, { AOA_NEWS_TTS: "off" });
  t.after(async () => {
    await news.close();
    await delivery.close();
    db.close();
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  });
  news.command("interest", "add Software Factory");
  news.command("interest", "add Robot");
  const run = async (hours = 0) => {
    now += hours * 3600000;
    news.poll();
    await news.idle();
  };
  const web = newsWeb(db, news, delivery.archive);
  let n = 0;
  const receipts = webActions(db);
  const act = (action: string, objectId: string, args = {}) =>
    receipts.apply("news", web, { action, objectId, args, requestId: String(++n) });
  return { db, news, seen, reply, run, web, act };
}

test("兴趣走拓展、检索、写简报三步，每个主题入库，热度随材料保存", async (t) => {
  const { db, news, seen, run } = await setup(t);
  assert.match(news.command("news", "1"), /拓展 1 次、撰写 1 次、每源检索 4 次/);
  await run();
  assert.deepEqual(
    seen.map((s) => s.stage),
    ["expand", "search", "brief"],
  );
  assert.deepEqual(seen[0].input.history?.interests, ["Robot"]);
  assert.deepEqual(seen[1].input.terms, ["agents", "software factory", "agent cost"]);
  assert.deepEqual(seen[2].input.sources[0].heat, { points: 94, comments: 58 });
  assert.equal(db.prepare("SELECT outcome FROM news_runs").get()!.outcome, "report");
  assert.deepEqual(
    db
      .prepare("SELECT question,state FROM news_questions ORDER BY id")
      .all()
      .map((q) => [q.question, q.state]),
    [
      ["AI 写代码后的架构", "topic"],
      ["多智能体工作台", "topic"],
    ],
  );
  assert.equal(db.prepare("SELECT count(*) n FROM outbox WHERE app='news' AND status='unread'").get()!.n, 1);
  assert.match(news.command("news", "show 1"), /搜索词 · agents、software factory、agent cost · 三个角度/);
});

test("第二期看得到写过的主题、用过的词和引用过的材料", async (t) => {
  const { db, news, seen, reply, run } = await setup(t);
  news.command("news", "1");
  await run();
  reply.items = [];
  news.command("news", "1");
  await run(1);
  const { input } = seen.findLast((s) => s.stage === "search")!;
  assert.deepEqual(input.history?.topics.toSorted(), ["AI 写代码后的架构", "多智能体工作台"].toSorted());
  assert.deepEqual(input.history?.terms, ["agents", "software factory", "agent cost"]);
  assert.deepEqual(input.previous.map((s) => s.title).toSorted(), ["Agent 1", "Agent 2"]);
  const last = db.prepare("SELECT outcome,reason FROM news_runs ORDER BY job_id DESC").get()!;
  assert.deepEqual({ ...last }, { outcome: "quiet", reason: "最近 7 天没有新的相关材料。" });
  assert.equal(seen.filter((s) => s.stage === "brief").length, 1);
});

test("拓展后重启接着检索，不重新拓展，也不多扣一轮", async (t) => {
  const { db, news } = await setup(t);
  news.command("news", "1");
  const first = claimNews(db, "mock", true)!;
  assert.equal(first.next, "expand");
  assert.ok(beginStage(db, first, "expand"));
  saveStage(db, first, "expand", { kind: "terms", terms: ["a1", "b1", "c1"], why: "x" });
  installNews(db);
  db.exec("UPDATE inbox SET status='pending' WHERE status='running'");
  const second = claimNews(db, "mock", true)!;
  assert.equal(second.job, first.job);
  assert.equal(second.next, "search");
  assert.deepEqual(second.terms, ["a1", "b1", "c1"]);
  assert.equal(second.pick, undefined);
});

test("定时授权按简报运行，不留下待跟踪问题，下一个兴趣照常轮换", async (t) => {
  const { db, news, seen, run } = await setup(t);
  news.command("news", "grant G1 7 3 1,2");
  await run(1);
  await run(24);
  assert.deepEqual(
    seen.filter((s) => s.stage === "expand").map((s) => s.input.topic),
    ["Software Factory", "Robot"],
  );
  assert.equal(db.prepare("SELECT used FROM news_grants").get()!.used, 2);
  assert.equal(db.prepare("SELECT count(*) n FROM news_questions WHERE state='waiting'").get()!.n, 0);
});

test("页面逐个展示主题，热度和日期来自材料，可朗读", async (t) => {
  const { db, news, run } = await setup(t);
  news.command("news", "1");
  await run();
  const [report] = readReports(db);
  const parsed = parseReport(report);
  assert.equal(parsed.title, "架构还重要吗");
  assert.deepEqual(
    parsed.findings.map((f) => f.lead),
    ["AI 写代码后的架构", "多智能体工作台"],
  );
  const html = parsed.sections.map((s) => s.html).join("");
  assert.match(html, /大家怎么看[^]*看法不一/);
  assert.match(html, /为什么值得看[^]*关系到分工/);
  assert.match(html, /https:\/\/example.com\/1"[^>]*>\[S1\] Agent 1<[^]*item\?id=1"[^>]*>Hacker News 讨论<\/a> · 12月22日 · 94 分 · 58 评论/);
  assert.match(html, /热度未知/);
  const spoken = parsed.blocks.map((b) => b.text).join("\n");
  assert.match(spoken, /有人提问/);
  assert.doesNotMatch(spoken, /94|热度未知|S1/);
  assert.match(renderReport(report, parsed, {}), /架构还重要吗/);
});

test("点主题才发起深入调研，带上简报引用的材料，能找回原简报", async (t) => {
  const { db, news, seen, run, web, act } = await setup(t);
  news.command("news", "1");
  await run();
  const detail = () => web.read("report", "1") as { topics: { id: number; question: string; state: string }[] };
  assert.deepEqual(
    detail().topics.map((x) => [x.question, x.state]),
    [
      ["AI 写代码后的架构", "topic"],
      ["多智能体工作台", "topic"],
    ],
  );
  assert.equal((web.snapshot() as { suggestions: unknown[] }).suggestions.length, 0);
  const { id, question } = detail().topics[1];
  assert.throws(() => act("research-follow", String(id), { topic: "别的", source: "mock" }), /已变更/);
  act("research-follow", String(id), { topic: question, source: "mock" });
  assert.equal(detail().topics[1].state, "followed");
  await run();
  const { input } = seen.findLast((s) => s.stage === "write")!;
  assert.equal(input.direct, true);
  assert.deepEqual(
    input.sources.map((s) => [s.id, s.title]),
    [
      ["S1", "Agent 1"],
      ["S2", "Agent 2"],
      ["S3", "更多"],
    ],
  );
  assert.equal(db.prepare("SELECT previous FROM news_reports WHERE job_id=2").get()!.previous, 1);
});

test("Telegram 完成通知列出本期主题", async (t) => {
  const { db, news, run } = await setup(t);
  news.command("news", "1");
  await run();
  const hooks = { command: () => "", canNotify: () => true, origin: () => undefined, audioPending: () => false };
  const message = completion(notices(db), 1, hooks, undefined, true);
  assert.ok(message);
  assert.match(message.text, /Software Factory[^]*• AI 写代码后的架构\n• 多智能体工作台/);
  assert.doesNotMatch(message.text, /有人提问/);
});

test("材料全部只有标题的主题移到文末快讯，不写看法和为什么值得看", async (t) => {
  const { db, news, reply, run, web } = await setup(t);
  reply.bare = [1];
  news.command("news", "1");
  await run();
  const [report] = readReports(db);
  const parsed = parseReport(report);
  assert.deepEqual(
    parsed.sections.map((s) => s.heading),
    ["概览", "本期主题", "快讯", "讨论范围", "引用材料"],
  );
  assert.deepEqual(
    parsed.findings.map((f) => f.lead),
    ["多智能体工作台"],
  );
  const flash = parsed.sections.find((s) => s.heading === "快讯")!.html;
  assert.match(flash, /AI 写代码后的架构[^]*有人提问[^]*item\?id=1"/);
  assert.doesNotMatch(report.body + flash, /看法不一|关系到分工/);
  assert.match(parsed.blocks.map((b) => b.text).join("\n"), /快讯\nAI 写代码后的架构。有人提问/);
  const hooks = { command: () => "", canNotify: () => true, origin: () => undefined, audioPending: () => false };
  const message = completion(notices(db), 1, hooks, undefined, true);
  assert.ok(message);
  assert.match(message.text, /• 多智能体工作台\n快讯 · AI 写代码后的架构/);
  const { topics } = web.read("report", "1") as { topics: { question: string }[] };
  assert.deepEqual(
    topics.map((x) => x.question),
    ["多智能体工作台", "AI 写代码后的架构"],
  );
});

test("导出的简报是排好版的 Markdown，每条下面直接有原文和讨论，不带任务号和材料编号", async (t) => {
  const { news, reply, run } = await setup(t);
  reply.bare = [2];
  reply.title = "[点我](https://evil.example) *强调* <b>x</b>";
  reply.brief = { ...written, topics: [written.topics[0], { ...written.topics[1], sources: ["S2"] }] };
  news.command("news", "1");
  await run();
  const text = readFileSync(news.command("news", "export 1"), "utf8");
  assert.match(text, /^# 架构还重要吗\n\n最近在聊架构与分工。\n\n## AI 写代码后的架构\n\n\*\*发生了什么\*\*　有人提问。\n\n\*\*大家怎么看\*\*　看法不一。/);
  assert.match(text, /- \[[^\n]*\]\(<https:\/\/example\.com\/1>\)（\[Hacker News 讨论\]\(<https:\/\/news\.ycombinator\.com\/item\?id=1>\) · 12月22日 · 94 分 · 58 评论）/);
  assert.match(text, /## 快讯\n\n\*\*多智能体工作台\*\*　新工具公开。/);
  assert.match(text, /\n> 讨论范围：只看了一个社区。\n$/);
  assert.doesNotMatch(text, /任务 #|\[S1\]|原帖评论|[^\\]\]\(https:\/\/evil|[^\\]<b>/);
});

test("说不出看点时可以不写为什么值得看", async (t) => {
  const { db, news, reply, run } = await setup(t);
  const { why: _, ...topic } = written.topics[0];
  reply.brief = { ...written, topics: [topic] };
  news.command("news", "1");
  await run();
  const [report] = readReports(db);
  assert.doesNotMatch(report.body, /为什么值得看|undefined/);
  assert.equal(parseReport(report).findings.length, 1);
});

test("模型漏掉互动最多的一条时，程序把它补进快讯，写了就不重复补", async (t) => {
  const { db, news, reply, run } = await setup(t);
  reply.brief = { ...written, topics: [{ ...written.topics[0], sources: ["S2"] }] };
  news.command("news", "1");
  await run();
  const [report] = readReports(db);
  assert.match(report.body, /快讯 · Agent 1\n本期互动最多的讨论[^\n]*\n\[S1\]/);
  assert.deepEqual(report.citations.map((s) => s.id), ["S2", "S1"]);
  assert.match(parseReport(report).sections.find((s) => s.heading === "快讯")!.html, /item\?id=1"/);
  reply.brief = { ...written, topics: [{ ...written.topics[0], title: "另一件事" }] };
  news.command("news", "1");
  await run(1);
  assert.doesNotMatch(readReports(db)[0].body, /快讯/);
});

test("全部只有标题时仍出简报，只有快讯", async (t) => {
  const { db, news, reply, run } = await setup(t);
  reply.bare = [1, 2];
  news.command("news", "1");
  await run();
  const parsed = parseReport(readReports(db)[0]);
  assert.ok(!parsed.sections.some((s) => s.heading === "本期主题"));
  assert.equal(parsed.sections.filter((s) => s.heading === "快讯").length, 1);
  assert.equal(parsed.headline, "最近在聊架构与分工。");
  assert.equal(parsed.excerpt, "有人提问。");
  const { reason } = db.prepare("SELECT reason FROM news_runs").get()!;
  assert.equal(reason, "快讯 · AI 写代码后的架构、多智能体工作台");
});

test("补到的评论随材料入库，重启后仍交给模型，并在引用材料里展示", async (t) => {
  const { db, news } = await setup(t);
  const comments = ["第一条 <b>评论</b>", "第二条评论"];
  news.command("news", "1");
  const claimed = claimNews(db, "mock", true)!;
  beginStage(db, claimed, "expand");
  saveStage(db, claimed, "expand", { kind: "terms", terms: ["a1", "b1", "c1"], why: "x" });
  beginStage(db, claimed, "search");
  saveStage(db, claimed, "search", [{ ...material(1, Date.now()), comments }, material(2, Date.now())]);
  db.exec("UPDATE inbox SET status='pending' WHERE status='running'");
  const again = claimNews(db, "mock", true)!;
  assert.deepEqual(
    again.sources.map((s) => s.comments),
    [comments, undefined],
  );
  saveStage(db, again, "write", (beginStage(db, again, "write"), written));
  const [report] = readReports(db);
  assert.deepEqual(report.citations[0].comments, comments);
  assert.equal(reportBody(scopedDatabase(db, "news"), claimed.job), report.body);
  assert.match(report.body, /原帖评论 · 第一条 <b>评论<\/b>\n原帖评论 · 第二条评论/);
  const parsed = parseReport(report);
  const support = parsed.sections.find((s) => s.heading === "引用材料")!.html;
  assert.match(support, /原帖评论[^]*第一条 &lt;b&gt;评论&lt;\/b&gt;[^]*第二条评论/);
  assert.equal(support.match(/原帖评论/g)!.length, 1);
  assert.doesNotMatch(parsed.blocks.map((b) => b.text).join(), /第二条评论/);
  assert.match(news.command("news", "show 1"), /第二条评论/);
});

test("旧库升级后内容不变，旧授权因联网范围变大而停下，重复升级不再动它", async (t) => {
  for (const [version, undo] of [
    [2, "ALTER TABLE news_sources DROP COLUMN heat; ALTER TABLE news_sources DROP COLUMN comments"],
    [3, "ALTER TABLE news_sources DROP COLUMN comments"],
  ])
    await t.test("从版本 " + version, (t) => upgrade(t, Number(version), String(undo)));
});

async function upgrade(t: TestContext, version: number, undo: string) {
  const { db, news, run } = await setup(t);
  news.command("news", "topic 旧主题");
  await run();
  news.command("news", "grant G1 7 3 1");
  const before = JSON.stringify(db.prepare("SELECT * FROM news_reports").all());
  const sources = db.prepare("SELECT id,title,excerpt,fingerprint FROM news_sources").all();
  db.exec(`${undo}; UPDATE news_schema SET version=${version}`);
  installNews(db);
  assert.equal(db.prepare("SELECT version FROM news_schema").get()!.version, 4);
  assert.deepEqual(db.prepare("SELECT id,title,excerpt,fingerprint FROM news_sources").all(), sources);
  assert.equal(JSON.stringify(db.prepare("SELECT * FROM news_reports").all()), before);
  if (version === 2) assert.equal(db.prepare("SELECT heat FROM news_sources").get()!.heat, null);
  assert.equal(db.prepare("SELECT comments FROM news_sources").get()!.comments, null);
  assert.match(news.command("news", "status"), /已撤回[^]*帖子链接到的网站[^]*重新授权/);
  assert.match(news.command("news", "grant G1 7 3 1"), /授权 N2/);
  installNews(db);
  assert.equal(db.prepare("SELECT revoked FROM news_grants WHERE id=2").get()!.revoked, null);
  assert.equal(readReports(db)[0].citations[0].comments, undefined);
  assert.match(renderReport(readReports(db)[0], parseReport(readReports(db)[0]), {}), /深入结果/);
}
