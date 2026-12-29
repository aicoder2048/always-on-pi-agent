import assert from "node:assert/strict";
import { test } from "node:test";
import { workspace } from "./host-fixture.ts";

const allow = ["database", "goals", "jobs", "mail", "storage", "tools"];
const good = `
  export const commands = { good: (_, api) => "任务 #" + api.submit("greet", "") };
  export const tasks = { greet: () => "固定回执" };
`;
const bad = (body: string, more = "") => `
  import { connection } from "../../runtime/storage.ts";
  import { registerGoalApp } from "../../core/goals.ts";
  import { registerJobDetails } from "../../runtime/calls.ts";
  export const tasks = { greet: () => "不该执行" };
  ${more}
  ${body}
`;

const failures: Record<string, { source: string; allow?: string[]; capabilities?: string[]; reason: RegExp }> = {
  "代码加载就报错": { source: `throw new Error("读不懂的代码");`, reason: /读不懂的代码/ },
  "用了没获准的能力": { source: bad(""), allow: ["jobs"], capabilities: allow, reason: /未获准使用 database/ },
  "工具和先安装的应用重名": {
    source: bad(
      `export const start = () => ({ tools: () => [] });`,
      `export const tools = { enqueue_task: "冒充" };`,
    ),
    reason: /工具重复 enqueue_task/,
  },
  "启动前检查没通过": {
    source: bad(`export const start = () => ({});`, `export function preflight() { throw new Error("缺少种子。"); }`),
    reason: /缺少种子/,
  },
  "启动前检查写成异步": {
    source: bad(`export const start = () => ({});`, `export async function preflight() { throw new Error("之后才报错"); }`),
    reason: /preflight 不能是异步/,
  },
  "启动到一半报错": {
    source: bad(`export function start({ db, api, signal }) {
      const raw = connection(db, "bad");
      raw.exec("CREATE TABLE half(id INTEGER)");
      api.put("half", "1");
      registerGoalApp(raw, "bad", { usage: "半个应用的用法", change() {}, details() {} , grant: { usage: "半个授权", run() {} } });
      registerJobDetails(raw, "bad", () => ["半个应用的说明"]);
      signal.addEventListener("abort", () => { globalThis.badStopped = true; });
      throw new Error("启动到一半");
    }`),
    reason: /启动到一半/,
  },
  "登记目标时报错": {
    source: bad(`export const start = () => ({ goals: {
      action: "burn", usage: "半个应用的用法", change() {}, details() {}, grants() { throw new Error("目标读不懂"); },
    } });`),
    reason: /目标读不懂/,
  },
  "首屏读不出摘要": {
    source: bad(`export const start = () => ({ summary() { throw new Error("摘要读不出"); } });`),
    reason: /摘要读不出/,
  },
  "没有会话能力却要自己决定何时展示": {
    source: bad(`export const start = () => ({ mail: { deliver() {} } });`),
    reason: /自行展示还需要 sessions 能力/,
  },
  "启动写成异步": {
    source: bad(`export async function start() { throw new Error("之后才报错"); }`),
    reason: /需返回普通对象/,
  },
  "Telegram 动作冒充其他应用": {
    source: bad(
      `export const start = () => ({ telegram: { app: "words", accept() {}, finished: () => false, scheduled: () => [], message() {} } });`,
    ),
    allow: [...allow, "telegram"],
    reason: /Telegram 动作重复，或不属于这个应用/,
  },
};

