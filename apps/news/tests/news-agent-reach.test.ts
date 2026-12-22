import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { agentReach } from "../skills/agent-reach/index.ts";

const end = Date.parse("2026-02-12T09:00:00Z") / 1000;
const hit = {
  title: "Robot arm",
  url: "https://news.example.com/arm#ref",
  text: "New test",
  published_at: "2026-02-11",
};

async function stub(t: TestContext) {
  const bin = await mkdtemp(join(tmpdir(), "news-agent-reach-test-"));
  const executable = join(bin, "agent-reach");
  const log = join(bin, "audit.json");
  const env = {
    PATH: process.env.PATH,
    FIRECRAWL_API_KEY: process.env.FIRECRAWL_API_KEY,
    HTTPS_PROXY: process.env.HTTPS_PROXY,
  };
  process.env.PATH = bin;
  process.env.FIRECRAWL_API_KEY = "test-key";
  process.env.HTTPS_PROXY = "test-proxy";
  t.after(async () => {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(bin, { recursive: true, force: true });
  });
  return {
    async script(body: string) {
      await rm(log, { force: true });
      await writeFile(
        executable,
        `#!${process.execPath}\nconst fs = require('node:fs');\nfs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), env: process.env, pid: process.pid }) + '\\n');\n${body}\n`,
        { mode: 0o700 },
      );
    },
    async audit() {
      const lines = (await readFile(log, "utf8")).trim().split("\n");
      assert.equal(lines.length, 1);
      return JSON.parse(lines[0]);
    },
    async reply(body: unknown) {
      await this.script(`console.log(${JSON.stringify(JSON.stringify(body))});`);
    },
    log,
  };
}

test("Agent Reach 仅用一次隔离的公开搜索，查询保持一个参数，不继承密钥或代理", async (t) => {
  const cli = await stub(t);
  await cli.reply({ ok: true, items: [hit, { ...hit, published_at: null }] });
  const term = "--backend jina; $(ignored)";
  assert.deepEqual(await agentReach(term, end, t.signal), [
    {
      title: hit.title,
      url: "https://news.example.com/arm",
      text: hit.text,
      at: Date.parse("2026-02-11") / 1000,
    },
    { title: hit.title, url: "https://news.example.com/arm", text: hit.text, at: null },
  ]);
  const audit = await cli.audit();
  assert.deepEqual(audit.args, [
    "web",
    "search",
    "--backend",
    "exa",
    "--limit",
    "8",
    "--timeout",
    "12",
    "--",
    term,
  ]);
  assert.equal(audit.cwd, audit.env.HOME);
  assert.equal(audit.cwd, audit.env.TMPDIR);
  assert.notEqual(audit.env.HOME, process.env.HOME);
  assert.equal(audit.env.FIRECRAWL_API_KEY, undefined);
  assert.equal(audit.env.HTTPS_PROXY, undefined);
  await assert.rejects(stat(audit.cwd), { code: "ENOENT" });
});

test("Agent Reach 过滤本地及私有链接和过期、未来日期，最多返回八条", async (t) => {
  const cli = await stub(t);
  const urls = [
    "file:///tmp/x",
    "http://localhost/",
    "http://127.0.0.1/",
    "http://[::1]/",
    "http://10.0.0.1/",
    "https://host.internal/",
    "https://x.local./",
    "https://foo.home.arpa/",
  ];
  await cli.reply({ ok: true, items: urls.map((url) => ({ ...hit, url })) });
  assert.deepEqual(await agentReach("robot", end, t.signal), []);
  await cli.reply({
    ok: true,
    items: [
      { ...hit, url: "https://user:pass@news.example.com" },
      { ...hit, url: "https://news.example.com:8080" },
      { ...hit, published_at: "2025-01-01" },
      { ...hit, published_at: "2026-02-18" },
      { ...hit, published_at: undefined },
      hit,
    ],
  });
  assert.deepEqual(
    (await agentReach("robot", end, t.signal)).map((item) => item.at),
    [null, Date.parse("2026-02-11") / 1000],
  );
  await cli.reply({
    ok: true,
    items: Array.from({ length: 12 }, (_, i) => ({ ...hit, url: `https://news.example.com/${i}` })),
  });
  assert.equal((await agentReach("robot", end, t.signal)).length, 8);
});

test("Agent Reach 拒绝错误输出、超限和不合法查询，不泄漏原始错误内容", async (t) => {
  const cli = await stub(t);
  for (const body of [
    { ok: false, items: [] },
    { ok: true, items: {} },
    { ok: true, items: [{ ...hit, title: 123 }] },
    { ok: true, items: [{ ...hit, published_at: "bad" }] },
  ]) {
    await cli.reply(body);
    await assert.rejects(agentReach("robot", end, t.signal), /返回格式错误/);
  }
  await cli.script(
    'console.log(JSON.stringify({ok:false,error:{code:"RATE_LIMITED",message:"private"}})); process.exit(1);',
  );
  await assert.rejects(agentReach("robot", end, t.signal), { message: "Exa 暂时限流，请稍后再试。" });
  await cli.script('console.log("not JSON");');
  await assert.rejects(agentReach("robot", end, t.signal), /返回格式错误/);
  await cli.script('console.log("x".repeat(530000));');
  await assert.rejects(agentReach("robot", end, t.signal), /检索失败/);
  await cli.script('console.error("test-key"); process.exit(1);');
  await assert.rejects(agentReach("robot", end, t.signal), {
    message: "Agent Reach 检索失败，请检查本地 CLI 和公开网页搜索服务。",
  });
  await cli.script('throw Error("unexpected invocation");');
  for (const term of ["", "x".repeat(301), "robot\nprivate"]) {
    await assert.rejects(agentReach(term, end, t.signal), /参数无效/);
  }
  await assert.rejects(stat(cli.log), { code: "ENOENT" });
});

test("Agent Reach 执行前及执行中响应取消，并清理临时目录", async (t) => {
  const cli = await stub(t);
  await cli.script("setInterval(() => {}, 1000);");
  const cancelled = new AbortController();
  cancelled.abort();
  await assert.rejects(agentReach("robot", end, cancelled.signal), { name: "AbortError" });
  await assert.rejects(stat(cli.log), { code: "ENOENT" });
  const controller = new AbortController();
  const running = agentReach("robot", end, controller.signal);
  const rejection = assert.rejects(running, { name: "AbortError" });
  try {
    await t.waitFor(() => cli.audit(), { timeout: 8000 });
    const audit = await cli.audit();
    controller.abort();
    await rejection;
    await assert.rejects(stat(audit.cwd), { code: "ENOENT" });
  } finally {
    controller.abort();
    await rejection;
  }
});
