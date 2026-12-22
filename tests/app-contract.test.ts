import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import { workspace } from "./host-fixture.ts";

// 一个测试用应用用到契约里的每个接口，宿主代码零改动。
const garden = {
  allow: ["database", "jobs", "mail", "storage", "web", "telegram", "goals"],
  source: `
    import type { AppHost, AppRuntime } from "../../runtime/app-api.ts";
    export const id = "garden", version = 1, channels = ["tui", "web", "telegram"];
    export const capabilities = ["database", "jobs", "mail", "storage", "web", "telegram", "goals"];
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
          actions: [{ id: "garden.bloom", app: id, slash: "/bloom", scope: "manager", risk: "read", description: "花期" }],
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
  assert.match(await h.command("app"), /三盆花.*\/aoa:garden open/s);
  const page = await h.browser("garden");
  assert.deepEqual(await page.state(), { plants: 3 });
  assert.equal(await page.act("prune", "rose", {}, "1"), "做了 prune");

  assert.match(await h.command("water", "月季"), /任务 #1/);
  await c.until(() => assert.equal(c.count("outbox WHERE status='unread'"), 1));
  for (let i = 0; i < 3; i++) await c.until(() => {});
  assert.equal(c.count("outbox WHERE status='unread'"), 1);
  assert.deepEqual(c.sent, []);
  assert.match(await h.command("outbox", "list"), /花园日志.*浇了 月季/);
  assert.match(await h.command("outbox"), /花园 #1.*浇了 月季.*true/);
  assert.equal(c.count("outbox WHERE status='unread'"), 0);

  await h.command("goals", "new 种花");
  assert.match(c.notices.at(-1)!, /目标变了/);
  assert.match(await h.command("goals", "G1"), /花园随时可以帮忙/);
  await h.command("goals", "pause G1");
  const stored = (key: string) =>
    c.db.prepare("SELECT value FROM app_records WHERE app='garden' AND key=?").get(key)?.value;
  assert.equal(stored("goal"), "1pause");
  assert.equal(stored("app"), "garden");
  assert.match(String(stored("identity")), /\S{8}/);

  await c.until(() => assert.equal(c.count("telegram_offsets"), 1));
  c.telegram(5, "/bloom");
  await c.until(() => assert.deepEqual(c.sent, ["开花了"]));
});

test("第三方应用的任务中断后结果未知，可由人核对结束", async (t) => {
  const c = workspace(t, { AOA_WORDS: "off" }, { garden });
  const first = await c.boot();
  await first.command("water", "月季");
  await first.close();
  c.db.exec("UPDATE inbox SET status='running'");
  const h = await c.boot();
  assert.equal(c.db.prepare("SELECT status FROM inbox").get()?.status, "unknown");
  assert.match(await h.command("inbox", "resolve 1 confirm"), /已核对，不再重试/);
  assert.match(await h.command("inbox", "resolve 1 confirm"), /没有这项待核对的操作/);
  assert.match(await h.command("inbox", "resolve 9 confirm"), /没有这项待核对的操作/);
  assert.equal(c.db.prepare("SELECT status FROM inbox").get()?.status, "failed");
});

test("身份打不开时说明原因并退出，不被收尾时的错误盖住", async (t) => {
  const c = workspace(t, { AOA_WORDS: "off", AOA_IDENTITY: "adopt" });
  const h = await c.boot().catch(() => undefined);
  assert.equal(h?.down(), true);
  assert.match(c.notices.at(-1)!, /身份|登记|首次使用/);
});
