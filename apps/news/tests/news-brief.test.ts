import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { openDb } from "../../../runtime/db.ts";
import { briefInput, validateBrief, validateTerms } from "../brief.ts";
import { createProvider } from "../provider.ts";
import { searchTerms, type Route } from "../research.ts";
import type { Hit } from "../sources.ts";
import type { Research, Source } from "../types.ts";

const now = Date.parse("2026-12-22T09:00:00Z");
const day = 86400;
const input: Research = {
  now,
  job: 1,
  attempt: 1,
  topic: "Software Factory",
  goal: "绝密目标",
  direct: false,
  interest: 1,
  previous: [],
  sources: [],
  history: { topics: ["代码审批自动化"], terms: ["AI code review"], interests: ["Always-on Agent"] },
};
const terms = { kind: "terms", terms: ["software factory", "coding agent", "agent cost"], why: "覆盖流程与成本" };

const hit = (n: number | string, points: number | null, text = "coding agent", age = 1): Hit => ({
  title: `Coding agent ${n}`,
  text: `${text} ${n}`,
  url: `https://news.ycombinator.com/item?id=${n}`,
  at: now / 1000 - age * day,
  heat: points === null ? null : { points },
});
const route = (search: Route["search"], name = "hn"): Route => ({ name, source: "hn", search });

test("拓展出三到四组不重复的搜索词，过长、过多或夹带换行都拒绝", () => {
  assert.deepEqual(validateTerms(terms), terms);
  for (const change of [
    { terms: ["a1", "b1"] },
    { terms: ["a1", "b1", "c1", "d1", "e1"] },
    { terms: ["Coding Agent", "coding  agent", "cost"] },
    { terms: ["a1", "b1", "x".repeat(65)] },
    { terms: ["a1", "b1", "c1\nd1"] },
    { terms: ["a1", "b1", "——"] },
    { why: "" },
    { goal: "x" },
  ])
    assert.throws(() => validateTerms({ ...terms, ...change }), /搜索词/);
});

test("每组词查每个来源，只取七天内的材料，日期未知的不算新鲜", async (t) => {
  const asked: unknown[] = [];
  const { items, batches } = await searchTerms(
    { ...input, terms: terms.terms },
    t.signal,
    [
      route(async (term, end, _signal, days) => {
        asked.push([term, end, days]);
        return term === "coding agent" ? [hit(1, 5), hit(2, 5, "coding agent", 8)] : [];
      }),
      { name: "agent-reach/exa", search: async () => [{ ...hit(3, 5), at: null }] },
    ],
  );
  assert.deepEqual(
    asked,
    terms.terms.map((term) => [term, now / 1000, 7]),
  );
  assert.deepEqual(
    items.map((s) => [s.id, s.title, s.heat]),
    [["S1", "Coding agent 1", { points: 5 }]],
  );
  assert.deepEqual(
    batches.map((batch) => [batch.name, batch.ids, batch.error]),
    [
      ["hn", ["S1"], undefined],
      ["agent-reach/exa", [], undefined],
    ],
  );
});

test("同一来源内热度高的在前，与搜索词无关的热门内容不占位置", async (t) => {
  const { items } = await searchTerms({ ...input, terms: ["coding agent"] }, t.signal, [
    route(async () => [
      hit("1", 3),
      { ...hit("2", 900), title: "Professional darts", text: "Brutal schedule" },
      hit("3", 80),
      hit("4", null),
    ]),
  ]);
  assert.deepEqual(
    items.map((s) => s.title),
    ["Coding agent 3", "Coding agent 1", "Coding agent 4"],
  );
});

test("来源给的靠后但更热门的材料也能入选", async (t) => {
  const { items } = await searchTerms({ ...input, terms: ["coding agent"] }, t.signal, [
    route(async () => Array.from({ length: 15 }, (_, i) => hit(i + 1, i))),
  ]);
  assert.equal(items[0].title, "Coding agent 15");
});

