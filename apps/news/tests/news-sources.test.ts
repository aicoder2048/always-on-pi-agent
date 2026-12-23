import assert from "node:assert/strict";
import { article as sampleArticle } from "./fixtures/article.ts";
import { test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRuntime, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { openDb } from "../../../runtime/db.ts";
import { goalsCommand, installGoals } from "../../../core/goals.ts";
import { createNews } from "../engine.ts";
import type { Net } from "../enrich.ts";
import { parseSources, searchSources } from "../research.ts";
import type { Research } from "../types.ts";

const now = Date.parse("2026-02-12T09:00:00Z");
const end = now / 1000;
const start = end - 30 * 86400;
const input: Research = {
  job: 1,
  now,
  attempt: 1,
  direct: false,
  topic: "robot",
  previous: [],
  sources: [],
  goal: "private",
};
const all = parseSources("juejin,devto,hn,v2ex");
const hn = (n: number, at = end) => ({
  objectID: String(n),
  title: "Robot arm " + n,
  created_at_i: at,
  url: "https://example.com/" + n,
});
const dev = (n: number, at = end) => ({
  id: n,
  title: "DEV Robot " + n,
  published_at: new Date(at * 1000).toISOString(),
  description: "<p>Article " + n + "</p>",
  url: "https://dev.to/member/robot-" + n,
});
const v2ex = (n: number, at = end) => ({
  _source: {
    id: n,
    title: "V2EX Robot " + n,
    content: "Discussion " + n,
    created: new Date(at * 1000).toISOString().slice(0, 19),
  },
});
const juejin = (n: number, at = end) => ({
  result_model: {
    article_id: "744426471012334234" + n,
    article_info: { ctime: String(at), title: "掘金 Robot " + n, brief_content: "机器人 " + n },
  },
});

test("仅接受明确指定的来源，顺序和重复项不改变授权范围", () => {
  assert.deepEqual(all, ["hn", "devto", "v2ex", "juejin"]);
  assert.deepEqual(parseSources("devto, hn,hn"), ["hn", "devto"]);
  assert.deepEqual(parseSources("hn"), ["hn"]);
  for (const value of [undefined, " ", "hn,", "hn,,devto", "hn,other", "https://dev.to", "__proto__"])
    assert.throws(() => parseSources(value), /AOA_NEWS_SOURCE/);
});

test("每源每阶段一次，只发送主题及公开词，轮流入选共八条，补查按原文和摘要去重", async (t) => {
  const requests: { url: URL; init: RequestInit }[] = [];
  const hits = [1, 2, 3, 4, 5, 6, 7, 8];
  let check = false;
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    requests.push({ url, init });
    switch (url.hostname) {
      case "hn.algolia.com":
        return Response.json({
          hits: check ? [hn(1), { ...hn(9), url: dev(1).url + "?utm_medium=x" }] : hits.map((n) => hn(n)),
        });
      case "dev.to":
        return Response.json(
          check ? [dev(2), { ...dev(9), description: "Discussion 2" }] : hits.map((n) => dev(n)),
        );
      case "www.sov2ex.com":
        return Response.json({ hits: check ? [v2ex(1)] : hits.map((n) => v2ex(n)) });
      case "api.juejin.cn":
        return Response.json({
          err_no: 0,
          data: check ? [juejin(1), juejin(3)] : hits.map((n) => juejin(n)),
        });
      default:
        throw new Error("unexpected endpoint");
    }
  });
  const { items } = await searchSources(input, t.signal, all);
  assert.equal(items.length, 8);
  assert.deepEqual(
    items.slice(0, 4).map((s) => s.url),
    [
      "https://news.ycombinator.com/item?id=1",
      "https://dev.to/member/robot-1",
      "https://www.v2ex.com/t/1",
      "https://juejin.cn/post/7444264710123342341",
    ],
  );
  assert.equal(items[1].excerpt, "Article 1");
  assert.deepEqual(
    items.slice(4).map((s) => s.title),
    ["Robot arm 2", "DEV Robot 2", "V2EX Robot 2", "掘金 Robot 2"],
  );
  check = true;
  const next = await searchSources(
    {
      ...input,
      sources: items,
      pick: { kind: "new", question: "private arm", why: "private", leads: ["S1"], needed: "private" },
    },
    t.signal,
    all,
  );
  assert.deepEqual(
    next.items.map((s) => [s.id, s.title]),
    [["S9", "掘金 Robot 3"]],
  );
  assert.equal(requests.length, 8);
  for (const [i, { url, init }] of requests.entries()) {
    assert.equal(url.protocol, "https:");
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    const headers = new Headers(init.headers);
    assert.ok(!headers.has("authorization") && !headers.has("cookie"));
    const term = i < 4 ? "robot" : "robot arm";
    assert.doesNotMatch(url.href + JSON.stringify(init), /private/);
    if (url.hostname === "api.juejin.cn") {
      assert.equal(init.method, "POST");
      assert.equal(JSON.parse(String(init.body)).key_word, term);
    } else {
      assert.equal(url.searchParams.get(url.hostname === "hn.algolia.com" ? "query" : "q"), term);
    }
  }
});

