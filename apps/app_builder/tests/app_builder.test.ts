import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { workspace } from "../../../tests/host-fixture.ts";
import { build, type Report } from "../build.ts";
import { parseRequest } from "../request.ts";

// 正式目录的替身。路径带中文、空格和单引号，一并检查沙箱规则和安装命令的转义。
// 示例标识用 sample_meds，免得和用户真装上的应用重名。
const root = realpathSync(mkdtempSync(join(tmpdir(), "aoa-builder-")));
const formal = join(root, "青鸟 it's");
const cwd = process.cwd();
const { HOME, PATH } = process.env;
const never = new AbortController().signal;

const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" });

mkdirSync(join(formal, "apps"), { recursive: true });
for (const name of ["runtime", "extensions", "core", "channels", "services", "just", "package.json", "apps/words", "apps/news", "tests/host-fixture.ts", "context/identity.example.md"])
  cpSync(name, join(formal, name), { recursive: true });
symlinkSync(resolve("node_modules"), join(formal, "node_modules"));
writeFileSync(
  join(formal, "apps/installed.json"),
  JSON.stringify(JSON.parse(readFileSync("apps/installed.json", "utf8")).filter(({ id }: { id: string }) => ["words", "news"].includes(id)), null, 2),
);
writeFileSync(join(formal, ".gitignore"), "/node_modules\n/context/*\n!/context/identity.example.md\n*.ignored\n");
writeFileSync(
  join(formal, "justfile"),
  'check:\n    @test ! -e apps/sample_meds/broken\nverify-plugins:\n    @true\napps *args:\n    @node just/apps.ts {{args}}\n',
);
git(formal, "init", "-q");
git(formal, "add", ".");
git(formal, "commit", "-qm", "init");
writeFileSync(join(formal, "context/secret.txt"), "私人数据");

// 假的 Pi。需求里的 details 就是要它运行的脚本，脚本能用 app()、prompt 和 round。
mkdirSync(join(root, "bin"));
writeFileSync(
  join(root, "bin/pi"),
  `#!${process.execPath}
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const prompt = process.argv.at(-1);
const request = JSON.parse(/\`\`\`json\\n([^]*?)\\n\`\`\`/.exec(prompt)[1]);
const round = fs.existsSync("apps/sample_meds") ? 2 : 1;
function app(body = "assert.ok(true)") {
  fs.mkdirSync("apps/sample_meds/tests", { recursive: true });
  fs.writeFileSync("apps/sample_meds/app.json", JSON.stringify({ id: "sample_meds", name: "吃药提醒", version: 1, capabilities: ["jobs", "mail"], channels: ["tui"] }));
  fs.writeFileSync("apps/sample_meds/index.ts", 'export const tasks = { remind: () => "该吃药了" };\\n');
  fs.writeFileSync("apps/sample_meds/tests/sample_meds.test.ts", 'import assert from "node:assert/strict";\\nimport { test } from "node:test";\\ntest("提醒", () => { ' + body + ' });\\n');
}
const attempt = (run) => { try { run(); return "可以"; } catch (error) { return error.code; } };
eval(request.details.join("\\n"));
`,
  { mode: 0o755 },
);
process.env.HOME = join(root, "home");
process.env.PATH = join(root, "bin") + ":" + PATH;
delete process.env.PI_CODING_AGENT_DIR;
mkdirSync(join(process.env.HOME, ".pi/agent"), { recursive: true });
process.chdir(formal);

after(() => {
  process.chdir(cwd);
  Object.assign(process.env, { HOME, PATH });
  rmSync(root, { recursive: true, force: true });
});

const request = (...details: string[]) =>
  JSON.stringify({ id: "sample_meds", name: "吃药提醒", goal: "到点提醒吃药", details, channels: ["tui"], constraints: [] });

