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
import { build, change, type Report } from "../build.ts";
import { parseChange, parseRequest } from "../request.ts";
import { due, review } from "../review.ts";
import { describe, scan } from "../scan.ts";
import * as suggestions from "../suggestions.ts";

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
for (const name of ["runtime", "extensions", "core", "channels", "services", "just", "package.json", "apps/README.md", "apps/words", "apps/news", "tests/host-fixture.ts", "context/identity.example.md"])
  cpSync(name, join(formal, name), { recursive: true });
// 随仓库的扩展工具清单另有测试，这里只看应用的工具。
rmSync(join(formal, "core/tools"), { recursive: true });
symlinkSync(resolve("node_modules"), join(formal, "node_modules"));
writeFileSync(
  join(formal, "apps/installed.json"),
  JSON.stringify(JSON.parse(readFileSync("apps/installed.json", "utf8")).filter(({ id }: { id: string }) => ["words", "news"].includes(id)), null, 2),
);
writeFileSync(join(formal, ".gitignore"), "/node_modules\n/context/*\n!/context/identity.example.md\n*.ignored\n");
writeFileSync(
  join(formal, "justfile"),
  'check:\n    @test ! -e apps/sample_meds/broken\nverify-plugins:\n    @true\napps *args:\n    @node just/apps.ts {{args}}\ninstall-app *args:\n    @node ' +
    JSON.stringify(resolve("apps/app_builder/just/install.ts")) + ' {{args}}\n',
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
if (prompt.startsWith("检查应用")) {
  fs.writeFileSync("seen.json", JSON.stringify({ prompt, tools: process.argv[process.argv.indexOf("--tools") + 1], app: fs.readdirSync("app") }));
  fs.copyFileSync(${JSON.stringify(join(root, "ideas.json"))}, "suggestions.json");
  process.exit(0);
}
const request = JSON.parse(/\`\`\`json\\n([^]*?)\\n\`\`\`/.exec(prompt)[1]);
const round = fs.existsSync("apps/sample_meds") ? 2 : 1;
const summary = (text) => fs.writeFileSync(/\`([^\`]*summary\\.md)\`/.exec(prompt)[1], text);
function app(body = "assert.ok(true)") {
  summary("到点会提醒你吃药");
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
  assert.match(text, /没做到的需求\n  不能打电话/);
  const { dir, report } = latest();
  assert.equal(report.ok, true);
  assert.deepEqual(report.allow, ["jobs", "mail"]);
  assert.deepEqual(report.checks.map(({ name, ok }) => name + ok), ["checktrue", "verify-pluginstrue", "teststrue", "smoketrue"]);
  const files = ["apps/installed.json", "apps/sample_meds/app.json", "apps/sample_meds/index.ts", "apps/sample_meds/tests/sample_meds.test.ts"];
  assert.deepEqual(report.files, files);
  assert.ok(text.includes(`4 个文件，在 ${join(dir, "check")}`));
  assert.ok(!existsSync(join(dir, "check/apps/sample_meds/x.ignored")), "不在 patch 里的文件不能参与验证");

  const clean = join(root, "clean");
  git(root, "clone", "-q", formal, clean);
  symlinkSync(resolve(cwd, "node_modules"), join(clean, "node_modules"));
  const sh = (command: string) => execFileSync("/bin/sh", ["-c", command.trim()], { cwd: clean, encoding: "utf8" });
  const command = (start: string) => text.split("\n").find((line) => line.startsWith("  " + start))!;
  assert.match(text, /制作者的说明\n  到点会提醒你吃药/);
  assert.match(text, /没发现　联网、读写电脑上的文件/);
  assert.match(sh(command("just install-app sample_meds")), /已装上 吃药提醒/);
  assert.match(sh("just apps list"), /sample_meds\s*启用/);
  assert.throws(() => sh("just install-app sample_meds"), /已经装过了/);
  assert.equal(
    git(clean, "diff", "apps/installed.json").split("\n").filter((line) => /^[-+] /.test(line)).length,
    3,
    "只加一项，外加上一行的逗号",
  );
  assert.match(sh("just install-app sample_meds --undo"), /已撤销/);
  assert.ok(text.includes("just install-app sample_meds --undo"));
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
    ['app(); summary("")', /没有写大白话说明/],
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
        keychain: require("node:child_process").spawnSync("/usr/bin/security", ["help"], { stdio: "ignore" }).error?.code,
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
    system: "你是青鸟的应用工程师", skill: true, keychain: "EPERM",
  });
  assert.equal(git(formal, "status", "--porcelain"), "");
});

test("生成器校验使用本机未提交的平台接口，安装补丁只含应用改动", async t => {
  const paths = ["runtime/test-contract.ts", "runtime/sessions/test-contract.ts", "channels/tui/test-contract.ts"];
  for (const path of paths) {
    writeFileSync(path, "export type Pending = true;\n");
    t.after(() => rmSync(join(formal, path), { force: true }));
  }
  await build(request(`for (const path of ${JSON.stringify(paths)}) if (!fs.existsSync(path)) throw Error("缺少平台接口 " + path); app();`), never);
  const { dir, report } = latest();
  for (const path of paths) assert.ok(existsSync(join(dir, "check", path)), path);
  assert.ok(report.files.every(file => file.startsWith("apps/")));
});

// 一个孙进程不理 SIGTERM，另一个自成一组，像 Pi 的 bash 工具那样由父进程清理。
const hang = `
const stubborn = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "inherit" });
const apart = spawn("sleep", ["60"], { detached: true, stdio: "inherit" });
process.on("SIGTERM", () => { process.kill(-apart.pid, "SIGKILL"); process.exit(143); });
setInterval(() => {}, 1000);
setTimeout(() => fs.writeFileSync("pids", stubborn.pid + " " + apart.pid), 200);`;
const pids = (dir: string) => readFileSync(join(dir, "repo/pids"), "utf8").split(" ").map(Number);
/** 文件先出现，内容后写进去，所以要等两个进程号都在。 */
const started = (dir: string) => existsSync(join(dir, "repo/pids")) && pids(dir).length === 2;

test("中止时杀掉 worker 和它的孙进程，不再进行下一轮", async () => {
  const stop = new AbortController();
  const known = new Set(readdirSync(runs));
  const running = build(request(hang), stop.signal);
  const failed = assert.rejects(running, /已中止/);
  let dir = "";
  for (let i = 0; i < 300 && !started(dir); i++) {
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

test("在 Telegram 菜单里多登记入口的，自动检查不放行", async () => {
  const stray = `app();
