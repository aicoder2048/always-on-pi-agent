import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { validateQuery } from "../brief.ts";
import { routes, searchRoutes, searchTerms, type Route } from "../research.ts";
import { parseRetrieval } from "../retrieval.ts";
import { count, siteSearch } from "../skills/agent-reach/sites.ts";
import { youtube } from "../skills/last30days/youtube.ts";
import { StopError, type SiteName } from "../sources.ts";
import type { Research } from "../types.ts";

const end = Date.parse("2026-02-12T09:00:00Z") / 1000;
const day = 86_400;

/** 用假命令顶替，记下每次收到的参数和环境变量。 */
function stub(t: TestContext, name: string, stdout: string, code = 0) {
  const dir = mkdtempSync(join(tmpdir(), "news-sites-test-"));
  const { PATH, NEWS_SECRET, HTTPS_PROXY } = process.env;
  t.after(() => {
    for (const [key, value] of Object.entries({ PATH, NEWS_SECRET, HTTPS_PROXY }))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    rmSync(dir, { recursive: true, force: true });
  });
  const log = join(dir, "log");
  writeFileSync(log, "");
  writeFileSync(
    join(dir, name),
    `#!${process.execPath}\nconst fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), env: process.env }) + "\\n");
fs.writeSync(1, ${JSON.stringify(stdout)}); process.exitCode = ${code};`,
  );
  chmodSync(join(dir, name), 0o700);
  Object.assign(process.env, { PATH: dir, NEWS_SECRET: "secret", HTTPS_PROXY: "proxy" });
  return () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

const items = (...list: object[]) => JSON.stringify({ ok: true, items: list });
const failed = (code: string, message = "原文不外露") => JSON.stringify({ ok: false, items: [], error: { code, message } });

test("YouTube 不登录，查询只是一个参数，窗口外和没有日期的不要，部分失败仍用已查到的", async (t) => {
  const video = { id: "abcdefghijk", title: "标题", description: "简介", timestamp: end - day, like_count: 5, comment_count: null };
  const lines = [video, { ...video, id: "old00000000", timestamp: end - 8 * day }, { ...video, id: "nodate00000", timestamp: null }];
  const calls = stub(t, "yt-dlp", lines.map((line) => JSON.stringify(line)).join("\n") + "\n坏行", 1);
  assert.deepEqual(await youtube("--exec rm; 古巴", end, t.signal, 7), [
    { title: "标题", text: "简介", url: "https://www.youtube.com/watch?v=abcdefghijk", at: end - day, heat: { likes: 5 } },
  ]);
  const [{ args, env }] = calls();
  assert.equal(args.at(-1), "ytsearch8:--exec rm; 古巴");
  assert.ok(args.includes("--ignore-config") && args.includes("--no-cookies-from-browser"));
  assert.equal(env.NEWS_SECRET ?? env.HTTPS_PROXY, undefined);
  assert.notEqual(env.HOME, homedir());
});

test("YouTube 没装 yt-dlp 或什么都没查到时说明原因", async (t) => {
  stub(t, "yt-dlp", "", 1);
  await assert.rejects(youtube("古巴", end, t.signal), /限流或超时/);
  stub(t, "other", "");
  await assert.rejects(youtube("古巴", end, t.signal), /没有安装 yt-dlp/);
});

test("三个网站各自的日期、正文和互动数都认得", async (t) => {
  const cases: [SiteName, string, object, object][] = [
    [
      "reddit",
      "reddit",
      { title: "帖子", text: null, url: "https://www.reddit.com/r/a/1", published_at: "2026-02-11T09:00:00Z", raw: { selftext: "正文", score: 9, comments: 2 } },
      { title: "帖子", text: "正文", url: "https://www.reddit.com/r/a/1", at: end - day, heat: { points: 9, comments: 2 } },
    ],
    [
      "x",
      "twitter",
      { title: null, text: "推文", url: "https://x.com/i/status/1", published_at: "Wed Feb 11 09:00:00 +0000 2026", raw: { likes: 3, replies: 1 } },
      { title: "推文", text: "推文", url: "https://x.com/i/status/1", at: end - day, heat: { likes: 3, replies: 1 } },
    ],
    [
      "xiaohongshu",
      "xiaohongshu",
      { title: "笔记", text: null, url: "https://www.xiaohongshu.com/explore/1", published_at: "2026-02-11", raw: { likes: "1.2万" } },
      { title: "笔记", text: "", url: "https://www.xiaohongshu.com/explore/1", at: Date.parse("2026-02-10T16:00:00Z") / 1000, heat: { likes: 12_000 } },
    ],
  ];
  for (const [source, channel, item, expected] of cases) {
    const calls = stub(t, "agent-reach", items(item, { ...item, published_at: "2025-01-01" }));
    assert.deepEqual(await siteSearch(source, "--help 古巴", end, t.signal), [expected]);
    const [{ args, env }] = calls();
    assert.deepEqual(args, [channel, "search", "--backend", "opencli", "--limit", "8", "--timeout", "90", "--", "--help 古巴"]);
    assert.equal(env.HOME, homedir());
    assert.equal(env.NEWS_SECRET ?? env.HTTPS_PROXY, undefined);
  }
  assert.deepEqual(["3.5k", "1,024", "10万+", "赞", 7].map(count), [3500, 1024, 100_000, undefined, 7]);
});

test("没装、没登录、限流时告诉用户怎么办，不带出原始报错", async (t) => {
  for (const [code, hint] of [
    ["NEED_SETUP", /agent-reach add twitter，再运行 agent-reach login twitter/],
    ["NEED_LOGIN", /还没登录，请在终端运行 agent-reach login twitter/],
    ["RATE_LIMITED", /限流/],
    ["OTHER", /^检索失败。$/],
  ] as const) {
    stub(t, "agent-reach", failed(code), 1);
    await assert.rejects(siteSearch("x", "古巴", end, t.signal), (error: Error) => {
      assert.ok(error instanceof StopError);
      assert.match(error.message, hint);
      assert.doesNotMatch(error.message, /原文/);
      return true;
    });
  }
});

test("渠道没装、浏览器起不来时，也提示去安装", async (t) => {
  stub(t, "agent-reach", failed("UPSTREAM_BROKEN", "Pre-navigation failed: Browser session is required."), 1);
  await assert.rejects(siteSearch("reddit", "古巴", end, t.signal), /agent-reach add reddit/);
});

/** 在同一个目录里再放一个假命令，按参数决定输出。 */
function script(name: string, body: string) {
  const file = join(process.env.PATH!, name);
  writeFileSync(file, `#!${process.execPath}\nconst args = process.argv.slice(2);\n${body}`);
  chmodSync(file, 0o700);
}

const dropped = failed("UPSTREAM_BROKEN", "SearchTimeline returned an incomplete or unrecognized timeline.");
const reach = `console.log(args[0] === "browser" ? '{"ok":true,"result":{"opencli_context":"ctx"}}' : ${JSON.stringify(dropped)}); process.exitCode = args[0] === "browser" ? 0 : 1;`;

test("X 的结果被 opencli 整页丢掉时，直接取回已经读到的推文", async (t) => {
  stub(t, "other", "");
  script("agent-reach", reach);
  script("opencli", `const { env } = process;
const good = args.at(-1) === "--help 古巴" && args.at(-2) === "--" && args.includes("--coverage") && env.OPENCLI_PROFILE === "ctx" && !env.NEWS_SECRET && !env.HTTPS_PROXY;
const post = { text: "推文", url: "https://x.com/i/status/1", created_at: "Wed Feb 11 09:00:00 +0000 2026", likes: 3, replies: 1 };
console.log(JSON.stringify({ ok: good, data: { posts: [post, { ...post, created_at: "Wed Jan 01 09:00:00 +0000 2025" }] } }));`);
  assert.deepEqual(await siteSearch("x", "--help 古巴", end, t.signal), [
    { title: "推文", text: "推文", url: "https://x.com/i/status/1", at: end - day, heat: { likes: 3, replies: 1 } },
  ]);
});

test("X 取不回推文时照常说检索失败，其他报错和其他网站不走这条路", async (t) => {
  stub(t, "other", "");
  script("agent-reach", reach);
  script("opencli", `console.log('{"ok":true,"data":{"posts":[]}}');`);
  await assert.rejects(siteSearch("x", "古巴", end, t.signal), /^StopError: 检索失败。$|^Error: 检索失败。$/);
  script("opencli", `console.log('{"ok":true,"data":{"posts":[{"text":"不该出现","url":"https://x.com/i/status/1"}]}}');`);
  await assert.rejects(siteSearch("reddit", "古巴", end, t.signal), /检索失败/);
  script("agent-reach", `console.log(${JSON.stringify(failed("NEED_LOGIN"))}); process.exitCode = 1;`);
  await assert.rejects(siteSearch("x", "古巴", end, t.signal), /还没登录/);
});

test("网站按网络拦截时，说明和登录无关", async (t) => {
  stub(t, "agent-reach", failed("UPSTREAM_BROKEN", 'Reddit blocked it with its "blocked by network security" page (HTTP 403).'), 1);
  await assert.rejects(siteSearch("reddit", "古巴", end, t.signal), /拦截了来自本机网络的请求，和登录无关/);
});

test("勾选的来源都有自己的路线，和检索引擎无关", () => {
  const sources = ["hn", "youtube", "reddit", "x", "xiaohongshu"];
  const names = (engine: string) => routes(parseRetrieval({ engine, sources, agentReach: true })).map(({ name }) => name);
  const extra = ["last30days/youtube", "agent-reach/reddit", "agent-reach/x", "agent-reach/xiaohongshu", "agent-reach/exa"];
  assert.deepEqual(names("last30days"), ["last30days/hn", ...extra]);
  assert.deepEqual(names("native"), ["hn", ...extra]);
});

const input = { topic: "alpha", now: end * 1000, sources: [], previous: [] } as unknown as Research;
const hit = (n: string | number) => ({ title: "alpha " + n, text: "alpha 正文 " + n, url: "https://example.com/" + n, at: end - day });

test("没登录的来源本轮只试一次，其他来源照常", async (t) => {
  let tries = 0;
  const locked: Route = { name: "locked", search: async () => { tries++; throw new StopError("还没登录。"); } };
  const good: Route = { name: "good", search: async (term) => [{ ...hit(term), title: term }] };
  const { items, batches } = await searchTerms({ ...input, terms: ["alpha", "beta", "gamma"] }, t.signal, [locked, good]);
  assert.equal(tries, 1);
  assert.equal(items.length, 3);
  assert.equal(batches[0].error, "locked 还没登录。");
});

test("来源多时每个来源都能进两条", async (t) => {
  const many = Array.from({ length: 6 }, (_, i): Route => ({
    name: "r" + i,
    search: async () => [1, 2, 3].map((n) => hit(`${i}-${n}`)),
  }));
  const { items, batches } = await searchRoutes(input, t.signal, many);
  assert.equal(items.length, 12);
  assert.ok(batches.every(({ ids }) => ids.length === 2));
});

test("译好的英文只给英文网站用，其他来源用原文，并记下用了什么词", async (t) => {
  const seen: Record<string, string> = {};
  const all = routes(parseRetrieval({ engine: "last30days", sources: ["hn", "devto", "v2ex", "juejin", "youtube", "reddit", "x", "xiaohongshu"], agentReach: true }));
  const targets = all.map((route): Route => ({ ...route, search: async (term) => { seen[route.name.split("/")[1]] = term; return []; } }));
  const { batches } = await searchRoutes({ ...input, topic: "古巴军事冲突" }, t.signal, targets, "Cuba military conflict");
  const english = Object.keys(seen).filter((name) => seen[name] === "Cuba military conflict");
  assert.deepEqual(english.sort(), ["devto", "hn", "reddit"]);
  assert.ok(Object.values(seen).every((term) => /Cuba|古巴/.test(term)));
  assert.equal(batches.filter(({ note }) => note === "用英文搜「Cuba military conflict」").length, 3);
});

test("英文搜索词只收普通词", () => {
  assert.equal(validateQuery({ kind: "query", query: "Cuba U.S. strike" }), "Cuba U.S. strike");
  for (const query of ["古巴", '"Cuba"', "site:x.com Cuba", "-Cuba", "1", "", "a".repeat(81), "Cuba\nwar"])
    assert.throws(() => validateQuery({ kind: "query", query }), query);
  assert.throws(() => validateQuery({ kind: "query", query: "Cuba", extra: 1 }));
});
