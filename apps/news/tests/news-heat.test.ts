import assert from "node:assert/strict";
import { test } from "node:test";
import { heatLabel, heatLevels, heatTotal, parseHeat } from "../heat.ts";
import { hits } from "../sources.ts";

test("热度只收已知的非负整数，缺失时是未知而不是零", () => {
  assert.deepEqual(parseHeat({ points: 10, comments: 4, views: 9000 }), { points: 10, comments: 4 });
  assert.deepEqual(parseHeat({ replies: 0 }), { replies: 0 });
  for (const value of [undefined, null, [], "10", {}, { points: -1 }, { points: 1.5 }, { points: "10" }])
    assert.equal(parseHeat(value), null);
  assert.equal(heatTotal({ points: 10, comments: 4 }), 14);
  assert.equal(heatLabel({ points: 10, comments: 4 }), "10 分 · 4 评论");
  assert.equal(heatLabel({ reactions: 5 }), "5 赞");
  assert.equal(heatLabel(null), "热度未知");
});

test("直连来源同样带热度，接口没给时标为未知", () => {
  const hn = { objectID: "1", title: "Robot", created_at_i: 1 };
  assert.deepEqual(hits("hn", { hits: [{ ...hn, points: 9, num_comments: 2 }, hn] }).map((h) => h.heat), [
    { points: 9, comments: 2 },
    null,
  ]);
  const dev = { title: "R", url: "https://dev.to/a/b", published_at: "2026-12-20T00:00:00Z" };
  assert.deepEqual(hits("devto", [{ ...dev, public_reactions_count: 3, comments_count: 0 }])[0].heat, {
    reactions: 3,
    comments: 0,
  });
  const v2ex = { _source: { id: 1, title: "R", created: "2026-12-20T00:00:00", replies: 6 } };
  assert.deepEqual(hits("v2ex", { hits: [v2ex] })[0].heat, { replies: 6 });
  const juejin = {
    result_model: { article_id: "1", article_info: { title: "R", ctime: "1", digg_count: 8, comment_count: 1 } },
  };
  assert.deepEqual(hits("juejin", { err_no: 0, data: [juejin] })[0].heat, { likes: 8, comments: 1 });
});

test("高低只在同一来源内比较，不同来源的数字不能互相压过", () => {
  const at = (host: string, points: number | null) => ({
    url: `https://${host}/${points}`,
    heat: points === null ? null : { points },
  });
  assert.deepEqual(
    heatLevels([at("a.com", 300), at("a.com", 200), at("a.com", 100), at("b.com", 9), at("b.com", 1), at("b.com", null)]),
    ["高", "中", "低", "高", "低", "未知"],
  );
});
