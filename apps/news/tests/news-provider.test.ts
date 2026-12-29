import assert from "node:assert/strict";
import { article as sampleArticle } from "./fixtures/article.ts";
import { test } from "node:test";
import { openDb } from "../../../runtime/db.ts";
import { createProvider, validateFinding, validatePick } from "../provider.ts";
import { installGoals } from "../../../core/goals.ts";
import { installNews } from "../database/state.ts";
import { searchHN } from "../research.ts";
import type { Research, Source } from "../types.ts";
import { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRuntime, ModelRegistry } from "@earendil-works/pi-coding-agent";

const now = Date.parse("2026-02-12T09:00:00Z");
const source: Source = {
  id: "S1",
  title: "Robot arm",
  url: "https://example.com/news",
  origin: "https://example.com/experiment",
  excerpt: "The arm moved at 100 lux.",
  published: null,
  fingerprint: "e1",
  fetched: now,
};
const input: Research = {
  now,
  job: 18,
  attempt: 1,
  topic: "robot",
  direct: false,
  previous: [],
  sources: [source],
};
const pick = {
  kind: "new",
  leads: ["S1"],
  why: "照度是机器人工作的限制条件。",
  question: "低照度下机械臂表现如何？",
  needed: "分场景试验",
} as const;
const report = {
  kind: "report",
  sources: ["S1"],
  summary: "机械臂在固定照度下移动。",
  changes: "首次观察。",
};

test("选题只接受本轮引用，重访限到期的原问题，不能改个标题重查", () => {
  assert.deepEqual(validatePick(input, pick), pick);
  for (const invalid of [
    { ...pick, leads: [] },
    { ...pick, leads: ["S100"] },
    { ...pick, leads: ["S1", "S1"] },
    { ...pick, grant: 1 },
    { ...pick, why: " " },
    { ...pick, question: "Robot" },
    { kind: "wait" },
  ])
    assert.throws(() => validatePick(input, invalid));
  const question = {
    id: 2,
    question: pick.question,
    needed: pick.needed,
    conclusion: report.summary,
    earliest: now,
  };
  const revisit = { kind: "revisit", leads: ["S1"], why: "补充记录", questionId: 2 };
  assert.throws(() => validatePick(input, revisit));
  assert.throws(() => validatePick({ ...input, question }, pick));
  assert.throws(() => validatePick({ ...input, question }, { ...revisit, questionId: 3 }));
  assert.throws(() => validatePick({ ...input, question: { ...question, earliest: now + 1 } }, revisit));
  assert.deepEqual(validatePick({ ...input, question }, revisit), revisit);
});

test("拒绝模型越权、无来源、无新增与伪造等待条件，允许同网址的实质更新", () => {
  const previous = [{ ...source, title: "Original", url: "https://other.site" }];
  const updated = { ...source, excerpt: "It failed at 50 lux.", fingerprint: "e2" };
  assert.deepEqual(validateFinding({ ...input, previous, sources: [updated] }, report), report);
  assert.throws(() => validateFinding({ ...input, previous }, report));
  assert.throws(() =>
    validateFinding({ ...input, previous, sources: [{ ...source, fingerprint: "different" }] }, report),
  );
  for (const invalid of [
    { ...report, sources: [] },
    { ...report, path: "../tools" },
    { ...report, sources: ["S2"] },
    { ...report, changes: "\x1b[2J" },
    { ...report, followUp: { ...pick } },
    { ...report, followUp: { question: pick.question, needed: pick.needed, earliest: "now" } },
    { kind: "quiet", reason: "" },
  ])
    assert.throws(() => validateFinding(input, invalid));
});