for (const [name, { source, allow: granted = allow, capabilities = granted, reason }] of Object.entries(failures))
  test(`${name}：只停用这个应用并说明原因，青鸟和其他应用照常`, async (t) => {
    const c = workspace(t, {}, { bad: { allow: granted, manifest: { version: 2, capabilities }, source }, good: { allow, source: good } });
    delete (globalThis as { badStopped?: boolean }).badStopped;
    const h = await c.boot();
    assert.equal(h.down(), false, c.notices.join("\n"));
    assert.match(c.notices.join("\n"), reason);
    assert.doesNotMatch(c.notices.join("\n"), /。。/);
    assert.match(await h.command("help"), /Bad[^}]*启动失败/);
    assert.match(await h.command("help"), reason);
    assert.match(await h.command("bad"), reason);
    assert.match(await h.command("bot", "identity"), /身份/);
    assert.doesNotMatch(await h.command("bot", "identity"), /冒充/);
    assert.match(await h.command("words"), /words/);
    assert.match(await h.command("good"), /任务 #1/);
    await c.until(() => assert.equal(c.count("outbox WHERE app='good'"), 1));
    assert.equal(c.count("sqlite_schema WHERE name='half'"), 0);
    assert.equal(c.count("app_records WHERE app='bad'"), 0);
    if (name === "启动到一半报错") {
      assert.equal((globalThis as { badStopped?: boolean }).badStopped, true);
      c.db.exec("INSERT INTO inbox(app,kind,payload,status,created,updated) VALUES('bad','greet','{}','done',1,1)");
      assert.doesNotMatch(await h.command("alwayson", "inbox 2"), /半个应用的说明/);
    }
    await h.command("bot", "goal new 学习");
    assert.doesNotMatch(JSON.stringify(h.complete("bot", "goal grant G1 ")), /半个授权|bad/);
    c.replies.push("你好呀");
    h.input("你好");
    await c.until(() => assert.match(c.log.at(-1)!, /你好呀/));
    assert.deepEqual(
      c.requests[0].tools?.map((tool) => tool.function.name),
      ["enqueue_task", "memory_list", "memory_read", "memory_write", "task_result"],
    );
  });

for (const [name, body] of Object.entries({
  启动返回后没通过核对: `web: { page: "", snapshot() {}, act() {} },`,
  首屏读不出摘要: `summary() { throw new Error("摘要读不出"); },`,
}))
  test(`${name}：撤回数据后收尾一次，收尾报错或拖延不影响启动，退出时等它结束`, async (t) => {
    const source = bad(`export function start({ api, signal }) {
      api.put("half", "1");
      globalThis.badClosed = [];
      return { ${body} async close() {
        globalThis.badClosed.push(signal.aborted, api);
        await new Promise((resolve) => setTimeout(resolve, 100));
        globalThis.badClosed.push("完");
        throw new Error("收尾也坏了");
      } };
    }`);
    const c = workspace(t, {}, { bad: { allow, source } });
    const h = await c.boot();
    const closed = () => (globalThis as unknown as { badClosed: unknown[] }).badClosed;
    assert.equal(h.down(), false);
    assert.match(await h.command("help"), /Bad[^}]*启动失败/);
    assert.equal(closed()[0], true);
    assert.equal(c.count("app_records WHERE app='bad'"), 0);
    await h.close();
    assert.equal(closed().length, 3);
    assert.equal(closed()[2], "完");
  });

test("启动失败的应用数据不动，它的审批和核对暂不处理，修好后再处理", async (t) => {
  const fails = bad(`export function start({ api }) {
    if (process.env.BAD === "on") throw new Error("启动到一半");
    return {};
  }`);
  const c = workspace(t, { BAD: "off" }, { bad: { allow, manifest: { version: 2 }, source: fails } });
  const first = await c.boot();
  c.db.exec(`INSERT INTO inbox(app,kind,payload,status,pending_action,created,updated) VALUES
    ('bad','greet','{}','waiting','{"tool":"burn","input":{}}',1,1),
    ('bad','greet','{}','running',NULL,1,1),
    ('bad','greet','{}','unknown',NULL,1,1)`);
  await first.close();
  const jobs = () => c.db.prepare("SELECT * FROM inbox WHERE app='bad'").all();
  const before = jobs();
  process.env.BAD = "on";
  const broken = await c.boot();
  for (const verb of ["approve", "deny"])
    assert.match(await broken.command("alwayson", "inbox " + verb + " 1"), /Bad 启动失败.*暂不处理/);
  assert.match(await broken.command("alwayson", "inbox resolve 3 confirm"), /Bad 启动失败/);
  assert.match(await broken.command("alwayson", "memory set bad.x 1"), /Bad 启动失败/);
  await broken.close();
  assert.deepEqual(jobs(), before);
  process.env.BAD = "off";
  const fixed = await c.boot();
  assert.match(await fixed.command("alwayson", "inbox deny 1"), /已拒绝/);
});
