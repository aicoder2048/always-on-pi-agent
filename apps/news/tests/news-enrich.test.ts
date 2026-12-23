import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { enrich, isPublic, readSummary, type Net, type Reply } from "../enrich.ts";
import type { Source } from "../types.ts";

const page = (description: string) =>
  `<html><head><title>x</title><meta name="description" content="${description}"></head><body>正文不读</body></html>`;

async function* once(text: string) {
  yield Buffer.from(text);
}
const reply = (body: string, extra: Partial<Reply> = {}): Reply => ({
  status: 200,
  type: "text/html; charset=utf-8",
  body: once(body),
  close() {},
  ...extra,
});

/** 假网络。resolve 默认给公开地址，记录每次实际连接。 */
function net(
  pages: Record<string, () => Reply | Promise<Reply>>,
  hosts: Record<string, string[]> = {},
): Net & { opened: [string, string][] } {
  const opened: [string, string][] = [];
  return {
    opened,
    resolve: async (host) => hosts[host] ?? ["93.184.215.14"],
    async open(url, address) {
      const page = url.origin + url.pathname;
      opened.push([page, address]);
      const found = pages[page];
      if (!found) throw new Error("没有这个页面 " + page);
      return found();
    },
  };
}

const source = (n: number, extra: Partial<Source> = {}): Source => ({
  id: "S" + n,
  title: "Title " + n,
  url: "https://news.ycombinator.com/item?id=" + n,
  origin: `https://site${n}.example/post`,
  published: "2026-12-22T00:00:00Z",
  excerpt: "仅标题 Title " + n,
  fingerprint: "f" + n,
  fetched: 1,
  heat: { points: n, comments: 0 },
  ...extra,
});

function comments(t: TestContext, items: Record<number, unknown>) {
  const asked: number[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL | string, init: RequestInit) => {
    const { origin, pathname } = new URL(url);
    assert.equal(origin, "https://hacker-news.firebaseio.com");
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "error");
    const id = Number(pathname.match(/^\/v0\/item\/(\d+)\.json$/)![1]);
    asked.push(id);
    if (!(id in items)) return new Response("", { status: 500 });
    return Response.json(items[id]);
  });
  return asked;
}

test("本机、内网和保留地址都不算公开地址", () => {
  for (const address of [
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1",
    "0.0.0.0", "192.0.0.1", "192.0.2.1", "198.18.0.1", "198.51.100.1", "203.0.113.1", "224.0.0.1", "240.0.0.1",
    "255.255.255.255", "::", "::1", "fe80::1", "fc00::1", "fd12::1", "ff02::1", "::ffff:127.0.0.1",
    "::ffff:8.8.8.8", "64:ff9b::7f00:1", "2002:7f00:1::", "2001::1", "2001:db8::1", "3fff::1", "不是地址", "",
  ])
    assert.equal(isPublic(address), false, address);
  for (const address of ["8.8.8.8", "172.32.0.1", "160.79.104.10", "2607:6bc0::10", "2600:1901:0:4d00::"])
    assert.equal(isPublic(address), true, address);
});

test("读网页自带的摘要，连接的就是检查过的地址", async (t) => {
  const web = net({ "https://a.example/p": () => reply(page("It&#x27;s  a <b>small</b> &amp; fast tool")) });
  assert.equal(await readSummary("https://a.example/p#top", t.signal, web), "It's a small & fast tool");
  assert.deepEqual(web.opened, [["https://a.example/p", "93.184.215.14"]]);
});

test("摘要的几种写法都能读到，没有就是空", async (t) => {
  for (const [html, expected] of [
    [`<meta content='单引号 it"s' name='description'>`, `单引号 it"s`],
    [`<META PROPERTY="og:description" CONTENT="社交摘要">`, "社交摘要"],
    [`<meta property="og:description" content="社交摘要"><meta name="description" content="页面摘要">`, "页面摘要"],
    [`<meta name="description" content="论文页面"><meta property="og:description" content="更长的那个才是论文摘要">`, "更长的那个才是论文摘要"],
    [`<meta name="description" content=""><meta property="og:description" content="社交摘要">`, "社交摘要"],
    [`<meta name="twitter:description" content="不读">`, ""],
    [`<title>没有摘要</title>`, ""],
    [`</head><body><meta name="description" content="正文里的不算">`, ""],
  ])
    assert.equal(await readSummary("https://a.example/", t.signal, net({ "https://a.example/": () => reply(html) })), expected);
});

test("按网页声明的编码解码，不认识的编码跳过", async (t) => {
  const gbk = Buffer.concat([
    Buffer.from(`<meta name="description" content="`),
    Buffer.from([0xd6, 0xd0, 0xce, 0xc4]),
    Buffer.from(`"></head>`),
  ]);
  const body = async function* () {
    yield gbk;
  };
  const read = (type: string) =>
    readSummary("https://a.example/", t.signal, net({ "https://a.example/": () => reply("", { type, body: body() }) }));
  assert.equal(await read("text/html; charset=gbk"), "中文");
  await assert.rejects(read("text/html; charset=nope"));
});