test("受限检索只发获准的兴趣与公开标题词，拒绝重定向、超限和异常结果", async (t) => {
  const hit = {
    objectID: "135",
    title: "Robot\x1b[2J arm tests",
    created_at_i: now / 1000,
    url: "https://example.com/a#ref",
    story_text: "<p>New test</p>",
  };
  const query = {
    ...input,
    goal: "private",
    pick: validatePick(input, { ...pick, question: "robot arm private?" }),
  };
  let response = Response.json({ hits: [hit, hit, { ...hit, created_at_i: 1 }] });
  const fetcher = t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(url.origin, "https://hn.algolia.com");
    assert.equal(url.searchParams.get("query"), "robot arm");
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    return response;
  });
  const items = await searchHN(query, t.signal);
  assert.equal(fetcher.mock.callCount(), 1);
  assert.equal(items.length, 1);
  assert.equal(items[0].id, "S2");
  assert.doesNotMatch(items[0].title, /\x1b/);
  assert.equal(items[0].origin, "https://example.com/a");
  for (response of [Response.json({}), new Response("x".repeat(530000)), new Response("", { status: 429 })])
    await assert.rejects(searchHN(query, t.signal));
  assert.equal(fetcher.mock.callCount(), 4);
});

test("独立、无工具、无重试的主模型请求不附带任务号和旧会话，日志不保存正文", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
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
  const streamed = t.mock.method(registry, "streamSimple");
  const written = { ...report, article: sampleArticle(["S1"]) };
  faux.setResponses([pick, written].map((r) => fauxAssistantMessage(JSON.stringify(r))));
  const provider = createProvider(db, "v123", { registry, fixtures: true });
  assert.equal(provider.blocked, undefined);
  const choice = await provider.pick(input, t.signal);
  assert.deepEqual(choice, pick);
  assert.deepEqual(await provider.write({ ...input, pick: choice }, t.signal), written);
  assert.equal(streamed.mock.callCount(), 2);
  for (const {
    arguments: [, context, options],
  } of streamed.mock.calls) {
    assert.ok(options);
    assert.equal(options.maxRetries, 0);
    assert.equal(options.disableContinuation, true);
    assert.equal(context.tools?.length ?? 0, 0);
    assert.equal(context.messages.length, 1);
    const { content } = context.messages[0];
    assert.ok(typeof content === "string");
    assert.equal(JSON.parse(content).job, undefined);
  }
  const calls = db.prepare("SELECT * FROM model_calls WHERE ref='18'").all();
  assert.equal(calls.length, 2);
  for (const row of calls) {
    assert.equal(row.identity_version, "v123");
    assert.equal(row.tools, "");
    assert.doesNotMatch(JSON.stringify(row), /Robot arm|100 lux|照度/);
  }
  await assert.rejects(provider.search(input, t.signal));
  faux.setResponses([fauxAssistantMessage(JSON.stringify(report))]);
  await assert.rejects(provider.write(input, t.signal), /缺少文章/);
});

test("来源为空或缺少主模型凭据时不外发，未登录也可读取阻止原因", async (t) => {
  const db = openDb(":memory:");
  const initial = process.env.AOA_NEWS_SOURCE;
  t.after(() => {
    db.close();
    if (initial === undefined) delete process.env.AOA_NEWS_SOURCE;
    else process.env.AOA_NEWS_SOURCE = initial;
  });
  const fetcher = t.mock.method(globalThis, "fetch", async () => Response.json({ hits: [] }));
  process.env.AOA_NEWS_SOURCE = "";
  const missing = createProvider(db, "v1");
  assert.match(missing.blocked!, /AOA_NEWS_SOURCE/);
  await assert.rejects(missing.search(input, t.signal));
  process.env.AOA_NEWS_SOURCE = "hn";
  const registry = new ModelRegistry(
    await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath: null,
      refreshOnCreate: false,
    }),
  );
  const denied = createProvider(db, "v1", { registry });
  assert.match(denied.blocked!, /找不到|凭据/);
  await assert.rejects(denied.search(input, t.signal));
  assert.equal(fetcher.mock.callCount(), 0);
  assert.equal(db.prepare("SELECT count(*) n FROM model_calls").get()?.n, 0);
});

