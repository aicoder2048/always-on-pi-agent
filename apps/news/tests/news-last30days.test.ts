import assert from "node:assert/strict";
import { test } from "node:test";
import { last30days } from "../skills/last30days/index.ts";
import { fixture, validReplies, names, start, end } from "./fixtures/last30days.ts";

test("实际 last30days 四源搜索和解析，精确 30 日范围及单次请求", async (t) => {
  const requests = fixture(t, validReplies());
  for (const source of names) {
    const hits = await last30days(source, "robot", end, t.signal);
    assert.deepEqual(
      hits.map((hit) => hit.at),
      [start, end],
    );
    assert.match(hits[0].title, /Robot/);
    assert.match(hits[0].text, /Robot/);
    if (source === "hn") {
      assert.equal(hits[0].url, "https://news.ycombinator.com/item?id=2");
      assert.equal(hits[0].text, "Robot & arm");
      assert.equal(hits[0].origin, "https://example.com/robot");
    } else if (source === "devto") {
      assert.equal(hits[0].url, "https://dev.to/member/robot-1");
      assert.equal(hits[0].origin, "https://example.com/devto");
    } else if (source === "v2ex") {
      assert.equal(hits[0].url, "https://www.v2ex.com/t/2");
      assert.equal(hits[0].text, "Robot & discussion");
    } else {
      assert.equal(hits[0].url, "https://juejin.cn/post/7444264710123342341");
    }
  }
  const records = requests();
  assert.deepEqual(
    records.map((r) => r.host),
    ["hn.algolia.com", "dev.to", "www.sov2ex.com", "api.juejin.cn"],
  );
  for (const request of records) {
    assert.equal(request.timeout, 15);
    assert.ok(
      Object.keys(request.headers).every((key) =>
        ["Accept", "Content-Type", "User-Agent", "Accept-Encoding"].includes(key),
      ),
    );
    const url = new URL("https://" + request.host + request.path);
    if (request.host === "api.juejin.cn") {
      assert.equal(request.method, "POST");
      assert.equal(url.pathname, "/search_api/v1/search");
      assert.equal(request.body.key_word, "robot");
      assert.equal(request.body.cursor, "0");
    } else {
      assert.equal(request.method, "GET");
      assert.equal(url.searchParams.get(request.host === "hn.algolia.com" ? "query" : "q"), "robot");
      if (request.host === "hn.algolia.com") {
        assert.equal(url.pathname, "/api/v1/search");
        assert.equal(url.searchParams.get("numericFilters"), `created_at_i>=${start},created_at_i<=${end}`);
      } else if (request.host === "www.sov2ex.com") {
        assert.equal(url.searchParams.get("gte"), String(start));
        assert.equal(url.searchParams.get("lte"), String(end));
      }
    }
  }
});

test("近期检索保留全部结果再比热度，三十天检索仍是八条", async (t) => {
  const replies = validReplies();
  const [sample] = (replies.hn.json as { hits: object[] }).hits;
  replies.hn.json = {
    hits: Array.from({ length: 15 }, (_, i) => ({ ...sample, objectID: String(i + 1), created_at_i: end, points: 10 + i })),
  };
  fixture(t, replies);
  assert.equal((await last30days("hn", "robot", end, t.signal, 7)).length, 15);
  assert.equal((await last30days("hn", "robot", end, t.signal)).length, 8);
});

test("响应无效、跳转、超限和接口错误均抛出已脱敏错误", async (t) => {
  const requests = fixture(t, {
    hn: { raw: "{private" },
    devto: { status: 302, json: [] },
    v2ex: { raw: "private".repeat(100_000) },
    juejin: { json: { err_no: 1, err_msg: "private", data: [] } },
  });
  for (const name of names) {
    await assert.rejects(last30days(name, "robot", end, t.signal), /^Error: last30days 数据源查询失败$/);
  }
  assert.equal(requests().length, 4);
});

test("取消中止实际子进程及已经取消的请求", async (t) => {
  const replies = validReplies();
  replies.hn = { hang: true };
  const requests = fixture(t, replies);
  const controller = new AbortController();
  const pending = last30days("hn", "robot", end, controller.signal);
  const rejected = assert.rejects(pending, /last30days 数据源查询失败/);
  try {
    await t.waitFor(() => assert.equal(requests().length, 1), { timeout: 8000 });
  } finally {
    controller.abort("private");
  }
  await rejected;
  await assert.rejects(last30days("devto", "robot", end, controller.signal), /last30days 数据源查询失败/);
  assert.equal(requests().length, 1);
});

test("四源都带出热度，窗口可以缩短到七天", async (t) => {
  const requests = fixture(t, validReplies());
  const heat: Record<string, unknown> = {};
  for (const source of names) {
    const hits = await last30days(source, "robot", end, t.signal, 7);
    assert.deepEqual(
      hits.map((hit) => hit.at),
      [end],
    );
    heat[source] = hits[0].heat;
  }
  assert.deepEqual(heat, {
    hn: { points: 10, comments: 4 },
    devto: { reactions: 5, comments: 1 },
    v2ex: { replies: 2 },
    juejin: { likes: 7, comments: 3 },
  });
  const url = new URL("https://hn" + requests()[0].path);
  assert.equal(
    url.searchParams.get("numericFilters"),
    `created_at_i>=${end - 7 * 86400},created_at_i<=${end}`,
  );
});