test("非 https、带账号、改端口或直接写地址的网址，不解析也不连接", async (t) => {
  for (const url of [
    "http://a.example/", "ftp://a.example/", "file:///etc/passwd", "https://u:p@a.example/", "https://a.example:8443/",
    "https://127.0.0.1/", "https://2130706433/", "https://0x7f.1/", "https://[::1]/", "https://8.8.8.8/", "乱写",
  ]) {
    const web = net({});
    web.resolve = async () => assert.fail("不该解析 " + url);
    await assert.rejects(readSummary(url, t.signal, web), /不允许访问/, url);
    assert.deepEqual(web.opened, []);
  }
});

test("域名解析到内网就拒绝，公开和内网混在一起也拒绝", async (t) => {
  for (const addresses of [["127.0.0.1"], ["10.0.0.1"], ["::1"], ["8.8.8.8", "192.168.1.1"], []]) {
    const web = net({ "https://a.example/": () => reply(page("x")) }, { "a.example": addresses });
    await assert.rejects(readSummary("https://a.example/", t.signal, web), /不允许访问/);
    assert.deepEqual(web.opened, []);
  }
});

test("每次跳转重新检查，最多跳三次", async (t) => {
  const jump = (location: string) => () => reply("", { status: 302, location });
  const inside = net(
    { "https://a.example/": jump("https://inside.example/"), "https://inside.example/": () => reply(page("内网")) },
    { "inside.example": ["10.0.0.1"] },
  );
  await assert.rejects(readSummary("https://a.example/", t.signal, inside), /不允许访问/);
  assert.equal(inside.opened.length, 1);
  for (const location of ["http://b.example/", "https://169.254.169.254/latest", "file:///etc/passwd"])
    await assert.rejects(
      readSummary("https://a.example/", t.signal, net({ "https://a.example/": jump(location) })),
      /不允许访问/,
    );

  const chain = (count: number) => {
    const pages: Parameters<typeof net>[0] = {};
    for (let i = 0; i < count; i++) pages["https://a.example/" + i] = jump("/" + (i + 1));
    pages["https://a.example/" + count] = () => reply(page("到了"));
    return net(pages);
  };
  assert.equal(await readSummary("https://a.example/0", t.signal, chain(3)), "到了");
  const long = chain(4);
  await assert.rejects(readSummary("https://a.example/0", t.signal, long), /跳转/);
  assert.equal(long.opened.length, 4);
});

test("网站拒绝、非网页和压缩内容都放弃，并关闭连接", async (t) => {
  for (const extra of [
    { status: 401 }, { status: 403 }, { status: 500 }, { status: 302 }, { type: "application/pdf" },
    { type: "image/png" }, { type: "" }, { encoding: "gzip" },
  ] as Partial<Reply>[]) {
    let closed = 0;
    const web = net({ "https://a.example/": () => reply(page("x"), { ...extra, close: () => closed++ }) });
    await assert.rejects(readSummary("https://a.example/", t.signal, web));
    assert.equal(closed, 1);
  }
});

test("读到页面头部结束就停，五百一十二 KiB 内没有结束就放弃", async (t) => {
  let sent = 0;
  let closed = 0;
  const endless = async function* (head: string) {
    yield Buffer.from(head);
    for (;;) {
      sent += 65536;
      yield Buffer.alloc(65536, 32);
    }
  };
  const read = (head: string) =>
    readSummary(
      "https://a.example/",
      t.signal,
      net({ "https://a.example/": () => reply("", { body: endless(head), close: () => closed++ }) }),
    );
  assert.equal(await read(page("头部很短")), "头部很短");
  assert.equal(sent, 0);
  await assert.rejects(read(`<meta name="description" content="x">`), /512 KiB/);
  assert.ok(sent <= 512 * 1024 + 65536);
  assert.equal(closed, 2);
});

test("恶意的头部不会拖慢程序", async (t) => {
  const begin = performance.now();
  for (const html of ["<meta ".repeat(80_000), '<meta ""'.repeat(60_000), '<meta "'.repeat(70_000), `<meta description ${"a".repeat(1900)}>`.repeat(250)])
    await readSummary("https://a.example/", t.signal, net({ "https://a.example/": () => reply(html) }));
  assert.ok(performance.now() - begin < 2000);
});

test("只有标题的补摘要，编号、链接和去重指纹不变，已有正文的不读原文", async (t) => {
  comments(t, {});
  const web = net({ "https://site1.example/post": () => reply(page("原文自己的一句话介绍")) });
  const items = [source(1), source(2, { excerpt: "作者写的正文" })];
  const before = structuredClone(items);
  assert.deepEqual(await enrich(items, t.signal, web), [{ ...before[0], excerpt: "原文自己的一句话介绍" }, before[1]]);
  assert.deepEqual(items, before);
  assert.equal(web.opened.length, 1);
});

