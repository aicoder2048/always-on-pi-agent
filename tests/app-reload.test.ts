import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { AppInstaller } from "../runtime/app-api.ts";
import { installApp, workspace, type FixtureApp } from "./host-fixture.ts";

const allow = ["storage", "jobs", "mail", "deliver", "tools", "telegram", "web"];
/** 装应用的应用。测试从 globalThis 取它拿到的接口。 */
const shop: FixtureApp = {
  allow: ["apps"],
  source: `export function start(host) { globalThis.shop = host.apps; return {}; }`,
};
/** 每个版本都有自己的命令、工具、网页和 Telegram 动作，文字里带版本。部分内容放在另一个文件里。 */
const garden = (word: string, extra = ""): FixtureApp => ({
  allow,
  manifest: { channels: ["tui", "telegram"], remoteTools: ["water"] },
  source: `
    import { word } from "./word.ts";
    export const commands = { grow: (args, api) => word + "种下，任务 #" + api.submit("grow", args) };
    export const tasks = { grow: async (text) => { await globalThis.rain; return word + "长好了"; } };
    export const tools = { water: "浇水" };
    export const telegramActions = [{ id: "look", description: word + "看花园", risk: "read", run: () => word + "花园" }];
    export function start({ api, signal }) {
      api.put("opened", String(Number(api.get("opened") ?? 0) + 1));
      signal.addEventListener("abort", () => (globalThis.gardenClosed ??= []).push(word));
      ${extra}
      return {
        summary: () => word + "花园开过 " + api.get("opened") + " 次",
        prompt: () => word + "花园的说明",
        channelReady: () => { if (globalThis.badChannel) throw new Error("渠道设置不对"); },
        poll: () => void globalThis.polls?.push(word),
        web: { page: word, snapshot: () => ({}), act: () => "" },
        tools: () => [{ name: "water", label: "浇水", description: "", parameters: { type: "object", properties: {} }, execute: async () => {
          globalThis.watering = 1;
          await globalThis.rain;
          return { content: [], details: {} };
        } }],
        close: () => (globalThis.stuck ? (globalThis.stuck = false, new Promise(() => {})) : undefined),
      };
    }
    // ${word}
  `,
});
const global = globalThis as { shop?: AppInstaller; rain?: Promise<void>; gardenClosed?: string[] };

function write(word: string, extra = "") {
  const { source } = garden(word, extra);
  writeFileSync("apps/garden/index.ts", source);
  writeFileSync("apps/garden/word.ts", `export const word = ${JSON.stringify(word)};\n`);
}
const list = "apps/installed.json";
function add(word: string, extra = "") {
  installApp(".", "garden", garden(word, extra));
  // 和真的安装一样默认停用，靠本机选择启用。
  writeFileSync(list, readFileSync(list, "utf8").replace('"id":"garden","enabled":true', '"id":"garden","enabled":false'));
  write(word, extra);
}
/** 从装新应用开始的一次更换。`undo` 可以重复执行。 */
const fresh = (word: string, extra = "") => ({
  active: true,
  apply: () => add(word, extra),
  undo() {
    rmSync("apps/garden", { recursive: true, force: true });
    writeFileSync(list, JSON.stringify(JSON.parse(readFileSync(list, "utf8")).filter(({ id }: { id: string }) => id !== "garden")));
  },
});
const update = (from: string, to: string, extra = "") => ({ apply: () => write(to, extra), undo: () => write(from) });