test("文章各要点仅引用本报告和本轮材料，正文不能插入伪造段落", () => {
  const point = { section: "新进展", lead: "固定照度试验", text: report.summary, sources: ["S1"] };
  const article = { title: "机械臂", points: [point], coverage: "材料仅包含一次试验。" };
  const finding = { ...report, article };
  const research = { ...input, sources: [source, { ...source, id: "S2" }] };
  assert.deepEqual(validateFinding(research, finding), finding);
  for (const invalid of [
    { ...article, points: [] },
    { ...article, points: Array(11).fill(point) },
    { ...article, title: "标题\n\n简报 · 假消息" },
    { ...article, coverage: " " },
    { ...article, url: "https://example.com" },
    ...[
      { section: "概览" },
      { lead: "a".repeat(801) },
      { text: "事实\u2028伪造段落" },
      { url: source.url },
      { sources: [] },
      { sources: ["S1", "S1"] },
      { sources: ["S2"] },
    ].map((change) => ({ ...article, points: [{ ...point, ...change }] })),
  ])
    assert.throws(() => validateFinding(research, { ...report, article: invalid }));
  for (const id of ["S0", "S01", source.url]) {
    const malformed = { ...input, sources: [{ ...source, id }] };
    assert.throws(() =>
      validateFinding(malformed, {
        ...report,
        sources: [id],
        article: { ...article, points: [{ ...point, sources: [id] }] },
      }),
    );
  }
  assert.throws(() => validateFinding(input, { ...finding, sources: ["S1", "S2"] }));
});

test("中文主题先译成英文再搜英文网站，译不出来用原文，英文主题和没选英文网站时不多用模型", async (t) => {
  const db = openDb(":memory:");
  const initial = process.env.AOA_NEWS_SOURCE;
  t.after(() => {
    db.close();
    if (initial === undefined) delete process.env.AOA_NEWS_SOURCE;
    else process.env.AOA_NEWS_SOURCE = initial;
  });
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  const faux = fauxProvider();
  runtime.registerNativeProvider(faux.provider);
  await runtime.refresh({ allowNetwork: false });
  const registry = new ModelRegistry(runtime);
  t.mock.method(registry, "find", () => faux.getModel());
  const streamed = t.mock.method(registry, "streamSimple");
  const queries: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    queries.push(String(url.searchParams.get("query") ?? url.searchParams.get("q")));
    return Response.json({ hits: [] });
  });
  async function run(source: string, topic: string, reply?: string) {
    process.env.AOA_NEWS_SOURCE = source;
    db.exec("DELETE FROM news_fetches; DELETE FROM news_runs; DELETE FROM inbox");
    db.exec("INSERT INTO inbox(id,app,kind,payload,status,attempts,created,updated) VALUES(18,'news','news','{}','running',1,1,1)");
    db.prepare("INSERT INTO news_runs(job_id,topic,source,stage,request_id) VALUES(18,?,?,'search','r')").run(topic, source);
    if (reply) faux.setResponses([fauxAssistantMessage(reply)]);
    queries.length = 0;
    const before = streamed.mock.callCount();
    await createProvider(db, "v1", { registry }).search({ ...input, topic, direct: true, sources: [] }, t.signal);
    return { queries: [...queries], calls: streamed.mock.callCount() - before };
  }
  installGoals(db, "test");
  installNews(db);
  assert.deepEqual(await run("hn", "古巴军事冲突", '{"kind":"query","query":"Cuba military"}'), { queries: ["Cuba military"], calls: 1 });
  assert.match(String(db.prepare("SELECT detail FROM news_fetches").get()!.detail), /用英文搜「Cuba military」/);
  assert.deepEqual(await run("hn", "古巴军事冲突", "译不了"), { queries: ["古巴军事冲突"], calls: 1 });
  assert.deepEqual(await run("hn", "Cuba"), { queries: ["Cuba"], calls: 0 });
  assert.deepEqual(await run("v2ex", "古巴军事冲突"), { queries: ["古巴军事冲突"], calls: 0 });
});