test("摘要只是重复标题时仍算只有标题", async (t) => {
  comments(t, {});
  const web = net({ "https://site1.example/post": () => reply(page("title  1!")) });
  assert.equal((await enrich([source(1)], t.signal, web))[0].excerpt, "仅标题 Title 1");
});

test("评论按页面顺序取前三条，跳过已删除和空的，每条最多三百字", async (t) => {
  const asked = comments(t, {
    1: { id: 1, kids: [11, 12, 13, 14, 15, 16, 17] },
    11: { id: 11, type: "comment", text: "First <p>it&#x27;s <a href=\"https://x.example\">ok</a>" },
    12: { id: 12, type: "comment", deleted: true },
    13: { id: 13, type: "comment", dead: true, text: "被屏蔽" },
    14: { id: 14, type: "comment", text: "长".repeat(400) },
    15: null,
    16: { id: 16, type: "comment", text: "第三条" },
    17: { id: 17, type: "comment", text: "第四条" },
  });
  const [item] = await enrich([source(1, { excerpt: "正文", heat: { points: 1, comments: 9 } })], t.signal, net({}));
  assert.deepEqual(item.comments, ["First it's ok", "长".repeat(300), "第三条"]);
  assert.ok(asked.length <= 9);
});

test("只贴链接的评论不占名额，带看法的链接保留", async (t) => {
  const link = '<a href="https://x.example/a">https:&#x2F;&#x2F;x.example&#x2F;a</a>';
  const opinion = "The report says otherwise, and the numbers do not add up at all: ";
  comments(t, {
    1: { id: 1, kids: [11, 12, 13, 14] },
    11: { id: 11, text: "Gift link: " + link },
    12: { id: 12, text: opinion + link },
    13: { id: 13, text: "Nice." },
    14: { id: 14, text: link },
  });
  const [item] = await enrich([source(1, { excerpt: "正文", heat: { points: 1, comments: 4 } })], t.signal, net({}));
  assert.deepEqual(item.comments, [opinion + "https://x.example/a", "Nice."]);
});

test("没有评论的不去查，读不到评论时原样返回", async (t) => {
  const asked = comments(t, { 2: { id: 2 }, 3: { id: 3, kids: ["../x", -1, 1.5] } });
  const items = [1, 2, 3, 4].map((n) =>
    source(n, { excerpt: "正文", heat: { points: 1, comments: n === 1 ? 0 : 5 } }),
  );
  assert.deepEqual(await enrich(items, t.signal, net({})), items);
  assert.deepEqual(asked.toSorted(), [2, 3, 4]);
});

test("摘要和评论各补最热的十条 HN 材料，只有标题的冷帖不挤掉热帖的评论", async (t) => {
  comments(t, {});
  const items = [
    source(50, { url: "https://dev.to/a/b", heat: { reactions: 999 } }),
    ...Array.from({ length: 12 }, (_, i) => source(i + 1)),
  ];
  const web = net({});
  assert.deepEqual(await enrich(items, t.signal, web), items);
  assert.deepEqual(
    web.opened.map(([url]) => Number(url.match(/\d+/)![0])).toSorted((a, b) => a - b),
    [3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
  );

  const asked = comments(t, {});
  const busy = Array.from({ length: 22 }, (_, i) =>
    source(i + 1, { heat: { points: i + 1, comments: 1 }, ...(i > 10 && { excerpt: "正文" }) }),
  );
  await enrich(busy, t.signal, net({}));
  assert.deepEqual(
    asked.toSorted((a, b) => a - b),
    [13, 14, 15, 16, 17, 18, 19, 20, 21, 22],
  );
});

test("一条失败或卡住不影响其他，已拿到的评论仍保留", async (t) => {
  comments(t, { 2: { id: 2, kids: [21] }, 21: { id: 21, type: "comment", text: "有用的评论" } });
  const web = net({
    "https://site1.example/post": () => reply(page("第一条的摘要")),
    "https://site2.example/post": () => new Promise(() => {}),
  });
  const begin = performance.now();
  const result = await enrich(
    [source(1), source(2, { heat: { points: 2, comments: 1 } }), source(3)],
    t.signal,
    web,
    50,
  );
  assert.ok(performance.now() - begin < 1000);
  assert.equal(result[0].excerpt, "第一条的摘要");
  assert.equal(result[1].excerpt, "仅标题 Title 2");
  assert.deepEqual(result[1].comments, ["有用的评论"]);
  assert.deepEqual(result[2], source(3));
});

test("用户中止时立刻停下，不当作补不到", async (t) => {
  comments(t, {});
  const controller = new AbortController();
  const work = enrich([source(1)], controller.signal, net({ "https://site1.example/post": () => new Promise(() => {}) }));
  controller.abort(new Error("停"));
  await assert.rejects(work, /停/);
});
