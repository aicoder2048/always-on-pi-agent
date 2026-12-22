import assert from "node:assert/strict";
import { test } from "node:test";
import { workerName } from "../../../core/config.ts";
import { replyCard, replyMessage } from "../replies.ts";

test("回复卡和写进青鸟上下文的文本都标明是教练说的", () => {
  const card = replyCard("你掌握了 3 个词");
  assert.equal(card.badge, "Inbox → Worker → Outbox → TUI");
  assert.equal(card.title, `${workerName} · 回复`);
  assert.deepEqual(card.rows, [{ text: "你掌握了 3 个词" }]);
  assert.equal(replyMessage("你掌握了 3 个词"), `「${workerName}回复」你掌握了 3 个词`);
});
