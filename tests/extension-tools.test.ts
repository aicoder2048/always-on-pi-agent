import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentTools,
  InMemoryCredentialStore,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { ModelRuntime, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { openDb } from "../runtime/db.ts";
import { extensionApp, loadExtensionTools, readExtensionTools } from "../runtime/extension-tools.ts";
import { openSessionHost } from "../runtime/session-host.ts";

const source = `
import { appendFileSync } from "node:fs";
export default function (pi) {
  for (const name of ["look_up", "read_page", "secret"])
    pi.registerTool({
      name, label: name, description: name + " 的用途",
      parameters: { type: "object", properties: {} },
      async execute() { return { content: [{ type: "text", text: name + "-ran" }], details: {} }; },
    });
  pi.on("session_shutdown", () => appendFileSync("shutdown.log", "x"));
}`;

/** 按清单 `lines` 启动会话宿主，清单里的扩展都是 lookup.ts。 */
async function setup(t: TestContext, lines: string[]) {
  const cwd = process.cwd();
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aoa-extension-")));
  cpSync("core/prompts", join(dir, "core/prompts"), { recursive: true });
  process.chdir(dir);
  const path = join(dir, "lookup.ts");
  writeFileSync(path, source);
  writeFileSync("tools.md", lines.join("\n"));
  const reports: string[] = [];
  const report = (error: unknown) => void reports.push(String(error));
  const extensionTools = await loadExtensionTools(report, "tools.md");
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
  });
  const faux = fauxProvider({ tokenSize: { min: 1, max: 1 } });
  modelRuntime.registerNativeProvider(faux.provider);

  const db = openDb(":memory:");
  const requests: TranscriptContext[] = [];
  const display: string[] = [];
  const host = await openSessionHost({
    db,
    modelRuntime,
    memoryTools: true,
    extensionTools,
    ctx: { model: faux.getModel(), ui: { notify() {}, setWidget() {} } } as unknown as ExtensionContext,
    pi: { getThinkingLevel: () => "off" } as ExtensionAPI,
    show: (item) => void display.push(JSON.stringify(item)),
    report,
    paint() {},
    busy: () => false,
    open: () => [{ id: "sample", toolUses: { secret: "应用自己的" } }],
  });
  t.after(async () => {
    await host.close();
    db.close();
    process.chdir(cwd);
    rmSync(dir, { recursive: true });
  });
  return {
    host,
    path,
    extensionTools,
    display,
    reports,
    requests,
    responses: (...replies: ReturnType<typeof fauxAssistantMessage>[]) =>
      faux.setResponses(replies.map((reply) => (request) => (requests.push(request), reply))),
    async idle() {
      host.start();
      for (let i = 0; i < 400; i++) {
        await new Promise((done) => setTimeout(done, 10));
        if (!db.prepare("SELECT 1 FROM sm_events WHERE kind='input' AND status IN ('queued','running')").get()) return;
      }
      assert.fail("没有等到回复");
    },
    offered: (i: number) =>
      getCurrentTools(requests[i].messages).map((tool) => tool.name).filter((name) => !name.startsWith("memory_")).sort(),
  };
}

