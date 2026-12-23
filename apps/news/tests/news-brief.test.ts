import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { openDb } from "../../../runtime/db.ts";
import { validateTerms } from "../brief.ts";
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