test("中文搜索词按字面匹配，不要求空格分词", async (t) => {
  const { items } = await searchTerms({ ...input, terms: ["智能体"] }, t.signal, [
    route(async () => [
      { ...hit(1, 1), title: "常驻智能体实践", text: "" },
      { ...hit(2, 9), title: "年终奖", text: "晒一晒" },
    ]),
  ]);
  assert.deepEqual(
    items.map((s) => s.title),
    ["常驻智能体实践"],
  );
});

test("词组要基本都出现才算相关，忽略虚词和单复数", async (t) => {
  const titles = async (term: string, names: string[]) => {
    const { items } = await searchTerms({ ...input, terms: [term] }, t.signal, [
      route(async () => names.map((title, i) => ({ ...hit(i + 1, 1), title, text: "" }))),
    ]);
    return items.map((s) => s.title);
  };
  assert.deepEqual(
    await titles("always-on agents", ["Darts players always on the road", "Revolte: an always-on agent"]),
    ["Revolte: an always-on agent"],
  );
  assert.deepEqual(await titles("software factory", ["Free software forever", "The software factories"]), [
    "The software factories",
  ]);
  assert.deepEqual(await titles("autonomous coding agents", ["AI coding agents", "Autonomous cars"]), [
    "AI coding agents",
  ]);
});

test("各组词轮流入选，合计不超过二十四条", async (t) => {
  const { items } = await searchTerms({ ...input, terms: ["alpha", "beta", "gamma"] }, t.signal, [
    route(async (term) =>
      Array.from({ length: 20 }, (_, i) => ({
        ...hit(`${term.length}${term.charCodeAt(0)}${i}`, 100 - i),
        title: `${term} ${i}`,
      })),
    ),
  ]);
  assert.equal(items.length, 24);
  assert.deepEqual(
    items.slice(0, 4).map((s) => s.title),
    ["alpha 0", "beta 0", "gamma 0", "alpha 1"],
  );
});

test("以前简报引用过的材料和换了链接的同一篇不再出现", async (t) => {
  const past = { ...hit(1, 1), id: "S1", origin: "https://blog.example/a", published: null } as unknown as Source;
  const { items } = await searchTerms(
    { ...input, terms: ["coding agent"], previous: [{ ...past, fingerprint: "old", excerpt: "" }] },
    t.signal,
    [
      route(async () => [
        hit(1, 9),
        { ...hit(5, 9), origin: "https://blog.example/a?utm_source=x" },
        { ...hit(6, 9), title: "Coding Agent 1" },
        hit(7, 1),
      ]),
    ],
  );
  assert.deepEqual(
    items.map((s) => s.title),
    ["Coding agent 7"],
  );
});

test("一组词失败不影响其他组，全部失败才算这个来源失败", async (t) => {
  const partial = route(async (term) => {
    if (term === "beta") throw new Error("private");
    return [{ ...hit(1, 1), title: "alpha" }];
  });
  const broken = route(async () => {
    throw new Error("private");
  }, "devto");
  const { items, batches } = await searchTerms({ ...input, terms: ["alpha", "beta"] }, t.signal, [partial, broken]);
  assert.equal(items.length, 1);
  assert.equal(batches[0].error, undefined);
  assert.match(batches[0].note!, /1 组词检索失败/);
  assert.match(batches[1].error!, /devto/);
  assert.doesNotMatch(JSON.stringify(batches), /private/);
});

test("取消后不再发出后面的搜索词", async () => {
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(
    searchTerms({ ...input, terms: ["alpha", "beta"] }, controller.signal, [
      route(async () => {
        calls++;
        controller.abort();
        return [];
      }),
    ]),
  );
  assert.equal(calls, 1);
});

