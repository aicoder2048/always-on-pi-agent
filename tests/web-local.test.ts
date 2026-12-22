import { runInNewContext } from "node:vm";
import { client } from "../channels/web/client.ts";
import assert from "node:assert/strict";
import { request } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { localWeb } from "../channels/web/local.ts";
import { openDb } from "../runtime/db.ts";
import { webActions } from "../runtime/web-actions.ts";

test("本机网页仅接受 TUI 的一次性入口和同源同应用的操作，停用与退出使旧网页失效", async (t) => {
  const db = openDb(":memory:");
  const active = new Set(["words", "news"]);
  const web = localWeb(
    (app) =>
      active.has(app)
        ? {
            page: "<head></head><body>page</body>",
            snapshot: () => db.prepare("SELECT value FROM app_records WHERE app=?").all(app),
            read: (kind, id) => (kind === "research" ? { app, id } : undefined),
            act({ objectId, args }) {
              db.prepare("INSERT INTO app_records VALUES(?,?,?)").run(app, objectId, String(args.value));
              if (args.fail) throw new Error("失败");
              return "已记录";
            },
          }
        : undefined,
    webActions(db),
  );
  t.after(async () => {
    await web.close();
    db.close();
  });
  const url = new URL(await web.open("words"));
  assert.equal(url.hostname, "127.0.0.1");
  const ticket = { ticket: url.hash.slice(1) };
  const post = (path: string, data: unknown, cookie = "", origin = url.origin) =>
    fetch(new URL(path, url), {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie, origin },
      body: JSON.stringify(data),
    });
  const input = { app: "words", objectId: "book", requestId: "r1", action: "add", args: { value: 1 } };
  assert.equal((await fetch(new URL("state", url))).status, 403);
  assert.equal((await post("action", input)).status, 403);
  assert.equal((await post("session", ticket, "", "null")).status, 403);
  const login = await post("session", ticket);
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie")!.split(";")[0];
  assert.equal((await post("session", ticket)).status, 403);
  const read = new URL("read/research/1", url);
  assert.equal((await fetch(read)).status, 403);
  assert.deepEqual(await (await fetch(read, { headers: { cookie } })).json(), { app: "words", id: "1" });
  assert.equal((await fetch(new URL("read/missing/1", url), { headers: { cookie } })).status, 404);
  const state = () => fetch(new URL("state?request=r1", url), { headers: { cookie } });
  const forged = request(new URL("state", url), { headers: { cookie, host: "example.org" } });
  forged.end();
  const [response] = await once(forged, "response");
  assert.equal(response.statusCode, 403);
  response.resume();
  const news = new URL(await web.open("news"));
  assert.equal((await fetch(new URL("state", news), { headers: { cookie } })).status, 403);
  assert.equal((await post("action", { ...input, app: "news" }, cookie)).status, 403);
  assert.equal((await post("action", input, cookie, "https://example.org")).status, 403);
  assert.equal((await post("action", { ...input, objectId: "" }, cookie)).status, 403);
  assert.deepEqual(await (await state()).json(), { state: [] });
  const responses = await Promise.all([post("action", input, cookie), post("action", input, cookie)]);
  for (const r of responses) assert.deepEqual(await r.json(), { ok: true, message: "已记录" });
  assert.equal((await post("action", { ...input, args: { value: 2 } }, cookie)).status, 409);
  assert.equal(
    (await post("action", { ...input, objectId: "other", requestId: "r2", args: { fail: true } }, cookie))
      .status,
    409,
  );
  assert.deepEqual(await (await state()).json(), { state: [{ value: "1" }], message: "已记录" });
  active.delete("words");
  assert.equal((await fetch(read, { headers: { cookie } })).status, 403);
  assert.equal((await post("action", input, cookie)).status, 403);
  assert.equal((await state()).status, 403);
  await web.close();
  await assert.rejects(state);
});

test("首次连接与提交后刷新分别断线，恢复时仅查询原回执，不重发调研", async () => {
  let online = false,
    sent = 0,
    reports = 0;
  let poll: (() => Promise<void>) | undefined;
  const data = new Map();
  const banner = { textContent: "", toggleAttribute() {} };
  const browser = runInNewContext(client.slice("<script>".length, -"</script>".length) + "\naoa", {
    location: { pathname: "/news/test/", hash: "#ticket" },
    history: { replaceState() {} },
    document: { getElementById: () => banner },
    sessionStorage: {
      getItem: data.get.bind(data),
      setItem: data.set.bind(data),
      removeItem: data.delete.bind(data),
    },
    setInterval(callback: typeof poll) {
      poll = callback;
    },
    crypto: { randomUUID: () => "job1" },
    AbortSignal,
    async fetch(path: string) {
      if (!online) throw new TypeError("offline");
      if (path === "action") {
        sent++;
        online = false;
        return Response.json({ ok: true, message: "任务 #6" });
      }
      return Response.json({
        state: { reports },
        message: path === "state?request=job1" ? "任务 #6" : undefined,
      });
    },
  });
  await browser.watch(() => {});
  assert.match(banner.textContent, /断开/);
  online = true;
  assert.ok(poll);
  await poll();
  assert.match(banner.textContent, /已连接/);
  await browser.act("research-topic", "new", { topic: "机器人" });
  assert.match(banner.textContent, /断开/);
  online = true;
  await poll();
  assert.equal(banner.textContent, "任务 #6");
  reports++;
  await poll();
  assert.equal(banner.textContent, "已连接青鸟");
  assert.equal(sent, 1);
});