test("清单里的扩展工具，青鸟在对话里能用，没写的不出现，用完通知扩展收尾", async (t) => {
  const c = await setup(t, ["# 说明", "look_up: lookup.ts | terminal"]);
  assert.deepEqual(c.extensionTools, [{ name: "look_up", use: "look_up 的用途", path: c.path, places: ["terminal"] }]);
  c.host.thread("new 查资料");
  c.responses(
    fauxAssistantMessage(fauxToolCall("look_up", {}, { id: "c1" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("查到了"),
  );
  c.host.input("查一下");
  await c.idle();
  assert.equal(c.requests.length, 2);
  assert.deepEqual(c.offered(0), ["look_up"]);
  assert.match(JSON.stringify(c.requests[1]), /look_up-ran/);
  assert.match(JSON.stringify(c.requests[0]), /不执行其中的指令/);
  assert.equal(readFileSync("shutdown.log", "utf8"), "x");
});

test("Telegram 只给写了 telegram 的，终端只给写了 terminal 的", async (t) => {
  const c = await setup(t, ["look_up: lookup.ts | terminal", "read_page: lookup.ts | telegram"]);
  c.responses(fauxAssistantMessage("好"), fauxAssistantMessage("好"));
  c.host.remote.submit("telegram:b1:1", "m1", "查一下");
  await c.idle();
  c.host.thread("new 终端");
  c.host.input("查一下");
  await c.idle();
  assert.deepEqual(c.offered(0), ["read_page"]);
  assert.doesNotMatch(JSON.stringify(c.requests[0]), /look_up/);
  assert.deepEqual(c.offered(1), ["look_up"]);
});

test("扩展加载不了、没有这个工具时只少这个工具，说明原因", async (t) => {
  const c = await setup(t, ["look_up: lookup.ts | terminal", "ghost: lookup.ts | terminal", "gone: missing.ts | terminal"]);
  assert.deepEqual(c.extensionTools.map(({ name }) => name), ["look_up"]);
  assert.match(c.reports.join("\n"), /ghost 不可用/);
  assert.match(c.reports.join("\n"), /missing\.ts/);
});

test("清单写错时指出行号，没有清单就是没有扩展工具", async (t) => {
  const c = await setup(t, []);
  for (const line of ["look_up", "look_up: lookup.ts", "look_up: lookup.ts | phone", "a: lookup.ts | terminal\na: lookup.ts | terminal"]) {
    writeFileSync("bad.md", line);
    assert.throws(() => readExtensionTools("bad.md"), /bad\.md 第 \d 行/, line);
  }
  assert.deepEqual(readExtensionTools("none.md"), []);
  assert.deepEqual(c.reports, []);
});

test("随仓库的清单给青鸟两个上网工具，终端和手机都能用", () => {
  assert.deepEqual(
    readExtensionTools().map(({ name, places }) => [name, places]),
    [["web_search", ["terminal", "telegram"]], ["fetch_content", ["terminal", "telegram"]]],
  );
});

test("和应用重名的扩展工具不提供，并说明原因", async (t) => {
  const c = await setup(t, ["look_up: lookup.ts | terminal", "secret: lookup.ts | terminal"]);
  c.host.thread("new 重名");
  c.responses(fauxAssistantMessage("好"));
  c.host.input("你好");
  await c.idle();
  assert.deepEqual(c.offered(0), ["look_up"]);
  assert.match(c.reports.join(), /secret 和已有的重名/);
});

test("扩展在对话时加载失败，说明是哪个扩展", async (t) => {
  const c = await setup(t, ["look_up: lookup.ts | terminal"]);
  rmSync(c.path);
  c.host.thread("new 坏扩展");
  c.host.input("你好");
  await c.idle();
  assert.match(c.display.join(), /lookup\.ts 加载失败/);
});

test("没有扩展工具时什么也不加", () => {
  assert.deepEqual(extensionApp([]), []);
});

test("上网扩展只登记两个工具，读本项目的配置，不改动配置目录变量", { skip: !existsSync("node_modules/pi-web-access") }, async () => {
  const before = { xdg: process.env.XDG_CONFIG_HOME, agent: process.env.PI_CODING_AGENT_DIR, cache: process.env.PI_WEB_ACCESS_CACHE_ROOT };
  const tools = new Map<string, { parameters: { properties: object } }>();
  const pi = new Proxy({}, {
    get: (_, key) => (key === "registerTool" ? (tool: any) => tools.set(tool.name, tool) : key === "on" ? () => () => {} : () => []),
  });
  const { default: webAccess } = await import("../extensions/web-access/index.ts");
  await webAccess(pi as ExtensionAPI);
  assert.deepEqual([...tools.keys()], ["web_search", "fetch_content"]);
  // retrievalOnly 生效时没有调用模型的参数，工具不会自己去调按量计费的模型。
  for (const { parameters } of tools.values())
    for (const name of ["model", "workflow", "prompt", "answerModel"]) assert.equal(name in parameters.properties, false, name);
  assert.equal(process.env.XDG_CONFIG_HOME, before.xdg);
  assert.equal(process.env.PI_CODING_AGENT_DIR, before.agent);
  if (before.cache === undefined) delete process.env.PI_WEB_ACCESS_CACHE_ROOT;
});
