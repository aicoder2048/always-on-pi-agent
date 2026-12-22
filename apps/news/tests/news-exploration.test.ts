import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyExploration } from "./fixtures/exploration.ts";

test("真实队列在同一份首日记录上区分转载、新证据和无关材料", async () => {
  await verifyExploration("robot", "script", () => {});
});

for (const strategy of ["publish", "wait", "invalid", "rename"] as const) {
  test("验收会拒绝错误策略 " + strategy, async () => {
    await assert.rejects(
      verifyExploration("robot", strategy, () => {}),
      /旧证据|投递数与新增证据不匹配|引用的材料编号|已有待跟踪问题/,
    );
  });
}
