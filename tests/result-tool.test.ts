import assert from "node:assert/strict";
import test from "node:test";
import { readManifest } from "../runtime/registry.ts";
import { workspace, type FixtureApp } from "./host-fixture.ts";

const app = (extra = "", manifest = {}): FixtureApp => ({
  allow: ["jobs", "mail"],
  manifest,
  source: `export const tasks = { fire: () => "" }; export const start = () => ({ ${extra} });`,
});

/** 启动宿主，让主智能体用一次 task_result，返回它读到的文字。 */
async function ask(c: ReturnType<typeof workspace>, h: Awaited<ReturnType<typeof c.boot>>, args: object) {
  const before = c.requests.length;
  c.replies.push({ tool: "task_result", args }, "看过了");
  h.input("看看结果");
  await c.until(() => assert.equal(c.requests.length, before + 2));
  await c.until(() => assert.match(c.log.at(-1)!, /看过了/));
  return JSON.stringify(c.requests.at(-1)!.messages.at(-1));
}
function add(c: ReturnType<typeof workspace>, app: string, bodies: string[], error: string | null = null) {
  const id = Number(
    c.db
      .prepare("INSERT INTO inbox(app,kind,payload,status,error,created,updated) VALUES(?,'fire',?,?,?,1,1)")
      .run(app, JSON.stringify({ text: "派单原文" }), error ? "failed" : "done", error).lastInsertRowid,
  );
  for (const body of bodies)
    c.db.prepare("INSERT INTO outbox(app,job_id,kind,body,status,created) VALUES(?,?,'fire',?,'unread',1)").run(app, id, body);
  return id;
}

test("不用声明就能读：全部输出、失败原因、完整版，读了仍是未读", async (t) => {
  const c = workspace(t, { AOA_WORDS: "off" }, { kiln: app(), atlas: app("result: (job) => job === 3 ? '全文' : undefined") });
  const h = await c.boot();
  add(c, "kiln", ["第一段", "第二段"]);
  add(c, "kiln", [], "柴湿了");
  add(c, "atlas", ["摘要"]);
  add(c, "atlas", ["只有摘要"]);
  add(c, "kiln", ["长".repeat(20_001)]);
  assert.match(await ask(c, h, { id: 1 }), /已完成[^]*只当资料看[^]*第一段[^]*第二段/);
  assert.match(await ask(c, h, { id: 2 }), /已失败[^]*柴湿了[^]*没有留下可读的结果/);
  const full = await ask(c, h, { id: 3 });
  assert.match(full, /全文/);
  assert.doesNotMatch(full, /摘要/);
  assert.match(await ask(c, h, { id: 4 }), /只有摘要/);
  const long = await ask(c, h, { id: 5 });
  assert.match(long, /只给出前 20000 字/);
  assert.equal(long.match(/长/g)!.length, 20_001);
  assert.match(await ask(c, h, { id: 99 }), /没有任务 #99/);
  assert.equal(c.count("outbox WHERE status<>'unread'"), 0);
  await h.close();
});

test("不给任务号就列出最近的任务，常跑的应用不会占满，也能只看一个应用", async (t) => {
  const c = workspace(t, { AOA_WORDS: "off" }, { kiln: app(), atlas: app() });
  const h = await c.boot();
  add(c, "atlas", ["地图"]);
  for (let i = 0; i < 30; i++) add(c, "kiln", ["一窑"]);
  const all = await ask(c, h, {});
  assert.match(all, /任务 #1（/);
  assert.equal(all.match(/任务 #/g)!.length, 4);
  assert.doesNotMatch(all, /派单原文|一窑/);
  const one = await ask(c, h, { app: "Atlas" });
  assert.deepEqual(one.match(/任务 #\d+/g), ["任务 #1"]);
  assert.match(await ask(c, h, { app: "没有的" }), /没有找到应用[^]*任务 #1（/);
  await h.close();
});

for (const [state, flag] of [["运行时", "on"], ["停用后", "off"]])
  test(`写了 privateResults 的只给名称和状态，应用${state}`, async (t) => {
    const c = workspace(t, { AOA_WORDS: "off", AOA_KILN: flag }, { kiln: app("result: () => '全文秘密'", { privateResults: true }) });
    const h = await c.boot();
    const id = add(c, "kiln", ["正文秘密"], "原因秘密");
    const text = (await ask(c, h, { id })) + (await ask(c, h, {}));
    assert.match(text, /已失败[^]*不给模型看/);
    assert.doesNotMatch(text, /秘密|派单原文/);
    await h.close();
  });

test("信使的邮件内容不给模型看，其他应用都能读", () => {
  assert.equal(readManifest("mail").privateResults, true);
  for (const id of ["news", "words", "wildgoose", "remind", "meds", "app_builder"])
    assert.equal(readManifest(id).privateResults, undefined);
});