test("四源都按 UTC 截止时间过滤，越界一秒也排除", async (t) => {
  const times = [start - 1, start, end, end + 1];
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    switch (url.hostname) {
      case "hn.algolia.com":
        return Response.json({ hits: times.map((at, n) => hn(n, at)) });
      case "dev.to":
        return Response.json(times.map((at, n) => dev(n, at)));
      case "www.sov2ex.com":
        return Response.json({ hits: times.map((at, n) => v2ex(n, at)) });
      case "api.juejin.cn":
        return Response.json({ err_no: 0, data: times.map((at, n) => juejin(n, at)) });
    }
  });
  const { items } = await searchSources(input, t.signal, all);
  assert.deepEqual(
    items.map((s) => Date.parse(s.published!) / 1000),
    [start, start, start, start, end, end, end, end],
  );
});

async function setup(t: TestContext, raw: string) {
  const previous = process.env.AOA_NEWS_SOURCE;
  process.env.AOA_NEWS_SOURCE = raw;
  t.after(() => {
    if (previous === undefined) delete process.env.AOA_NEWS_SOURCE;
    else process.env.AOA_NEWS_SOURCE = previous;
  });
  t.mock.timers.enable({ apis: ["Date"], now });
  const db = openDb(":memory:");
  t.after(() => db.close());
  installGoals(db, "bird");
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
  const opened: string[] = [];
  const net: Net = {
    resolve: async () => ["93.184.215.14"],
    async open(url) {
      opened.push(url.href);
      const page = `<meta name="description" content="原文摘要 ${url.pathname}">`;
      return { status: 200, type: "text/html", body: [Buffer.from(page)] as never, close() {} };
    },
  };
  const news = createNews(db, "v123", undefined, registry, net);
  return { db, news, faux, registry, opened };
}

test("部分失败仍能引用其余材料，状态保留每个来源的结果", async (t) => {
  const { db, news, faux, opened } = await setup(t, "devto,hn,hn");
  const fetcher = t.mock.method(globalThis, "fetch", async (url: URL) =>
    url.hostname === "dev.to" ? Response.json([dev(1)]) : new Response("private", { status: 429 }),
  );
  faux.setResponses([
    fauxAssistantMessage(
      JSON.stringify({
        kind: "report",
        summary: "机械臂试验",
        changes: "首次试验",
        sources: ["S1"],
        article: sampleArticle(["S1"]),
      }),
    ),
  ]);
  news.command("news", "topic robot");
  news.poll();
  await news.idle();
  assert.equal(fetcher.mock.callCount(), 2);
  assert.deepEqual(opened, []);
  const run = db.prepare("SELECT * FROM news_runs").get()!;
  assert.equal(run.source, "hn,devto");
  assert.equal(run.outcome, "report");
  const records = db.prepare("SELECT * FROM news_fetches ORDER BY source").all();
  assert.deepEqual(
    records.map((r) => [r.source, r.stage, r.state]),
    [
      ["devto", "search", "done"],
      ["hn", "search", "failed"],
    ],
  );
  assert.equal(records[0].detail, "S1");
  assert.match(String(records[1].detail), /429/);
  assert.doesNotMatch(JSON.stringify(records), /private/);
});

test("超限、坏链接、接口报错和网络异常不会被标记为静默或转交模型", async (t) => {
  const { db, news } = await setup(t, all.join(","));
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    switch (url.hostname) {
      case "hn.algolia.com":
        throw new Error("private");
      case "dev.to":
        return Response.json([{ ...dev(1), url: "https://evil.test/member/post" }]);
      case "www.sov2ex.com":
        return new Response("x".repeat(512 * 1024 + 1));
      case "api.juejin.cn":
        return Response.json({ err_no: 1, err_msg: "private", data: [] });
    }
  });
  news.command("news", "topic robot");
  news.poll();
  await news.idle();
  const run = db.prepare("SELECT * FROM news_runs").get()!;
  assert.equal(run.outcome, "failed");
  assert.doesNotMatch(String(run.reason), /private/);
  assert.equal(db.prepare("SELECT count(*) n FROM news_fetches WHERE state='failed'").get()!.n, 4);
  assert.equal(db.prepare("SELECT count(*) n FROM model_calls").get()!.n, 0);
});