test("拓展时模型看到兴趣和写过的主题，看不到目标，搜索词因此不会带出目标", async (t) => {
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
  faux.setResponses([fauxAssistantMessage(JSON.stringify(terms))]);
  const provider = createProvider(db, "v1", { registry, fixtures: true });
  assert.equal(provider.blocked, undefined);
  assert.deepEqual(await provider.expand!(input, t.signal), terms);
  const [, context] = streamed.mock.calls[0].arguments;
  const { content } = context.messages[0];
  assert.ok(typeof content === "string");
  const { now: at, ...seen } = JSON.parse(content);
  assert.equal(at, new Date(now).toISOString());
  assert.deepEqual(seen, {
    interest: "Software Factory",
    recentTopics: ["代码审批自动化"],
    recentTerms: ["AI code review"],
    otherInterests: ["Always-on Agent"],
  });
  assert.doesNotMatch(context.systemPrompt!, /\{智能体名字\}/);
  assert.equal(db.prepare("SELECT count(*) n FROM model_calls").get()!.n, 1);
});

const source = (n: number, change: Partial<Source> = {}): Source => ({
  id: "S" + n,
  title: "Agent " + n,
  url: "https://news.ycombinator.com/item?id=" + n,
  origin: "https://example.com/" + n,
  published: new Date(now - n * day * 1000).toISOString(),
  excerpt: "Cuts review time by 40%.",
  fingerprint: String(n),
  fetched: now,
  heat: { points: 100 - n },
  ...change,
});
const research = { ...input, terms: terms.terms, sources: [source(1), source(2), source(5)] };
const topic = { title: "多人协作写代码", what: "一个团队公开了做法。", why: "关系到流程设计。", sources: ["S1"] };
const brief = {
  kind: "brief",
  title: "协作与成本",
  summary: "最近在聊协作方式。",
  topics: [topic, { ...topic, title: "运行成本", views: "有人觉得太贵。", sources: ["S2", "S5"] }],
  coverage: "只看了一个社区。",
};

test("简报覆盖一到五个主题，引用只能来自本轮材料，看法可以省略", () => {
  assert.deepEqual(validateBrief(research, brief), brief);
  const six = Array.from({ length: 6 }, (_, i) => ({ ...topic, title: "主题" + i }));
  for (const change of [
    { topics: [] },
    { topics: six },
    { topics: [{ ...topic, sources: ["S9"] }] },
    { topics: [{ ...topic, sources: [] }] },
    { topics: [{ ...topic, sources: ["S1", "S1"] }] },
    { topics: [{ ...topic, what: "第一行\n\n标题 · 假的" }] },
    { topics: [{ ...topic, url: "https://example.com" }] },
    { followUp: "x" },
    { coverage: " " },
  ])
    assert.throws(() => validateBrief(research, { ...brief, ...change }));
});

test("格式错误时指出字段，不带出模型写的内容", () => {
  const long = { ...brief, topics: [{ ...topic, why: "私密".repeat(300) }] };
  assert.throws(() => validateBrief(research, long), { message: "简报格式错误（/topics/0/why）。" });
});

test("主题按热度从高到低排，零互动的不算热门", () => {
  const at = (n: number, points: number, host: string) => ({
    ...source(n),
    url: `https://${host}/${n}`,
    heat: { points, comments: 0 },
  });
  const sources = [at(1, 0, "dev.to"), at(2, 3, "news.ycombinator.com"), at(3, 232, "news.ycombinator.com")];
  const topics = [1, 2, 3].map((n) => ({ ...topic, title: "主题" + n, sources: ["S" + n] }));
  const result = validateBrief({ ...research, sources }, { ...brief, topics });
  assert.ok(result.kind === "brief");
  assert.deepEqual(
    result.topics.map((t) => t.title),
    ["主题3", "主题2", "主题1"],
  );
});

test("同一期主题不能重复，也不能换期重写以前的主题", () => {
  const twice = (second: object) => ({ ...brief, topics: [topic, { ...topic, ...second }] });
  assert.throws(() => validateBrief(research, twice({ sources: ["S2"] })), /主题重复/);
  assert.throws(() => validateBrief(research, twice({ title: "换个名字" })), /主题重复/);
  assert.throws(() => validateBrief(research, { ...brief, topics: [{ ...topic, title: "代码审批 自动化" }] }), {
    message: /写过/,
  });
});