const runs = join(root, "home/.cache/always-on-agent/app_builder");
function latest() {
  const dir = join(runs, readdirSync(runs).sort().at(-1)!);
  const report: Report = JSON.parse(readFileSync(join(dir, "report.json"), "utf8"));
  return { dir, report };
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** 刚被杀掉的孙进程要等系统回收。 */
async function gone(pids: number[]) {
  assert.equal(pids.length, 2);
  for (let i = 0; i < 100 && pids.some(alive); i++) await delay(20);
  assert.deepEqual(pids.filter(alive), []);
}

test("做成后交出 patch，按给出的命令能装上、能启用、能撤销", async () => {
  const script = 'app(); fs.writeFileSync("apps/sample_meds/x.ignored", ""); fs.writeFileSync(/`([^`]*unmet\\.md)`/.exec(prompt)[1], "不能打电话")';
  const text = await build(request(script), never);
  assert.match(text, /没做到的需求\n不能打电话/);
  const { dir, report } = latest();
  assert.equal(report.ok, true);
  assert.deepEqual(report.allow, ["jobs", "mail"]);
  assert.deepEqual(report.checks.map(({ name, ok }) => name + ok), ["checktrue", "verify-pluginstrue", "teststrue", "smoketrue"]);
  const files = ["apps/installed.json", "apps/sample_meds/app.json", "apps/sample_meds/index.ts", "apps/sample_meds/tests/sample_meds.test.ts"];
  assert.deepEqual(report.files, files);
  for (const file of files) assert.ok(text.includes(file));
  assert.ok(!existsSync(join(dir, "check/apps/sample_meds/x.ignored")), "不在 patch 里的文件不能参与验证");

  const clean = join(root, "clean");
  git(root, "clone", "-q", formal, clean);
  symlinkSync(resolve(cwd, "node_modules"), join(clean, "node_modules"));
  const sh = (command: string) => execFileSync("/bin/sh", ["-c", command.trim()], { cwd: clean, encoding: "utf8" });
  const command = (start: string) => text.split("\n").find((line) => line.startsWith("  " + start))!;
  sh(command("git apply --check"));
  assert.match(sh("just apps list"), /sample_meds\s*停用/);
  assert.equal(
    git(clean, "diff", "apps/installed.json").split("\n").filter((line) => /^[-+] /.test(line)).length,
    3,
    "只加一项，外加上一行的逗号",
  );
  assert.match(sh(command("just apps add")), /sample_meds\s*启用/);
  assert.match(sh(command("just apps remove")), /sample_meds\s*停用/);
  sh(command("git apply -R"));
  assert.equal(git(clean, "status", "--porcelain"), "");
});

test("第一轮验证没通过，第二轮拿到失败输出后修好", async () => {
  const script = 'round === 1 ? app("assert.equal(1, 2, \\"药量不对\\")") : prompt.includes("药量不对") && app()';
  await build(request(script), never);
  const { dir, report } = latest();
  assert.equal(report.ok, true);
  assert.ok(existsSync(join(dir, "worker-2.jsonl")));
});

test("两轮都没通过时报错，写明哪一项和运行目录", async () => {
  await assert.rejects(build(request('app(); fs.writeFileSync("apps/sample_meds/broken", "")'), never), (error: Error) => {
    assert.match(error.message, /\[check\]/);
    assert.ok(error.message.includes(latest().dir));
    return true;
  });
  const { dir, report } = latest();
  assert.equal(report.ok, false);
  assert.deepEqual(report.checks.filter(({ ok }) => !ok).map(({ name }) => name), ["check"]);
  assert.ok(existsSync(join(dir, "worker-2.jsonl")));
  assert.ok(!existsSync(join(dir, "worker-3.jsonl")));
});

test("没有产物、没有测试、多改文件、放符号链接，都不交付", async () => {
  const cases: [script: string, reason: RegExp][] = [
    ['console.log("没有登录")', /没有生成 apps\/sample_meds\/app\.json[^]*没有登录/],
    ['app(); fs.rmSync("apps/sample_meds/tests", { recursive: true })', /没有测试/],
    ['app(); fs.appendFileSync("apps/sample_meds/index.ts", "export function start() { throw new Error(\\"起不来\\"); }")', /\[smoke\][^]*起不来/],
    ['app(); fs.appendFileSync("apps/sample_meds/index.ts", "export const start = () => ({ summary() { throw new Error(\\"摘要坏了\\"); } });")', /\[smoke\]/],
    ['app(); fs.writeFileSync("runtime/extra.ts", "")', /以外的文件：runtime\/extra\.ts/],
    ['app(); attempt(() => fs.symlinkSync("/etc/hosts", "apps/sample_meds/hosts"))', /不能有 hosts/],
  ];
  for (const [script, reason] of cases) {
    await assert.rejects(build(request(script), never), reason, script);
    assert.equal(latest().report.ok, false);
    assert.ok(!existsSync(join(latest().dir, "app.patch")), "没通过就不能留下 patch");
  }
});

test("worker 拿到系统提示词和技能，写不到正式目录和 .git，读不到正式目录的 context", async (t) => {
  process.env.TELEGRAM_BOT_TOKEN = "123:stub";
  t.after(() => delete process.env.TELEGRAM_BOT_TOKEN);
  const at = JSON.stringify(formal);
  await build(
    request(
      `app(); const at = ${at};`,
      `const result = {
        own: attempt(() => fs.writeFileSync(process.env.TMPDIR + "/x", "")),
        formal: attempt(() => fs.writeFileSync(at + "/x", "")),
        git: attempt(() => fs.appendFileSync(".git/config", "")),
        move: attempt(() => fs.renameSync(process.cwd(), process.env.TMPDIR + "/repo")),
        source: attempt(() => fs.readFileSync(at + "/package.json")),
        context: attempt(() => fs.readFileSync(at + "/context/secret.txt")),
        token: process.env.TELEGRAM_BOT_TOKEN ?? "没有",
        system: process.argv[process.argv.indexOf("--system-prompt") + 1].split("，")[0],
        skill: prompt.startsWith("/skill:poteto-mode ") && fs.existsSync(process.argv[process.argv.indexOf("--skill") + 1] + "/poteto-mode/SKILL.md"),
      };`,
      'fs.writeFileSync("apps/sample_meds/probe.json", JSON.stringify(result));',
    ),
    never,
  );
  assert.deepEqual(JSON.parse(readFileSync(join(latest().dir, "check/apps/sample_meds/probe.json"), "utf8")), {
    own: "可以", formal: "EPERM", git: "EPERM", move: "EPERM", source: "可以", context: "EPERM", token: "没有",
    system: "你是青鸟的应用工程师", skill: true,
  });
  assert.equal(git(formal, "status", "--porcelain"), "");
});

// 一个孙进程不理 SIGTERM，另一个自成一组，像 Pi 的 bash 工具那样由父进程清理。
const hang = `
const stubborn = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "inherit" });
const apart = spawn("sleep", ["60"], { detached: true, stdio: "inherit" });
process.on("SIGTERM", () => { process.kill(-apart.pid, "SIGKILL"); process.exit(143); });
setInterval(() => {}, 1000);
setTimeout(() => fs.writeFileSync(process.env.TMPDIR + "/pids", stubborn.pid + " " + apart.pid), 200);`;
const pids = (dir: string) => readFileSync(join(dir, "tmp/pids"), "utf8").split(" ").map(Number);

test("中止时杀掉 worker 和它的孙进程，不再进行下一轮", async () => {
  const stop = new AbortController();
  const known = new Set(readdirSync(runs));
  const running = build(request(hang), stop.signal);
  const failed = assert.rejects(running, /已中止/);
  let dir = "";
  for (let i = 0; i < 300 && !existsSync(join(dir, "tmp/pids")); i++) {
    await delay(20);
    dir = join(runs, readdirSync(runs).find((name) => !known.has(name)) ?? "");
  }
  const children = pids(dir);
  assert.ok(children.every(alive));
  stop.abort();
  await failed;
  await gone(children);
  assert.ok(!existsSync(join(dir, "worker-2.jsonl")));
});

test("超时算失败，进程一并清掉", async () => {
  await assert.rejects(build(request(hang), never, { timeoutMs: 1000 }), /超时/);
  const { dir, report } = latest();
  assert.equal(report.ok, false);
  await gone(pids(dir));
});

test("标识非法、保留或已存在时拒绝", () => {
  const withId = (id: string) => request().replace('"sample_meds"', JSON.stringify(id));
  assert.equal(parseRequest(withId("sample_meds")).id, "sample_meds");
  for (const id of ["Meds", "吃药", "a-b", "../x", "1a", ""]) assert.throws(() => parseRequest(withId(id)), /需求有误/, id);
  for (const id of ["bot", "alwayson", "agent", "help", "atlas"]) assert.throws(() => parseRequest(withId(id)), /保留/, id);
  assert.throws(() => parseRequest(withId("words")), /已经有应用/);
  mkdirSync("apps/draft");
  assert.throws(() => parseRequest(withId("draft")), /已经有应用/);
  rmSync("apps/draft", { recursive: true });
});

/** 在仓库副本里启动完整宿主。 */
async function host(t: Parameters<typeof workspace>[0], mode: "on" | undefined) {
  process.chdir(cwd);
  t.after(() => process.chdir(formal));
  const c = workspace(t, { AOA_WORDS: "off", AOA_APP_BUILDER: mode, PATH: process.env.PATH }, {});
  const others = JSON.parse(readFileSync("apps/installed.json", "utf8")).filter(({ id }: { id: string }) => id !== "app_builder");
  const entry = { id: "app_builder", enabled: false, allow: ["jobs", "mail", "tools"] };
  writeFileSync("apps/installed.json", JSON.stringify([...others, entry]));
  for (const file of ["justfile", ".gitignore", "tests"]) cpSync(join(formal, file), file, { recursive: true });
  git(".", "init", "-q");
  git(".", "add", "justfile", ".gitignore", "package.json", "apps", "runtime", "extensions", "core", "channels", "services", "just", "tests", "context/identity.example.md");
  git(".", "commit", "-qm", "init");
  return { c, h: await c.boot() };
}

test("开启后主模型能用 build_app 提交需求，标识冲突时如实报错", async (t) => {
  const { c, h } = await host(t, "on");
  const before = readdirSync(runs).length;
  c.replies.push({ tool: "build_app", args: { ...JSON.parse(request()), id: "news" } }, "这个标识有人用了");
  h.input("做一个新闻应用");
  await c.until(() => assert.equal(c.requests.length, 2));
  assert.match(JSON.stringify(c.requests[1].messages), /已经有应用 news/);
  assert.equal(c.count("inbox WHERE app='app_builder'"), 0);

  c.replies.push({ tool: "build_app", args: JSON.parse(request("app()")), id: "second" }, "已提交");
  h.input("那就做吃药提醒");
  await c.until(() => assert.equal(c.requests.length, 4));
  assert.match(JSON.stringify(c.requests[3].messages.at(-1)), /任务 #\d+/);
  const job = () => c.db.prepare("SELECT id,status,error FROM inbox WHERE app='app_builder'").get()!;
  await c.until(() => assert.notEqual(job().status, "running"), 2000);
  assert.equal(job().status, "done", String(job().error));
  assert.match(await h.command("app_builder", String(job().id)), /已生成并通过验证.*git apply --check/s);
  assert.equal(readdirSync(runs).length, before + 1);
  assert.match(await h.command("app_builder", "list"), /吃药提醒（sample_meds）· 成功/);
});

test("默认停用，不加载也不给工具", async (t) => {
  const { c, h } = await host(t, undefined);
  c.replies.push("好");
  h.input("你好");
  await c.until(() => assert.equal(c.requests.length, 1));
  assert.ok(!JSON.stringify(c.requests[0]).includes("build_app"));
});