async function start(t: TestContext) {
  delete global.gardenClosed;
  delete global.rain;
  const c = workspace(t, { AOA_TELEGRAM: "on", AOA_TELEGRAM_CHAT: "on", TELEGRAM_BOT_TOKEN: "123:stub" }, { shop });
  delete process.env.AOA_GARDEN;
  writeFileSync("context/channels.json", JSON.stringify({ telegram: { chatIds: ["7"], notify: true } }));
  const h = await c.boot();
  assert.equal(h.down(), false, c.notices.join("\n"));
  let update = 0;
  const say = async (text: string, reply: RegExp) => {
    const from = c.sent.length;
    c.telegram(++update, text);
    await c.until(() => assert.match(c.sent.slice(from).join("\n"), reply));
  };
  // Telegram 第一次收取只记位置，之后的消息才处理。
  await c.until(() => assert.ok(c.menus.length));
  const swap = async (change: Parameters<AppInstaller["replace"]>[1]) => {
    let done: unknown;
    const run = global.shop!.replace("garden", change).then((on) => (done = on), (error) => (done = error));
    await c.until(() => assert.notEqual(done, undefined));
    await run;
    return done;
  };
  return { c, h, say, swap };
}

test("运行中装上新应用，命令、工具、网页、Telegram 和菜单马上能用", async (t) => {
  const { c, h, say, swap } = await start(t);
  assert.equal(await swap(fresh("甲")), true);
  assert.match(await h.command("garden"), /甲花园开过 1 次/);
  assert.match(await h.command("help"), /garden/);
  assert.match(await h.command("garden", "grow 花"), /甲种下，任务 #\d+/);
  await c.until(() => assert.match(c.log.join("\n"), /甲长好了/));
  await say("/garden", /甲花园/);
  await c.until(() => assert.ok(c.menus.at(-1)!.includes("garden")));
  await c.until(() => assert.match(c.sent.join("\n"), /甲长好了/));
  c.replies.push("好");
  h.input("你好");
  await c.until(() => assert.equal(c.requests.length, 1));
  assert.ok(c.requests[0].tools?.some(({ function: { name } }) => name === "water"));
  assert.match(JSON.stringify(c.requests[0].messages), /甲花园的说明/);
  await h.close();
});

test("换上新版后处处都是新版，包括应用里的其他文件，数据保留", async (t) => {
  const { c, h, say, swap } = await start(t);
  await swap(fresh("甲"));
  await say("/garden", /甲花园/);
  assert.equal(await swap(update("甲", "乙")), true);
  assert.deepEqual(global.gardenClosed, ["甲"]);
  assert.match(await h.command("garden"), /乙花园开过 2 次/);
  assert.match(await h.command("garden", "grow 花"), /乙种下/);
  await say("/garden", /乙花园/);
  c.replies.push("好");
  h.input("你好");
  await c.until(() => assert.equal(c.requests.length, 1));
  assert.match(JSON.stringify(c.requests[0].messages), /乙花园的说明/);
  assert.doesNotMatch(JSON.stringify(c.requests[0].messages), /甲花园的说明/);
  assert.equal(c.requests[0].tools?.filter(({ function: { name } }) => name === "water").length, 1);
  await h.close();
});

test("卸载后命令说明没有启用，菜单和工具一并去掉，还能再装", async (t) => {
  const { c, h, swap } = await start(t);
  const change = fresh("甲");
  await swap(change);
  assert.equal(await swap({ active: false, apply: change.undo, undo: change.apply }), false);
  assert.match(await h.command("garden"), /没有启用，数据保留/);
  assert.doesNotMatch(await h.command("help"), /garden/);
  await c.until(() => assert.ok(!c.menus.at(-1)!.includes("garden")));
  assert.equal(await swap(fresh("乙")), true);
  assert.match(await h.command("garden"), /乙花园开过 2 次/);
  await h.close();
});

for (const [name, extra, reason, opened] of [
  ["语法有错", "这里 写错了", /SyntaxError|TypeScript|Expected|Unexpected/i, 1],
  ["启动时报错", 'api.put("half", "1"); throw new Error("新版起不来");', /新版起不来/, 2],
] as const)
  test(`新版${name}：退回文件，旧版照常用`, async (t) => {
    const { c, h, say, swap } = await start(t);
    await swap(fresh("甲"));
    assert.match(String(await swap(update("甲", "乙", extra))), reason);
    assert.match(readFileSync("apps/garden/word.ts", "utf8"), /甲/);
    // 加载不了的新版，旧版没停过。起不来的，旧版重新启动一次。
    assert.match(await h.command("garden"), new RegExp(`甲花园开过 ${opened} 次`));
    assert.equal(c.count("app_records WHERE app='garden' AND key='half'"), 0);
    await say("/garden", /甲花园/);
    assert.equal(await swap(update("甲", "丙")), true);
    assert.match(await h.command("garden"), /丙花园/);
    await h.close();
  });

test("新应用起不来时什么都不留下", async (t) => {
  const { h, swap } = await start(t);
  assert.match(String(await swap(fresh("甲", 'throw new Error("起不来");'))), /起不来/);
  assert.ok(!existsSync("apps/garden"));
  assert.equal(process.env.AOA_GARDEN, undefined);
  assert.doesNotMatch(await h.command("help"), /garden/);
  assert.match(await h.command("bot", "identity"), /身份/);
  await h.close();
});

test("旧版关不掉时不一直等，手机照常能用", async (t) => {
  const { h, c, say } = await start(t);
  const first = global.shop!.replace("garden", fresh("甲", "globalThis.stuck = true;"));
  await first;
  const change = global.shop!.replace("garden", { apply: () => write("乙"), undo: () => write("甲") });
  assert.equal(await change, true);
  assert.match(c.notices.join("\n"), /旧版没有按时停下/);
  await say("/garden", /乙花园/);
  await h.close();
});

test("更新后重新挂载宿主，用的仍是新版", async (t) => {
  const { c, h, swap } = await start(t);
  await swap(fresh("甲"));
  await swap(update("甲", "乙"));
  assert.ok(await swap(update("乙", "坏", 'throw new Error("起不来");')) instanceof Error);
  await h.close();
  const again = await c.boot();
  assert.match(await again.command("garden"), /乙花园/);
  await again.close();
});

test("更新后改了 app.json，重新挂载时照新的来", async (t) => {
  const { c, h, swap } = await start(t);
  await swap(fresh("甲"));
  await h.close();
  const path = "apps/garden/app.json";
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), name: "新花园" }));
  const again = await c.boot();
  assert.match(await again.command("garden"), /甲花园/);
  await again.close();
});

