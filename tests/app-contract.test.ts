import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { nextMail, workspace } from "./host-fixture.ts";

// 一个测试用应用用到契约里的每个接口，宿主代码零改动。
const garden = {
  allow: ["database", "jobs", "mail", "storage", "web", "telegram", "goals"],
  manifest: { channels: ["tui", "web", "telegram"] },
  source: `
    import type { AppHost, AppRuntime } from "../../runtime/app-api.ts";
    const id = "garden";
    export const commands = { water: { description: "浇水" } };
    export const tasks = { water: (text: string) => "浇了 " + text };
    export function start(host: AppHost): AppRuntime {
      const { api, notify, channelStatus, hasWeb } = host;
      const seen = (key: string, value: string) => api.put(key, value);
      seen("app", host.db.app);
      seen("identity", host.identityVersion);
      return {
        summary: () => "三盆花",
        stats: () => ({ title: "花园统计", rows: [{ text: "三盆花 · " + channelStatus() }] }),
        run: (_, args) => "任务 #" + api.submit("water", args),
        web: { page: "<h1>花园</h1>", snapshot: () => ({ plants: 3 }), act: ({ action }) => "做了 " + action },
        mail: {
          describe: ({ body }) => ({ text: "花园日志", detail: body }),
          card: ({ id, body }) => ({ title: "花园 #" + id, rows: [{ text: body }], hint: String(hasWeb()) }),
        },
        goals: {
          change: (goal, action) => seen("goal", goal + action),
          details: () => "花园随时可以帮忙",
        },
        goalsChanged: () => notify("目标变了", "info"),
        telegram: {
          app: id,
          help: "/bloom",
          actions: [{ id: "garden.bloom", app: id, slash: "/bloom", scope: "manager", risk: "read", progress: true, description: "花期" }],
          accept: ({ text }) => text === "/bloom" ? { managed: true, kind: "reply", job: null, body: "开花了" } : undefined,
          finished: () => false,
          scheduled: () => [],
          message: ({ body }) => ({ text: body }),
        },
        channelReady: ({ tailscaleReports }) => notify("站点 " + tailscaleReports, "info"),
      };
    }
  `,
};