test("热度数字由页面填写，正文自写的会被拒绝，材料里本来有的不受影响", () => {
  const says = (what: string, sources = research.sources) =>
    validateBrief({ ...research, sources }, { ...brief, topics: [{ ...topic, what }] });
  for (const text of ["获得 1,200 个赞。", "引来 35 条评论。", "拿到 300 points。", "有 2 万点赞。"])
    assert.throws(() => says(text), /热度数字/);
  assert.ok(says("评审时间减少 40%，GPT-6.3 也在用。"));
  assert.ok(says("作者整理了 500 条评论。", [source(1, { excerpt: "We read 500 comments." })]));
  const discussed = [source(1, { comments: ["I got 700 upvotes for this."] })];
  assert.ok(says("有评论称自己拿过 700 赞。", discussed));
  assert.throws(() => says("有 3 条评论认为太贵。", discussed), /热度数字/);
});

test("不出简报只有两种理由，无法核实不在其中", () => {
  assert.deepEqual(validateBrief(research, { kind: "quiet", cause: "unrelated" }), {
    kind: "quiet",
    reason: "最近 7 天的材料都与这个兴趣无关。",
  });
  assert.match((validateBrief(research, { kind: "quiet", cause: "repeated" }) as { reason: string }).reason, /写过/);
  for (const raw of [
    { kind: "quiet", cause: "unverified" },
    { kind: "quiet", reason: "无法核实" },
  ])
    assert.throws(() => validateBrief(research, raw));
});

test("写稿时只给模型相对热度和新旧，不给目标、链接和热度原数", () => {
  const seen = JSON.parse(
    briefInput({ ...research, sources: [source(1), source(5, { excerpt: "仅标题 Agent 5", heat: null })] }),
  );
  assert.equal(seen.interest, "Software Factory");
  assert.deepEqual(seen.recentTopics, ["代码审批自动化"]);
  assert.deepEqual(
    seen.sources.map((s: Record<string, unknown>) => [s.id, s.site, s.recent, s.heat, s.titleOnly]),
    [
      ["S1", "news.ycombinator.com", true, "高", false],
      ["S5", "news.ycombinator.com", false, "未知", true],
    ],
  );
  assert.doesNotMatch(JSON.stringify(seen), /绝密|https:|99|points/);
});

test("互动最多的一条告诉模型必须写，互动太少时不强求", () => {
  const must = (...points: (number | null)[]) => {
    const sources = points.map((n, i) => source(i + 1, { heat: n === null ? null : { points: n } }));
    return JSON.parse(briefInput({ ...research, sources })).mustCover;
  };
  assert.equal(must(30, 116, 50), "S2");
  assert.equal(must(20, null), "S1");
  assert.equal(must(19, 3), undefined);
  assert.equal(must(null), undefined);
});

test("评论交给模型，有评论的材料不算只有标题", () => {
  const bare = { excerpt: "仅标题 Agent" };
  const sources = [source(1, { ...bare, comments: ["太贵了"] }), source(2, bare), source(3)];
  const seen = JSON.parse(briefInput({ ...research, sources }));
  assert.deepEqual(
    seen.sources.map((s: Record<string, unknown>) => [s.titleOnly, s.comments]),
    [
      [false, ["太贵了"]],
      [true, undefined],
      [false, undefined],
    ],
  );
});

test("限流的来源在两组词之间稍等，取消时立即停止等待", async (t) => {
  const at: number[] = [];
  const slow: Route = { ...route(async () => (at.push(performance.now()), [])), pauseMs: 60 };
  await searchTerms({ ...input, terms: ["a1", "b1"] }, t.signal, [slow]);
  assert.ok(at[1] - at[0] >= 55);
  const controller = new AbortController();
  const began = performance.now();
  const waiting = searchTerms({ ...input, terms: ["a1", "b1"] }, controller.signal, [{ ...slow, pauseMs: 60_000 }]);
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(waiting);
  assert.ok(performance.now() - began < 5000);
});