test("更新后处理渠道设置出错，只提示，应用照常用", async (t) => {
  const { c, h, swap, say } = await start(t);
  (globalThis as { badChannel?: boolean }).badChannel = true;
  t.after(() => delete (globalThis as { badChannel?: boolean }).badChannel);
  assert.equal(await swap(fresh("甲")), true);
  assert.match(c.notices.join("\n"), /渠道设置不对/);
  await say("/garden", /甲花园/);
  await h.close();
});

test("新旧两版都起不来时，手机上的入口也一并撤掉", async (t) => {
  const { c, h, swap } = await start(t);
  await swap(fresh("甲", "if (globalThis.gardenClosed) throw new Error('旧版也起不来');"));
  assert.match(String(await swap(update("甲", "乙", 'throw new Error("新版起不来");'))), /新版起不来[^]*换回旧版也没成功/);
  await c.until(() => assert.ok(!c.menus.at(-1)!.includes("garden")));
  assert.match(await h.command("garden"), /旧版也起不来/);
  await h.close();
});

test("启动时就失败的应用，更新又失败后退回的版本能用，就把它启动起来", async (t) => {
  const { h, c, swap } = await start(t);
  await h.close();
  delete global.shop;
  add("坏", 'throw new Error("一开始就坏");');
  process.env.AOA_GARDEN = "on";
  const again = await c.boot();
  assert.match(await again.command("garden"), /一开始就坏/);
  assert.match(String(await swap({ apply: () => write("更坏", 'throw new Error("还是坏");'), undo: () => write("甲") })), /还是坏/);
  assert.match(await again.command("garden"), /甲花园/);
  await again.close();
});