test("第三方应用提供统计、网页、未读卡片、目标和 Telegram，与内置应用走同一条路", async (t) => {
  const c = workspace(
    t,
    { AOA_WORDS: "off", AOA_TELEGRAM: "on", AOA_TELEGRAM_CHAT: "off", TELEGRAM_BOT_TOKEN: "123:stub" },
    { garden },
  );
  writeFileSync(
    "context/channels.json",
    JSON.stringify({ telegram: { chatIds: ["7"], notify: true, tailscaleReports: "mac.example.ts.net" } }),
  );
  const h = await c.boot();
  assert.match(c.notices.join("\n"), /站点 mac\.example\.ts\.net/);
  assert.match(await h.command("garden"), /花园统计.*三盆花 · Telegram/);
  assert.match(await h.command("help"), /\/aoa:garden.*open · water/);
  const page = await h.browser("garden");
  assert.deepEqual(await page.state(), { plants: 3 });
  assert.equal(await page.act("prune", "rose", {}, "1"), "做了 prune");

  assert.match(await h.command("garden", "water 月季"), /任务 #1/);
  await c.until(() => assert.equal(c.count("outbox WHERE status='unread'"), 1));
  for (let i = 0; i < 3; i++) await c.until(() => {});
  assert.equal(c.count("outbox WHERE status='unread'"), 1);
  assert.deepEqual(c.sent, []);
  assert.match(await h.command("alwayson", "outbox"), /花园日志.*浇了 月季/);
  assert.match(await h.command("alwayson", nextMail(c.db)), /花园 #1.*浇了 月季.*true/);
  assert.equal(c.count("outbox WHERE status='unread'"), 0);

  await h.command("bot", "goal new 种花");
  assert.match(c.notices.at(-1)!, /目标变了/);
  assert.match(await h.command("bot", "goal G1"), /花园随时可以帮忙/);
  await h.command("bot", "goal pause G1");
  const stored = (key: string) =>
    c.db.prepare("SELECT value FROM app_records WHERE app='garden' AND key=?").get(key)?.value;
  assert.equal(stored("goal"), "1pause");
  assert.equal(stored("app"), "garden");
  assert.match(String(stored("identity")), /\S{8}/);

  await c.until(() => assert.equal(c.count("telegram_offsets"), 1));
  c.telegram(5, "/bloom");
  await c.until(() => assert.deepEqual(c.sent, ["开花了"]));
  c.telegram(6, "看看进度");
  await c.until(() => assert.match(c.sent[1] ?? "", /1\. 花期（\/bloom）\n2\. .*（\/alwayson inbox）/));
  c.telegram(7, "取消");
  c.telegram(8, "帮我撤回 garden");
  await c.until(() => assert.match(c.sent[3] ?? "", /仅限本机终端执行/));
});

test("第三方应用的任务中断后结果未知，可由人核对结束", async (t) => {
  const c = workspace(t, { AOA_WORDS: "off" }, { garden });
  const first = await c.boot();
  await first.command("garden", "water 月季");
  await first.close();
  c.db.exec("UPDATE inbox SET status='running'");
  const h = await c.boot();
  assert.equal(c.db.prepare("SELECT status FROM inbox").get()?.status, "unknown");
  assert.match(await h.command("alwayson", "inbox resolve 1 confirm"), /已核对，不再重试/);
  assert.match(await h.command("alwayson", "inbox resolve 1 confirm"), /没有这项待核对的操作/);
  assert.match(await h.command("alwayson", "inbox resolve 9 confirm"), /没有这项待核对的操作/);
  assert.equal(c.db.prepare("SELECT status FROM inbox").get()?.status, "failed");
});

test("身份打不开时说明原因并退出，不被收尾时的错误盖住", async (t) => {
  const c = workspace(t, { AOA_WORDS: "off", AOA_IDENTITY: "adopt" });
  const h = await c.boot().catch(() => undefined);
  assert.equal(h?.down(), true);
  assert.match(c.notices.at(-1)!, /身份|登记|首次使用/);
});

const diary = {
  allow: ["database", "jobs", "mail", "sessions", "storage", "tools"],
  source: `
    import { defineTool } from "@earendil-works/pi-coding-agent";
    import { Type } from "typebox";
    import type { AppHost, AppRuntime } from "../../runtime/app-api.ts";
    const id = "diary";
    export const tools = { write_diary: "记一篇日记" };
    export const tasks = { page: (text: string) => "写好了 " + text };
    export const render = (view: { pages: number }, _theme: unknown, width: number) => ["共 " + view.pages + " 篇 · 宽 " + width];
    export function start({ api, sessions, show, unit, tui }: AppHost): AppRuntime {
      const jobs = () => JSON.parse(api.get("jobs") ?? "{}");
      return {
        summary: () => unit + (tui ? " 终端" : ""),
        stats: () => ({ app: id, view: { pages: Object.keys(jobs()).length } }),
        prompt() {
          if (api.get("mute")) throw new Error("提示词读不出");
          return "你会写日记。";
        },
        tools: (attempt) => [defineTool({
          name: api.get("rename") ?? "write_diary", label: "日记", description: "写日记",
          parameters: Type.Object({ text: Type.String() }),
          async execute(_, { text }) {
            const job = api.submit("page", text);
            sessions.sm.bind("job:" + job, attempt.sessionId);
            sessions.inputOwner(attempt.sessionId);
            api.put("jobs", JSON.stringify({ ...jobs(), [job]: attempt.eventId }));
            return { content: [{ type: "text", text: "任务 #" + job }], details: {} };
          },
        })],
        created: (event) => Object.keys(jobs()).filter((job) => jobs()[job] === event).map(Number),
        status() {
          const [job] = Object.keys(jobs());
          return job ? { text: "写日记中", session: sessions.sm.lookup("job:" + job), detail: "第 1 页" } : undefined;
        },
        mail: {
          describe: ({ body }) => ({ text: "日记", detail: body }),
          session: ({ job_id }) => sessions.sm.lookup("job:" + job_id),
          open(mail) {
            sessions.sm.accept({ id: sessions.sm.lookup("job:" + mail.job_id)!, key: "diary:" + mail.id, kind: "context", text: mail.body });
            sessions.consume(mail.id);
            show("日记本 · " + mail.body);
          },
          deliver() {
            if (sessions.activity().busy) return;
            for (const mail of sessions.unread()) if (mail.body.includes("急")) this.open!(mail);
          },
        },
        decided: (job, approve) => "日记 #" + job + (approve ? " 准了" : " 不写了"),
      };
    }
  `,
};

test("第三方应用给主智能体工具、把任务归到会话、接管未读和审批回执，自带统计画面", async (t) => {
  const c = workspace(t, { AOA_WORDS: "off" }, { diary });
  const h = await c.boot();
  await h.command("bot", "thread new 日常");
  c.replies.push({ tool: "write_diary", args: { text: "草稿" } }, { tool: "write_diary", args: { text: "急事" } }, "记下了");
  h.input("写日记");
  await c.until(() => assert.match(c.log.join("\n"), /日记本 · 写好了 急事/));
  assert.deepEqual(
    c.requests[0].tools?.map((tool) => tool.function.name),
    ["write_diary", "memory_list", "memory_read", "memory_write", "task_result"],
  );
  assert.match(JSON.stringify(c.requests[0]), /你会写日记/);
  assert.match(await h.command("agent", "main tools"), /write_diary.*记一篇日记/);
  const threads = await h.command("bot", "thread");
  assert.match(threads, /日常.*1 项未读 · 第 1 页/);
  const stats = JSON.parse(await h.command("diary"));
  assert.deepEqual(c.render(stats, 60), ["共 2 篇 · 宽 60"]);
  assert.match(c.render({ app: "gone", view: {} }, 60).join(""), /应用未启用/);
  assert.match(c.render({ book: {}, title: "学习概览" }, 60).join(""), /旧版/);

  const late = c.db.prepare("SELECT id FROM outbox WHERE status='unread'").get()!.id;
  c.db.exec(`INSERT INTO inbox(app,kind,payload,status,created,updated) VALUES('diary','page','{}','done',1,1)`);
  c.db.exec(`INSERT INTO outbox(app,job_id,kind,body,status,created) VALUES('diary',3,'page','后来的','unread',1)`);
  c.db.exec("INSERT INTO sm_refs VALUES('job:3',(SELECT session_id FROM sm_refs WHERE ref='job:1'))");
  await h.command("alwayson", "outbox 3");
  assert.match(c.log.at(-1)!, /后来的/);
  assert.equal(c.db.prepare("SELECT status FROM outbox WHERE id=?").get(late)?.status, "unread");

  c.db.exec(`UPDATE inbox SET status='waiting',pending_action='{"tool":"burn","input":{}}' WHERE id IN (1,2)`);
  assert.match(await h.command("alwayson", "inbox approve 1"), /日记 #1 准了/);
  assert.match(await h.command("alwayson", "inbox deny 2"), /日记 #2 不写了/);
  assert.equal(c.db.prepare("SELECT status FROM inbox WHERE id=2").get()?.status, "denied");
});

test("应用停用后，它接手过的会话标为只读，中断的运行说明已建任务", async (t) => {
  const c = workspace(t, { AOA_WORDS: "off" }, { diary });
  let h = await c.boot();
  await h.command("bot", "thread new 日常");
  c.replies.push({ tool: "write_diary", args: { text: "一" } }, { hang: true });
  h.input("写日记");
  await c.until(() => assert.equal(c.requests.length, 2));
  await h.close();
  h = await c.boot();
  assert.match(c.log.at(-1)!, /运行中断。已创建任务 #1。/);
  await h.close();
  process.env.AOA_DIARY = "off";
  h = await c.boot();
  assert.match(c.log.join("\n"), /Diary 已停用/);
  assert.match(await h.command("bot", "thread"), /Diary 已停用 · 只读/);
});

test("实际工具与登记不一致，或提示词读不出，只让这个应用本次缺席，聊天照常", async (t) => {
  const c = workspace(t, { AOA_WORDS: "off" }, { diary });
  const h = await c.boot();
  c.db.exec("INSERT INTO app_records VALUES('diary','rename','burn_diary')");
  c.replies.push("你好呀");
  h.input("你好");
  await c.until(() => assert.match(c.log.at(-1)!, /你好呀/));
  assert.deepEqual(
    c.requests[0].tools?.map((tool) => tool.function.name).sort(),
    ["memory_list", "memory_read", "memory_write", "task_result"],
  );
  assert.doesNotMatch(JSON.stringify(c.requests[0]), /没有可调用的工具/);
  assert.match(c.notices.join("\n"), /diary.*工具与登记不一致/);
  c.db.exec("DELETE FROM app_records WHERE key='rename'; INSERT INTO app_records VALUES('diary','mute','1')");
  c.replies.push("还在");
  h.input("在吗");
  await c.until(() => assert.match(c.log.at(-1)!, /还在/));
  assert.deepEqual(
    c.requests[1].tools?.map((tool) => tool.function.name).sort(),
    ["memory_list", "memory_read", "memory_write", "task_result"],
  );
  assert.match(c.notices.join("\n"), /提示词读不出/);
});

test("Telegram 聊天只给应用明确开放的工具，本机聊天不受影响", async (t) => {
  const source = `
    import { defineTool } from "@earendil-works/pi-coding-agent";
    export const tools = { look: "看", burn: "烧" };
    const make = (name) => defineTool({ name, label: name, description: name, parameters: { type: "object", properties: {} },
      async execute() { return { content: [{ type: "text", text: name + " 好了" }], details: {} }; } });
    export const start = () => ({ tools: () => [make("look"), make("burn")] });`;
  const c = workspace(
    t,
    { AOA_WORDS: "off", AOA_TELEGRAM: "on", AOA_TELEGRAM_CHAT: "on", TELEGRAM_BOT_TOKEN: "123:stub" },
    { kiln: { allow: ["tools"], manifest: { remoteTools: ["look"] }, source } },
  );
  writeFileSync("context/channels.json", JSON.stringify({ telegram: { chatIds: ["7"], notify: true } }));
  const h = await c.boot();
  const names = (i: number) => c.requests[i].tools?.map((tool) => tool.function.name).sort() ?? [];
  c.replies.push({ tool: "look", args: {} }, "看过了");
  c.telegram(1, "窑里今天怎么样呀");
  await c.until(() => assert.ok(c.sent.includes("看过了"), c.sent.join("\n")));
  assert.deepEqual(names(0), ["look", "memory_list", "memory_read", "task_result"]);
  assert.match(JSON.stringify(c.requests[1].messages.at(-1)), /look 好了/);
  c.replies.push("在");
  h.input("你好");
  await c.until(() => assert.equal(c.requests.length, 3));
  assert.deepEqual(names(2), ["burn", "look", "memory_list", "memory_read", "memory_write", "task_result"]);
  assert.match(await h.command("alwayson", "permission"), /Telegram 聊天可用　look/);
  await h.close();
});

test("remoteTools 里写了没登记的工具，不启动这个应用", async (t) => {
  const c = workspace(t, { AOA_WORDS: "off" }, { kiln: { allow: [], manifest: { remoteTools: ["ghost"] }, source: "export const start = () => ({});" } });
  const h = await c.boot();
  assert.match(await h.command("help"), /Kiln[^}]*启动失败.*ghost/);
});

// 任务内容是「队:名字」，没有队的写「名字」。放行文件出现才做完。
const kiln = {
  allow: ["jobs"],
  source: `
    import { existsSync } from "node:fs";
    export const commands = { fire: { description: "烧" } };
    export const tasks = { async fire(text, signal) {
      while (!existsSync("context/done-" + text.replace(":", "-"))) {
        if (signal.aborted) throw new Error("停了");
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return "好了";
    } };
    export const queue = { resume: ["fire"], limit: 2, lane: (_, text) => { if (text === "坏的") throw new Error("看不懂"); return text.includes(":") ? text.split(":")[0] : undefined; } };
    export const start = ({ api }) => ({ run: (_, args) => "任务 #" + api.submit("fire", args) });`,
};

test("声明了 queue 的应用，同队按先后做，不同队同时做，不超过上限", async (t) => {
  const c = workspace(t, { AOA_WORDS: "off" }, { kiln });
  const h = await c.boot();
  const states = () => c.db.prepare("SELECT status FROM inbox ORDER BY id").all().map(({ status }) => status).join(" ");
  for (const text of ["a:1", "a:2", "b:1", "c:1", "零活"]) await h.command("kiln", "fire " + text);
  await c.until(() => assert.equal(states(), "running pending running pending running"));
  writeFileSync("context/done-b-1", "");
  // b 做完空出一个名额。a 的第二项要等第一项，所以轮到 c。
  await c.until(() => assert.equal(states(), "running pending done running running"));
  writeFileSync("context/done-a-1", "");
  await c.until(() => assert.equal(states(), "done running done running running"));
  await h.close();
});

test("分不清排哪队的任务只作废它自己，后面的照常做", async (t) => {
  const c = workspace(t, { AOA_WORDS: "off" }, { kiln });
  const h = await c.boot();
  await h.command("kiln", "fire 坏的");
  await h.command("kiln", "fire a:1");
  await c.until(() =>
    assert.deepEqual(c.db.prepare("SELECT status FROM inbox ORDER BY id").all().map(({ status }) => status), ["failed", "running"]),
  );
  await h.close();
});

test("声明了 resume 的任务，重启后重做，做过三次就交给人核对", async (t) => {
  const c = workspace(t, { AOA_WORDS: "off" }, { kiln });
  const job = () => c.db.prepare("SELECT status, attempts FROM inbox").get()!;
  let h = await c.boot();
  await h.command("kiln", "fire a:1");
  for (const attempts of [1, 2, 3]) {
    await c.until(() => assert.deepEqual({ ...job() }, { status: "running", attempts }));
    await h.close();
    h = await c.boot();
  }
  assert.deepEqual({ ...job() }, { status: "unknown", attempts: 3 });
  await h.close();
});

test("应用在 Telegram 菜单里只有一个入口，多登记的不进菜单并提示，命令照样能用", async (t) => {
  const source = `
    const action = (name, menu) => ({ id: "kiln." + name, app: "kiln", slash: "/kiln" + (name === "look" ? "" : " " + name),
      scope: "manager", risk: "read", description: name, menuCommand: { command: menu, description: name } });
    export const start = () => ({ telegram: { app: "kiln", actions: [action("look", "kiln"), action("heat", "kiln_heat")],
      accept: ({ text }) => ({ managed: true, kind: "reply", job: null, body: "收到 " + text }),
      finished: () => false, scheduled: () => [], message: ({ body }) => ({ text: body }) } });`;
  const c = workspace(
    t,
    { AOA_WORDS: "off", AOA_TELEGRAM: "on", AOA_TELEGRAM_CHAT: "off", TELEGRAM_BOT_TOKEN: "123:stub" },
    { kiln: { allow: ["telegram"], manifest: { channels: ["telegram"] }, source } },
  );
  writeFileSync("context/channels.json", JSON.stringify({ telegram: { chatIds: ["7"], notify: true } }));
  const h = await c.boot();
  c.telegram(1, "/kiln heat");
  await c.until(() => assert.deepEqual(c.sent, ["收到 /kiln heat"]));
  const apps = c.menus.at(-1)!.filter((command) => command.startsWith("kiln"));
  assert.deepEqual(apps, ["kiln"]);
  assert.match(c.notices.join("\n"), /\/kiln_heat 没有放进 Telegram 菜单/);
  assert.doesNotMatch(c.notices.join("\n"), /\/kiln 没有放进/);
  await h.close();
});

test("宿主启动时读 core/tools/main-agent.md，扩展工具和应用工具一起给主智能体，坏的一行只提示", async (t) => {
  const c = workspace(t, { AOA_WORDS: "off" }, { diary });
  mkdirSync("core/tools");
  writeFileSync("lookup.ts", `export default (pi) => pi.registerTool({
    name: "look_up", label: "查", description: "查资料", parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: "查到了" }], details: {} }),
  });`);
  writeFileSync("core/tools/main-agent.md", "look_up: lookup.ts | terminal\nghost: lookup.ts | terminal");
  const h = await c.boot();
  assert.match(c.notices.join("\n"), /ghost 不可用/);
  assert.match(await h.command("agent", "main tools"), /write_diary[^]*look_up[^]*查资料/);
  c.replies.push({ tool: "look_up", args: {} }, "你好呀");
  h.input("你好");
  await c.until(() => assert.match(c.log.at(-1)!, /你好呀/));
  assert.deepEqual(
    c.requests[0].tools?.map((tool) => tool.function.name).sort(),
    ["look_up", "memory_list", "memory_read", "memory_write", "task_result", "write_diary"],
  );
  assert.match(JSON.stringify(c.requests[1]), /查到了/);
});
