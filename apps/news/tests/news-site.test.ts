import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { privateServer } from "../../../channels/web/index.ts";
import { reportSite } from "../report-site.ts";

test("私有网页只允许本人访问首页、已发布页面和对应音频，支持手机拖动进度", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "report-site-"));
  const store = { db: new DatabaseSync(":memory:"), reportsDir: dir };
  const root = store.reportsDir;
  mkdirSync(join(root, "audio"), { recursive: true });
  for (const file of ["index.html", "1.html", "1.md", "2.html", "audio/1.srt", "audio/1.mp3"])
    writeFileSync(join(root, file), "0123456789");
  symlinkSync(join(root, "1.md"), join(root, "3.html"));
  store.db.exec("CREATE TABLE news_reports(id INTEGER PRIMARY KEY); INSERT INTO news_reports VALUES(1),(3)");
  const host = "mac.tail.ts.net";
  const login = "reader@example.org";
  const server = privateServer(reportSite(store.db, root), host, login);
  t.after(() => {
    server.close();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const port = addr.port;
  async function get(path: string, more = {}, method = "GET") {
    const headers = { host, "tailscale-user-login": login, ...more };
    const req = request({ hostname: "127.0.0.1", port, path, method, headers });
    req.end();
    const [res] = await once(req, "response");
    let body = "";
    for await (const chunk of res) body += chunk;
    return { status: res.statusCode, headers: res.headers, body };
  }
  assert.equal((await get("/", { host: "example.org" })).status, 403);
  assert.equal((await get("/", { "tailscale-user-login": "other@example.org" })).status, 403);
  assert.equal((await get("/", { "tailscale-user-login": "" })).status, 403);
  assert.equal((await get("/", {}, "POST")).status, 405);
  assert.equal((await get("/healthz", {}, "HEAD")).status, 204);
  for (const path of ["/", "/index.html", "/1.html?theme=light"]) {
    const res = await get(path);
    assert.equal(res.status, 200);
    assert.match(res.headers["content-type"], /^text\/html/);
    assert.equal(res.headers["cache-control"], "private, no-store");
  }
  for (const path of ["/2.html", "/3.html", "/1.md", "/audio/1.srt", "/../state.sqlite", "/%2e%2e/1.html"])
    assert.equal((await get(path)).status, 404);
  const path = "/audio/1.mp3";
  const head = await get(path, {}, "HEAD");
  assert.equal(head.body, "");
  assert.equal(head.headers["content-type"], "audio/mpeg");
  assert.equal(head.headers["accept-ranges"], "bytes");
  const res = await get(path, { range: "bytes=1-4" });
  assert.equal(res.status, 206);
  assert.equal(res.headers["content-range"], "bytes 1-4/10");
  assert.equal(res.body, "1234");
  assert.equal((await get(path, { range: "bytes=-3" })).body, "789");
  assert.equal((await get(path, { range: "bytes=5-" })).body, "56789");
  assert.equal((await get(path, { range: "bytes=20-30" })).status, 416);
});