test("重启后变更来源不能扩大发送范围，缺少来源不能发起检索", async (t) => {
  const { db, news, registry } = await setup(t, "hn");
  const fetcher = t.mock.method(globalThis, "fetch", async () => Response.json({ hits: [] }));
  news.command("news", "topic robot");
  await news.close();
  process.env.AOA_NEWS_SOURCE = "hn,devto";
  const restarted = createNews(db, "v123", undefined, registry);
  restarted.poll();
  await restarted.idle();
  assert.equal(db.prepare("SELECT outcome FROM news_runs").get()!.outcome, "cancelled");
  await restarted.close();
  process.env.AOA_NEWS_SOURCE = "hn,unsupported";
  const blocked = createNews(db, "v123", undefined, registry);
  assert.match(blocked.command("news", "topic robot"), /AOA_NEWS_SOURCE/);
  blocked.poll();
  await blocked.idle();
  assert.equal(fetcher.mock.callCount(), 0);
});

test("授权轮每组搜索词只访问每个已授权来源一次，再补原文摘要和评论，目标不外发", async (t) => {
  const { db, news, faux, opened } = await setup(t, "v2ex,hn,v2ex");
  const items: string[] = [];
  const asked: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    if (url.hostname === "hacker-news.firebaseio.com") {
      items.push(url.pathname);
      return Response.json(url.pathname.endsWith("/99.json") ? { text: "抓取很稳" } : { kids: [99] });
    }
    const term = url.searchParams.get("q") ?? url.searchParams.get("query")!;
    asked.push(url.hostname + " " + term);
    assert.doesNotMatch(url.href, /private|%E7%9B%AE%E6%A0%87/);
    const n = asked.length;
    const at = Math.floor(Date.now() / 1000) - 3600;
    return Response.json({ hits: [url.hostname === "hn.algolia.com" ? hn(n, at) : v2ex(n, at)] });
  });
  const terms = ["robot", "robot arm", "robots"];
  const brief = {
    kind: "brief",
    title: "机械臂近况",
    summary: "机械臂有新讨论。",
    topics: [{ title: "照度变化", what: "有新试验。", why: "影响抓取。", sources: ["S1", "S2"] }],
    coverage: "只看公开帖子。",
  };
  faux.setResponses(
    [{ kind: "terms", terms, why: "从宽到窄" }, brief].map((value) => fauxAssistantMessage(JSON.stringify(value))),
  );
  await goalsCommand(db, "new private 目标");
  news.command("interest", "add robot");
  news.command("news", "grant G1 7 1 1");
  t.mock.timers.tick(86400000);
  news.poll();
  await news.idle();
  news.poll();
  await news.idle();
  assert.equal(db.prepare("SELECT source FROM news_grants").get()!.source, "hn,v2ex");
  const run = db.prepare("SELECT outcome,reason FROM news_runs").get()!;
  assert.equal(run.outcome, "report", String(run.reason));
  assert.deepEqual(
    asked.toSorted(),
    terms.flatMap((term) => ["hn.algolia.com " + term, "www.sov2ex.com " + term]).toSorted(),
  );
  assert.deepEqual(
    db.prepare("SELECT source,stage,state FROM news_fetches ORDER BY source").all().map((r) => Object.values(r)),
    [
      ["hn", "search", "done"],
      ["v2ex", "search", "done"],
    ],
  );
  const saved = db.prepare("SELECT url,origin,excerpt,comments FROM news_sources WHERE url LIKE '%ycombinator%'").all();
  assert.equal(saved.length, 3);
  for (const s of saved) {
    assert.equal(s.excerpt, "原文摘要 " + new URL(String(s.origin)).pathname);
    assert.equal(s.comments, '["抓取很稳"]');
  }
  assert.deepEqual(opened.toSorted(), saved.map((s) => s.origin).toSorted());
  assert.equal(items.length, 6);
  assert.match(news.command("news", "help"), /原帖链接的网站/);
});
