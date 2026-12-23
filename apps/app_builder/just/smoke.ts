import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

// 用法 SMOKE_APP=<标识> node --test smoke.ts。用当前目录的宿主完整启动一次，模型和 Telegram 由替身应答。
const id = process.env.SMOKE_APP!;
const path = pathToFileURL(resolve("tests/host-fixture.ts")).href;
const { workspace }: typeof import("../../../tests/host-fixture.ts") = await import(path);

test(id + " 能随宿主启动、聊天和退出", async (t) => {
  const { PATH } = process.env;
  const c = workspace(t, {
    ["AOA_" + id.toUpperCase()]: "on",
    AOA_TELEGRAM: "on",
    AOA_TELEGRAM_CHAT: "off",
    TELEGRAM_BOT_TOKEN: "123:stub",
  }, {});
  writeFileSync("context/channels.json", JSON.stringify({ telegram: { chatIds: ["7"], notify: true } }));
  // 应用的启动前检查可能要找本机命令。替身 pi 仍排在最前。
  process.env.PATH += ":" + PATH;
  const h = await c.boot();
  assert.equal(h.down(), false, c.notices.join("\n"));
  assert.ok(h.commands.has("aoa:" + id), `apps/installed.json 没有登记 ${id}，或缺少 apps/${id}/index.ts`);
  assert.doesNotMatch(await h.command(id), /启动失败/);
  assert.doesNotMatch(c.notices.join("\n"), /没有放进 Telegram 菜单/);
  const { tools } = await import(pathToFileURL(resolve(`apps/${id}/index.ts`)).href);
  c.replies.push("好");
  h.input("你好");
  await c.until(() => assert.equal(c.requests.length, 1));
  const given = c.requests[0].tools?.map((tool) => tool.function.name) ?? [];
  for (const name of Object.keys(tools ?? {})) assert.ok(given.includes(name), `工具 ${name} 没有交给主智能体\n${c.notices.join("\n")}`);
  await h.close();
});