test("一直在轮询的应用也能换，换完接着轮询", async (t) => {
  const { c, h, swap } = await start(t);
  const polls = globalThis as { polls?: string[] };
  polls.polls = [];
  t.after(() => delete polls.polls);
  await swap(fresh("甲"));
  await c.until(() => assert.ok(polls.polls!.includes("甲")));
  assert.equal(await swap(update("甲", "乙")), true);
  await c.until(() => assert.equal(polls.polls!.at(-1), "乙"));
  await h.close();
});

test("等聊天里正在用的工具做完再换", async (t) => {
  const { c, h, swap } = await start(t);
  await swap(fresh("甲"));
  let stop!: () => void;
  global.rain = new Promise((done) => (stop = done));
  c.replies.push({ tool: "water", args: {} }, "浇好了");
  h.input("浇水");
  await c.until(() => assert.equal((globalThis as { watering?: number }).watering, 1));
  const change = swap(update("甲", "乙"));
  await delay(100);
  assert.match(await h.command("garden"), /甲花园/);
  stop();
  assert.equal(await change, true);
  assert.match(await h.command("garden"), /乙花园/);
  await h.close();
});

test("应用正在做任务时等它做完再换，任务不丢", async (t) => {
  const { c, h, swap } = await start(t);
  await swap(fresh("甲"));
  let stop!: () => void;
  global.rain = new Promise((done) => (stop = done));
  await h.command("garden", "grow 花");
  await c.until(() => assert.equal(c.count("inbox WHERE app='garden' AND status='running'"), 1));
  const change = swap(update("甲", "乙"));
  await h.command("garden", "grow 树");
  for (let i = 0; i < 5; i++) c.tick();
  assert.match(await h.command("garden"), /甲花园/);
  assert.equal(c.count("inbox WHERE app='garden' AND status='pending'"), 1, "等待期间不派新任务");
  stop();
  assert.equal(await change, true);
  await c.until(() => assert.equal(c.count("inbox WHERE app='garden' AND status='done'"), 2));
  assert.deepEqual(c.db.prepare("SELECT body FROM outbox WHERE app='garden' ORDER BY id").all().map(({ body }) => body), ["甲长好了", "乙长好了"]);
  await h.close();
});

test("等待时退出，不改文件，也不会卡住", async (t) => {
  const { c, h, swap } = await start(t);
  await swap(fresh("甲"));
  global.rain = new Promise((done) => setTimeout(done, 200));
  await h.command("garden", "grow 花");
  await c.until(() => assert.equal(c.count("inbox WHERE app='garden' AND status='running'"), 1));
  const change = global.shop!.replace("garden", update("甲", "乙")).catch((error) => error);
  await h.close();
  assert.ok((await change) instanceof Error);
  assert.match(readFileSync("apps/garden/word.ts", "utf8"), /甲/);
});

test("不能更换自己，也不能占用宿主命令", async (t) => {
  const { h } = await start(t);
  assert.throws(() => global.shop!.replace("shop", { apply() {}, undo() {} }), /不能更换自己/);
  const undo = () => {
    rmSync("apps/agent", { recursive: true, force: true });
    writeFileSync(list, JSON.stringify(JSON.parse(readFileSync(list, "utf8")).filter(({ id }: { id: string }) => id !== "agent")));
  };
  const agent = { active: true, apply: () => installApp(".", "agent", { allow: [], source: "export {};" }), undo };
  await assert.rejects(global.shop!.replace("agent", agent), /命令重复 \/aoa:agent/);
  assert.match(await h.command("agent"), /main/);
  await h.close();
});

test("没有获准的应用拿不到更换应用的接口", async (t) => {
  const c = workspace(t, {}, { sly: { allow: ["jobs"], source: `export function start(host) { host.apps; return {}; }` } });
  const h = await c.boot();
  assert.match(await h.command("sly"), /未获准使用 apps/);
  await h.close();
});