fs.writeFileSync("apps/sample_meds/app.json", JSON.stringify({ id: "sample_meds", name: "吃药提醒", version: 1, capabilities: ["jobs", "mail", "telegram"], channels: ["tui", "telegram"] }));
fs.appendFileSync("apps/sample_meds/index.ts", \`export const start = () => ({ telegram: { app: "sample_meds",
  actions: [{ id: "sample_meds.log", app: "sample_meds", slash: "/sample_meds log", scope: "manager", risk: "read", description: "记录", menuCommand: { command: "sample_meds_log", description: "记录" } }],
  accept: () => undefined, finished: () => false, scheduled: () => [], message: () => false } });\\n\`);`;
  await assert.rejects(build(request(stray), never), /\[smoke\][^]*没有放进 Telegram 菜单/);
});

test("验证时的临时目录不带应用标识，用完删掉", async () => {
  const left = () => readdirSync(tmpdir()).filter((name) => name.startsWith("aoa-build-")).length;
  const before = left();
  await build(request("app(\"assert.doesNotMatch(process.env.TMPDIR, /sample_meds/)\")"), never);
  assert.equal(left(), before);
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

const edit = (...details: string[]) =>
  JSON.stringify({ id: "sample_meds", change: "提醒文字更清楚", details, constraints: [] });
/** 在正式目录替身里装上示例应用，不提交，像用户刚装完那样。 */
function install(t: Parameters<typeof workspace>[0]) {
  process.chdir(formal);
  const list = readFileSync("apps/installed.json", "utf8");
  mkdirSync("apps/sample_meds/tests", { recursive: true });
  const manifest = { id: "sample_meds", name: "吃药提醒", version: 1, capabilities: ["jobs", "mail"], channels: ["tui"] };
  writeFileSync("apps/sample_meds/app.json", JSON.stringify(manifest));
  writeFileSync("apps/sample_meds/index.ts", 'export const tasks = { remind: () => "该吃药了" };\n');
  writeFileSync("apps/sample_meds/old.ts", "export {};\n");
  writeFileSync("apps/sample_meds/tests/sample_meds.test.ts", 'import { test } from "node:test";\ntest("提醒", () => {});\n');
  writeFileSync("apps/installed.json", JSON.stringify([...JSON.parse(list), { id: "sample_meds", enabled: false, allow: ["jobs", "mail"] }], null, 2));
  t.after(() => {
    // 用绝对路径。收尾时当前目录可能已切回真的仓库，那里有用户的 context。
    rmSync(join(formal, "apps/sample_meds"), { recursive: true, force: true });
    writeFileSync(join(formal, "apps/installed.json"), list);
    rmSync(join(formal, "context/apps"), { recursive: true, force: true });
    rmSync(join(formal, "context/apps.json"), { force: true });
  });
}
const sh = (command: string) => execFileSync("/bin/sh", ["-c", command], { encoding: "utf8", stdio: "pipe" });

test("修改刚装上、还没提交的应用，patch 只含这次改动，能装上也能撤销", async (t) => {
  install(t);
  const before = git(formal, "status", "--porcelain", "-uall");
  const source = readFileSync("apps/sample_meds/index.ts", "utf8");
  const script = [
    'summary("提醒文字更清楚了")',
    'fs.writeFileSync("apps/sample_meds/index.ts", \'import { readFileSync } from "node:fs";\\nexport const tasks = { remind: () => "请现在吃药" + (readFileSync ? "" : "") };\\n\')',
    'fs.rmSync("apps/sample_meds/old.ts")',
    'const m = JSON.parse(fs.readFileSync("apps/sample_meds/app.json")); m.capabilities.push("storage"); m.channels.push("web"); fs.writeFileSync("apps/sample_meds/app.json", JSON.stringify(m))',
  ].join(";");
  const text = await change(edit(script), never);
  assert.match(text, /吃药提醒（sample_meds）改好了/);
  assert.match(text, /要多给它的权限\n  .*（storage）\n声明的渠道有变化　增加 web\n\n/);
  assert.match(text, /这次新增　读写电脑上的文件（index\.ts:1）/);
  assert.deepEqual(latest().report.files, ["apps/installed.json", "apps/sample_meds/app.json", "apps/sample_meds/index.ts", "apps/sample_meds/old.ts"]);
  assert.equal(git(formal, "status", "--porcelain", "-uall"), before, "没装之前正式目录不变");

  sh("just install-app sample_meds");
  assert.match(readFileSync("apps/sample_meds/index.ts", "utf8"), /请现在吃药/);
  assert.ok(!existsSync("apps/sample_meds/old.ts"));
  const entry = () => JSON.parse(readFileSync("apps/installed.json", "utf8")).find(({ id }: { id: string }) => id === "sample_meds");
  assert.deepEqual(entry(), { id: "sample_meds", enabled: false, allow: ["jobs", "mail", "storage"] });
  sh("just install-app sample_meds --undo");
  assert.equal(readFileSync("apps/sample_meds/index.ts", "utf8"), source);
  assert.ok(existsSync("apps/sample_meds/old.ts"));
  assert.deepEqual(entry().allow, ["jobs", "mail"]);

  writeFileSync("apps/sample_meds/index.ts", "// 又改过\n");
  assert.throws(() => sh("just install-app sample_meds"), /代码又变了/);
  assert.equal(readFileSync("apps/sample_meds/index.ts", "utf8"), "// 又改过\n");
});

const append = (word: string) => `summary("加了${word}"); fs.appendFileSync("apps/sample_meds/index.ts", "// ${word}\\n")`;
const ask = (what: string, extra: object = {}) =>
  JSON.stringify({ id: "sample_meds", change: what, details: [append(what)], constraints: [], ...extra });
const current = () => readFileSync(join(formal, "apps/sample_meds/index.ts"), "utf8");

test("连着提几个修改，都没装时后一份包含前一份，装一次就全有", async (t) => {
  install(t);
  const source = current();
  await change(ask("甲"), never);
  const text = await change(ask("乙"), never);
  assert.match(text, /也在这一份里[^]*1\. 甲\n  2\. 乙/);
  assert.match(sh("just install-app sample_meds"), /1\. 甲\n  2\. 乙/);
  assert.equal(current(), source + "// 甲\n// 乙\n");

  // 装上之后再改，从装着的版本改起。
  assert.doesNotMatch(await change(ask("丙"), never), /也在这一份里/);
  sh("just install-app sample_meds");
  assert.equal(current(), source + "// 甲\n// 乙\n// 丙\n");
  sh("just install-app sample_meds --undo");
  assert.equal(current(), source + "// 甲\n// 乙\n");

  // 撤销过的不再带上。
  await change(ask("丁"), never);
  sh("just install-app sample_meds");
  assert.equal(current(), source + "// 甲\n// 乙\n// 丁\n");
});

test("用户说不要之前那份时，从装着的版本重新改", async (t) => {
  install(t);
  const source = current();
  await change(ask("甲"), never);
  await change(ask("乙", { fresh: true }), never);
  sh("just install-app sample_meds");
  assert.equal(current(), source + "// 乙\n");
});

test("后一份还在做时先装了前一份，之后能直接换成后一份，也能撤销", async (t) => {
  install(t);
  const source = current();
  await change(ask("甲"), never);
  await change(ask("乙"), never);
  const [, first] = readdirSync(runs).filter((name) => name.startsWith("sample_meds-")).sort().reverse();
  git(formal, "apply", join(runs, first, "app.patch"));
  assert.equal(current(), source + "// 甲\n");
  sh("just install-app sample_meds");
  assert.equal(current(), source + "// 甲\n// 乙\n");
  sh("just install-app sample_meds --undo");
  assert.equal(current(), source);
});

test("先装了前一份再提修改，没装的那份照样带上", async (t) => {
  install(t);
  const source = current();
  await change(ask("甲"), never);
  sh("just install-app sample_meds");
  // 乙 做好时 甲 已经装上，丙 要接着 乙 改。
  await change(ask("乙"), never);
  assert.match(await change(ask("丙"), never), /1\. 乙\n  2\. 丙/);
  sh("just install-app sample_meds");
  assert.equal(current(), source + "// 甲\n// 乙\n// 丙\n");
});

test("做的时候只装了前一份，后面的修改只列没装的", async (t) => {
  install(t);
  const source = current();
  await change(ask("甲"), never);
  await change(ask("乙"), never);
  const [, first] = readdirSync(runs).filter((name) => name.startsWith("sample_meds-")).sort().reverse();
  git(formal, "apply", join(runs, first, "app.patch"));
  const text = await change(ask("丙"), never);
  assert.match(text, /1\. 乙\n  2\. 丙/);
  assert.doesNotMatch(text, /甲/);
  sh("just install-app sample_meds");
  assert.equal(current(), source + "// 甲\n// 乙\n// 丙\n");
});

test("同时做的两个新应用，先后装、先后撤都不冲突，登记文件一字不差地复原", async () => {
  const list = readFileSync("apps/installed.json", "utf8");
  const other = `for (const [name, text] of Object.entries({
    "app.json": JSON.stringify({ id: "sample_tea", name: "喝茶", version: 1, capabilities: ["jobs"], channels: ["tui"] }),
    "index.ts": 'export const tasks = { sip: () => "喝" };\\n',
    "tests/sample_tea.test.ts": 'import { test } from "node:test";\\ntest("喝", () => {});\\n',
  })) { fs.mkdirSync("apps/sample_tea/tests", { recursive: true }); fs.writeFileSync("apps/sample_tea/" + name, text); }
  summary("喝茶");`;
  const tea = JSON.stringify({ ...JSON.parse(request(other)), id: "sample_tea", name: "喝茶" });
  await Promise.all([build(request("app()"), never), build(tea, never)]);
  const ids = () => JSON.parse(readFileSync("apps/installed.json", "utf8")).map(({ id }: { id: string }) => id).filter((id: string) => id.startsWith("sample"));
  sh("just install-app sample_tea");
  sh("just install-app sample_meds");
  assert.deepEqual(ids(), ["sample_tea", "sample_meds"]);
  sh("just install-app sample_tea --undo");
  assert.deepEqual(ids(), ["sample_meds"]);
  sh("just install-app sample_meds --undo");
  assert.equal(readFileSync("apps/installed.json", "utf8"), list);
});

test("修改时没有改动、改了数据版本、动了别的应用，都不交付", async (t) => {
  install(t);
  const touch = 'summary("改了"); fs.appendFileSync("apps/sample_meds/index.ts", "// x\\n");';
  const cases: [script: string, reason: RegExp][] = [
    ['summary("改了")', /没有任何改动/],
    [touch + 'fs.writeFileSync("apps/sample_meds/app.json", fs.readFileSync("apps/sample_meds/app.json", "utf8").replace(\'"version":1\', \'"version":2\'))', /version 应保持 1/],
    [touch + 'fs.appendFileSync("apps/words/index.ts", "// x")', /以外的文件：apps\/words\/index\.ts/],
  ];
  for (const [script, reason] of cases) await assert.rejects(change(edit(script), never), reason, script);
});

test("只能修改装着的应用，不能修改生成器自己", (t) => {
  install(t);
  assert.equal(parseChange(edit()).id, "sample_meds");
  const withId = (id: string) => edit().replace("sample_meds", id);
  assert.throws(() => parseChange(withId("nobody")), /没有安装应用 nobody/);
  assert.throws(() => parseChange(withId("app_builder")), /不能修改自己/);
});

test("自动检查指出需要留意的写法和位置，测试单独标出", () => {
  const app = join(root, "scan");
  mkdirSync(join(app, "tests"), { recursive: true });
  writeFileSync(join(app, "index.ts"), 'import { spawn } from "node:child_process";\nawait fetch("https://example.com");\n');
  writeFileSync(join(app, "tests/a.test.ts"), 'new Function("");');
  const found = scan(app);
  assert.deepEqual([...found], [["运行其他程序", ["index.ts:1"]], ["联网", ["index.ts:2"]], ["测试里执行临时拼出的代码", ["tests/a.test.ts:1"]]]);
  assert.match(describe(found, new Map([["联网", []], ["测试里执行临时拼出的代码", []]])).join("\n"), /^这次新增　运行其他程序（index\.ts:1）\n联网（index\.ts:2）\n测试里.*\n没发现　.*执行临时拼出的代码/);
});

const idea = { title: "两条消息合成一条", change: "提醒和按钮放在同一条消息", why: "每次响两遍" };

test("自查只读副本、只留下建议，同一版代码不重复查，一天最多一次", async (t) => {
  install(t);
  assert.equal(due(), "sample_meds", "以前的用例留下了成功记录");
  writeFileSync(join(root, "ideas.json"), JSON.stringify([idea]));
  const status = git(formal, "status", "--porcelain", "-uall");
  const [made] = await review("sample_meds", never);
  assert.deepEqual([made.number, made.app, made.title, made.state], [1, "sample_meds", idea.title, "待定"]);
  assert.equal(git(formal, "status", "--porcelain", "-uall"), status);
  const seen = JSON.parse(readFileSync(join(runs, "reviews", readdirSync(join(runs, "reviews"))[0], "work/seen.json"), "utf8"));
  assert.equal(seen.tools, "read,grep,find,ls,write");
  assert.ok(seen.app.includes("index.ts"));

  const tomorrow = Date.now() + 86_400_000 + 1000;
  assert.equal(due(tomorrow), undefined, "代码没变");
  writeFileSync("apps/sample_meds/index.ts", "// 新版\n");
  assert.equal(due(), undefined, "今天查过了");
  assert.equal(due(tomorrow), "sample_meds");
  suggestions.update((state) => void (state.auto = false));
  assert.equal(due(tomorrow), undefined, "已关闭");
  suggestions.update((state) => void (state.auto = true));
  for (let i = 0; i < 2; i++) suggestions.add({ app: "sample_meds", ...idea });
  assert.equal(due(tomorrow), undefined, "三条还没决定");

  writeFileSync(join(root, "ideas.json"), JSON.stringify([idea, idea, idea]));
  await assert.rejects(review("sample_meds", never), /格式不对/);
  assert.equal(suggestions.pending().length, 3);
});

/** 在仓库副本里启动完整宿主。 */
async function host(t: Parameters<typeof workspace>[0], mode: "on" | undefined, sample = false, env: NodeJS.ProcessEnv = {}) {
  process.chdir(cwd);
  t.after(() => process.chdir(formal));
  const c = workspace(t, { AOA_WORDS: "off", AOA_APP_BUILDER: mode, PATH: process.env.PATH, ...env }, {});
  const others = JSON.parse(readFileSync("apps/installed.json", "utf8")).filter(({ id }: { id: string }) => id !== "app_builder");
  const entry = { id: "app_builder", enabled: false, allow: JSON.parse(readFileSync("apps/app_builder/app.json", "utf8")).capabilities };
  writeFileSync("apps/installed.json", JSON.stringify([...others, entry]));
  for (const file of ["justfile", ".gitignore", "tests"]) cpSync(join(formal, file), file, { recursive: true });
  if (sample) cpSync(join(formal, "apps/sample_meds"), "apps/sample_meds", { recursive: true });
  if (sample) writeFileSync("apps/installed.json", JSON.stringify([...others, entry, { id: "sample_meds", enabled: false, allow: ["jobs", "mail"] }]));
  git(".", "init", "-q");
  git(".", "add", "justfile", ".gitignore", "package.json", "apps", "runtime", "extensions", "core", "channels", "services", "just", "tests", "context/identity.example.md");
  git(".", "commit", "-qm", "init");
  if (env.AOA_TELEGRAM) writeFileSync("context/channels.json", JSON.stringify({ telegram: { chatIds: ["7"], notify: true } }));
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
  assert.match(await h.command("app_builder", String(job().id)), /做好了，验证通过.*just install-app sample_meds/s);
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

test("青鸟提的建议等用户决定，同意后才动手，不做的不再提", async (t) => {
  install(t);
  const { c, h } = await host(t, "on", true);
  const jobs = (kind: string) => c.count(`inbox WHERE app='app_builder' AND kind='${kind}'`);

  // 聊天中自己发现问题，先记下。
  c.replies.push({ tool: "suggest_change", args: { app: "sample_meds", ...idea } }, "我记下了");
  h.input("吃药提醒每次响两遍");
  await c.until(() => assert.equal(c.requests.length, 2));
  assert.match(JSON.stringify(c.requests[1].messages.at(-1)), /已记为建议 1/);
  assert.match(await h.command("app_builder", "suggestions"), /建议 1 · sample_meds · 两条消息合成一条/);
  assert.equal(jobs("change"), 0);

  // 用户让它看一次，结果主动送到终端。
  writeFileSync(join(root, "ideas.json"), JSON.stringify([{ ...idea, title: "漏掉时说一声" }]));
  await h.command("app_builder", "review sample_meds");
  await c.until(() => assert.match(c.log.join("\n"), /漏掉时说一声[^]*app_builder yes 2/), 2000);
  assert.equal(jobs("change"), 0, "自查不会动手");

  // 待定的建议在系统提示词里，青鸟自己会提。
  c.replies.push("还有两条建议等你定");
  h.input("你好");
  await c.until(() => assert.equal(c.requests.length, 3));
  assert.match(JSON.stringify(c.requests[2].messages[0]), /漏掉时说一声/);

  assert.match(await h.command("app_builder", "no 2"), /以后不再提/);
  assert.match(await h.command("app_builder", "yes 1"), /任务 #\d+/);
  assert.equal(jobs("change"), 1);
  const job = c.db.prepare("SELECT payload FROM inbox WHERE app='app_builder' AND kind='change'").get()!;
  assert.match(String(job.payload), /提醒和按钮放在同一条消息/);
  assert.match(await h.command("app_builder", "suggestions"), /没有等你决定/);
  // 替身没有脚本，什么都没改，任务失败后建议退回待定。
  await c.until(() => assert.equal(c.count("inbox WHERE app='app_builder' AND kind='change' AND status='failed'"), 1), 2000);
  assert.match(await h.command("app_builder", "suggestions"), /建议 1/);
  assert.match(await h.command("app_builder", "yes 9"), /没有建议 9/);
  await h.close();
});

test("在 Telegram 里看进度、决定建议，没做成也会收到通知", async (t) => {
  install(t);
  const menus: { command: string }[][] = [];
  const { c, h } = await host(t, "on", true, { AOA_TELEGRAM: "on", AOA_TELEGRAM_CHAT: "on", TELEGRAM_BOT_TOKEN: "123:stub" });
  const { addonReceiver } = await import("../../../runtime/telegram.ts");
  const app = await import("../index.ts");
  const manifest = JSON.parse(readFileSync("apps/app_builder/app.json", "utf8"));
  const receiver = addonReceiver(c.db, { ...app, ...manifest }, {} as never)!;
  menus.push(receiver.actions!.flatMap(({ menuCommand }) => menuCommand ?? []));
  assert.deepEqual(menus.flat().map(({ command }) => command), ["app_builder"]);

  let update = 0;
  const say = async (text: string, reply: RegExp) => {
    const from = c.sent.length;
    c.telegram(++update, text);
    await c.until(() => assert.match(c.sent.slice(from).join("\n"), reply));
  };
  await say("/app_builder", /现在没有在做的应用[^]*点卡片上的按钮就能装/);
  await say("/app_builder suggestions", /没有等你决定的建议/);

  // 新建议主动推过来，带 Telegram 能用的命令。
  writeFileSync(join(root, "ideas.json"), JSON.stringify([idea, { ...idea, title: "漏掉时说一声" }]));
  await say("/app_builder review sample_meds", /我去看看/);
  await c.until(() => assert.match(c.sent.join("\n"), /两条消息合成一条[^]*\/app_builder yes 1/), 2000);
  await say("/app_builder no 2", /以后不再提/);

  // 替身没有脚本，什么都没改，所以做不成。
  await say("/app_builder yes 1", /任务 #\d+/);
  await c.until(() => assert.match(c.sent.join("\n"), /没有做成 吃药提醒/), 2000);
  await say("/app_builder suggestions", /建议 1/);
  await say("/app_builder install", /用法/);
  await say("/app_builder undo nobody", /没有能退回的/);
  await say("/app_builder change sample_meds", /用法/);
  await say("/app_builder change nobody 改一下", /没有安装应用 nobody/);
  await say("/app_builder change sample_meds 稍后提醒改成 20 分钟", /任务 #\d+.*原话/);
  const job = c.db.prepare("SELECT payload FROM inbox WHERE app='app_builder' AND kind='change' ORDER BY id DESC").get()!;
  assert.equal(JSON.parse(JSON.parse(String(job.payload)).text).change, "稍后提醒改成 20 分钟");

  // 直接聊天也能提交任务。
  c.replies.push({ tool: "change_app", args: { id: "sample_meds", change: "字大一点", details: [], constraints: [] } }, "交给后台了");
  await say("把那个药的提醒字放大些吧，看不清", /交给后台了/);
  assert.deepEqual(
    c.requests[0].tools?.map((tool) => tool.function.name).sort(),
    ["build_app", "change_app", "drop_suggestion", "memory_list", "memory_read", "suggest_change", "task_result"],
  );
  assert.match(JSON.stringify(c.requests[1].messages.at(-1)), /任务 #\d+/);
  await h.close();
});

test("聊天里提修改，做好后收到卡片，点更新就换上，全程不用终端", async (t) => {
  install(t);
  const { c, h } = await host(t, "on", true, { AOA_SAMPLE_MEDS: "on", AOA_TELEGRAM: "on", AOA_TELEGRAM_CHAT: "on", TELEGRAM_BOT_TOKEN: "123:stub" });
  await c.until(() => assert.ok(c.menus.length));
  const script = 'summary("提醒更清楚"); fs.writeFileSync("apps/sample_meds/index.ts", \'export const tasks = { remind: () => "请现在吃药" };\\nexport const summary = () => "新版";\\n\')';
  c.replies.push({ tool: "change_app", args: { id: "sample_meds", change: "说清楚点", details: [script], constraints: [] } }, "交给后台了");
  c.telegram(1, "把那个药的提醒说清楚点吧，看不明白");
  await c.until(() => assert.match(c.sent.join("\n"), /吃药提醒（sample_meds）改好了[^]*提醒更清楚/), 2000);
  assert.doesNotMatch(await h.command("sample_meds"), /新版/);
  c.press(2, c.buttons.find(({ text }) => text.includes("更新"))!.callback_data!);
  await c.until(() => assert.match(c.sent.join("\n"), /更新好了，现在就能用/), 1000);
  assert.match(await h.command("sample_meds"), /新版/);
  await h.close();
});

test("平常说的修改要求交给主智能体，不会被当成缺了应用标识的命令", async (t) => {
  install(t);
  const { c, h } = await host(t, "on", true, { AOA_SAMPLE_MEDS: "on", AOA_TELEGRAM: "on", AOA_TELEGRAM_CHAT: "on", TELEGRAM_BOT_TOKEN: "123:stub" });
  const wish = "帮我改一下吃药提醒应用：查看列表时，第一行加上「共 N 条」，别的不动，直接改。";
  const asked: string[] = [];
  // 判断的人仍可能硬塞给它，包括借总入口绕过去。
  for (const [i, answer] of [
    { kind: "action", actionId: "app_builder.change", args: wish, confidence: 0.95 },
    { kind: "action", actionId: "app_builder.overview", args: "change " + wish, confidence: 0.95 },
  ].entries()) {
    c.classify.reply = (prompt) => {
      asked.push(prompt);
      return JSON.stringify(answer);
    };
    c.replies.push("好，我来改" + i);
    c.telegram(i + 1, wish);
    await c.until(() => assert.match(c.sent.join("\n"), new RegExp("好，我来改" + i)));
  }
  assert.equal(asked.length, 2);
  assert.doesNotMatch(asked.join("\n"), /app_builder\.change/);
  assert.doesNotMatch(c.sent.join("\n"), /请确认执行|需求有误/);
  await h.close();
});

test("命令里可以写应用的显示名称，认不出时说清怎么写", async (t) => {
  install(t);
  const { c, h } = await host(t, "on", true, { AOA_SAMPLE_MEDS: "on" });
  assert.match(await h.command("app_builder", "change 说清楚点 别的不动"), /没认出要改哪个应用[^]*sample_meds/);
  assert.match(await h.command("app_builder", "change 吃药提醒 说清楚点"), /没认出要改哪个应用/, "两个应用重名");
  assert.match(await h.command("app_builder", "change 随手提醒 说清楚点"), /任务 #\d+/);
  assert.equal(JSON.parse(JSON.parse(String(c.db.prepare("SELECT payload FROM inbox WHERE app='app_builder' AND kind='change'").get()!.payload)).text).id, "remind");
  await h.close();
});

test("说清在做什么、谁在等，重启后接着做被打断的", async (t) => {
  install(t);
  const { c, h } = await host(t, "on", true);
  const wait = ask("甲", { details: ["setInterval(() => {}, 1000)"] });
  await h.close();
  const add = c.db.prepare("INSERT INTO inbox(app,kind,payload,status,created,updated) VALUES('app_builder',?,?,'pending',1,1)");
  add.run("change", JSON.stringify({ text: wait }));
  add.run("change", JSON.stringify({ text: wait }));
  add.run("build", JSON.stringify({ text: JSON.stringify({ ...JSON.parse(request("setInterval(() => {}, 1000)")), id: "sample_tea", name: "喝茶" }) }));
  const states = () => c.db.prepare("SELECT status, attempts FROM inbox ORDER BY id").all().map(({ status, attempts }) => `${status}${attempts}`).join(" ");
  let again = await c.boot();
  await c.until(() => assert.equal(states(), "running1 pending0 running1"));
  await again.close();
  again = await c.boot();
  await c.until(() => assert.equal(states(), "running2 pending0 running2"));
  assert.match(await again.command("app_builder"), /在做 吃药提醒 0 分钟、新应用喝茶 0 分钟；等待 吃药提醒/);
  await again.close();
});
