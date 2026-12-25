import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { workspace } from "../../../tests/host-fixture.ts";
import { digest } from "../build.ts";
import { localOnly } from "../gate.ts";
import { codeAt, redeem, setSecret } from "../../../runtime/otp.ts";

const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" });
const allow = ["jobs", "mail", "deliver", "telegram"];
const manifest = (more: string[] = []) =>
  JSON.stringify({ id: "sample_tea", name: "喝茶", version: 1, capabilities: [...allow, ...more], channels: ["tui", "telegram"] });
const code = (word: string, extra = "") => `${extra}
export const tasks = { sip: () => ${JSON.stringify(word)} + "好了" };
export const telegram = (args, api) => ${JSON.stringify(word)} + "收到 #" + api.submit("sip", args);
`;

/** 完整启动宿主和应用生成器，结果由 `make` 直接造出，不运行 worker。 */
async function start(t: TestContext) {
  // homedir() 读的是真正的环境变量，夹具会换掉 process.env，所以要先改。
  const { PATH, HOME } = process.env;
  const home = realpathSync(mkdtempSync(join(tmpdir(), "aoa-install-")));
  process.env.HOME = home;
  const c = workspace(t, { AOA_WORDS: "off", AOA_APP_BUILDER: "on", AOA_TELEGRAM: "on", AOA_TELEGRAM_CHAT: "on", TELEGRAM_BOT_TOKEN: "123:stub" }, {});
  process.env.PATH += ":" + PATH;
  t.after(() => {
    process.env.HOME = HOME;
    rmSync(home, { recursive: true, force: true });
  });
  delete process.env.AOA_SAMPLE_TEA;
  writeFileSync("context/channels.json", JSON.stringify({ telegram: { chatIds: ["7"], notify: true } }));
  writeFileSync(".gitignore", "/node_modules\n/pi\n/agent\n/context\n");
  git(".", "init", "-q");
  git(".", "add", ".");
  git(".", "commit", "-qm", "init");
  const h = await c.boot();
  assert.equal(h.down(), false, c.notices.join("\n"));
  await c.until(() => assert.ok(c.menus.length));
  let made = 0;
  /** 造一份做好的结果，像 build.ts 那样从正式目录现在的样子改起，再发出做好的通知。 */
  function make(files: Record<string, string>, more: object = {}) {
    const kind = existsSync("apps/sample_tea") ? "change" : "new";
    const created = new Date(Date.UTC(2030, 0, 1, 0, 0, ++made)).toISOString();
    const dir = join(home, ".cache/always-on-agent/app_builder", "sample_tea-" + created.replace(/\D/g, ""));
    const check = join(dir, "check");
    git(".", "clone", "-q", ".", check);
    rmSync(join(check, "apps"), { recursive: true });
    cpSync("apps", join(check, "apps"), { recursive: true });
    git(check, "add", "-A", "apps");
    git(check, "commit", "-qm", "基线", "--allow-empty");
    for (const [name, text] of Object.entries(files)) {
      const path = join(check, name.startsWith("/") ? name.slice(1) : "apps/sample_tea/" + name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    }
    git(check, "add", "-A");
    writeFileSync(join(dir, "app.patch"), git(check, "diff", "--cached", "--binary"));
    const { capabilities } = JSON.parse(readFileSync(join(check, "apps/sample_tea/app.json"), "utf8"));
    const report = {
      id: "sample_tea", name: "喝茶", kind, ok: true, base: "", files: [], allow: capabilities, added: kind === "new" ? capabilities : [], checks: [],
      channels: ["tui", "telegram"], summary: "提醒你喝茶", risks: ["没发现　联网"], unmet: "", created, digest: digest(check, "sample_tea"), ...more,
    };
    writeFileSync(join(dir, "report.json"), JSON.stringify(report));
    // 任务已经做完，只差推送。
    const job = c.db.prepare("INSERT INTO inbox(app,kind,payload,status,created,updated) VALUES('app_builder',?,'{}','done',1,1)")
      .run(kind === "new" ? "build" : "change").lastInsertRowid;
    c.db.prepare("INSERT INTO outbox(app,job_id,kind,body,status,created) VALUES('app_builder',?,?,?,'unread',?)")
      .run(job, kind === "new" ? "build" : "change", "做好了\n编号　" + dir.split("/").at(-1), Date.now());
    return { dir, check };
  }
  let update = 0;
  const wait = async (from: number, reply: RegExp) => c.until(() => assert.match(c.sent.slice(from).join("\n"), reply));
  const say = async (text: string, reply: RegExp, replyTo?: number) => {
    const from = c.sent.length;
    c.telegram(++update, text, replyTo);
    await wait(from, reply);
  };
  const find = (text: string) => c.buttons.findLast((button) => button.text.includes(text));
  /** 点最近一个写着这几个字的按钮。 */
  const press = async (button: string, reply: RegExp) => {
    await c.until(() => assert.ok(find(button), "没有按钮 " + button));
    const from = c.sent.length;
    c.press(++update, find(button)!.callback_data!);
    await wait(from, reply);
  };
  const source = () => readFileSync("apps/sample_tea/index.ts", "utf8");
  return { c, h, make, say, press, find, source };
}
const first = { "app.json": manifest(), "index.ts": code("甲") };

test("手机上点安装就能用，点更新换成新版，点退回换回旧版，再点卸载", async (t) => {
  const { c, h, make, say, press } = await start(t);
  make(first);
  await c.until(() => assert.match(c.sent.join("\n"), /喝茶（sample_tea）做好了[^]*要给它的权限[^]*主动弹出或推送消息[^]*没发现　联网[^]*提醒你喝茶/));
  assert.ok(!existsSync("apps/sample_tea"), "没点之前不装");
  await press("安装", /装好了，现在就能用。试试Telegram 里 \/sample_tea/);
  await say("/sample_tea", /甲收到/);
  await c.until(() => assert.ok(c.menus.at(-1)!.includes("sample_tea")));
  assert.equal(JSON.parse(readFileSync("context/apps.json", "utf8")).sample_tea, true, "重启后仍启用");

  make({ "index.ts": code("乙") });
  await press("更新", /更新好了，现在就能用/);
  await say("/sample_tea", /乙收到/);

  await press("退回上一版", /已退回改之前的版本/);
  await say("/sample_tea", /甲收到/);

  await say("/app_builder undo sample_tea", /要卸载 喝茶/);
  await press("卸载", /已卸载 喝茶.*数据还在/);
  assert.ok(!existsSync("apps/sample_tea"));
  await c.until(() => assert.ok(!c.menus.at(-1)!.includes("sample_tea")));
  assert.equal(git(".", "status", "--porcelain", "apps"), "", "登记文件一字不差地复原");
  await h.close();
});

test("装好后重启，应用还在", async (t) => {
  const { c, h, make, press } = await start(t);
  make(first);
  await press("安装", /装好了/);
  await h.close();
  delete process.env.AOA_SAMPLE_TEA;
  // just aoa 启动时这样读出本机的选择。
  const choices = execFileSync(process.execPath, ["just/apps.ts", "env"], { encoding: "utf8" });
  assert.match(choices, /AOA_SAMPLE_TEA=on/);
  process.env.AOA_SAMPLE_TEA = "on";
  const again = await c.boot();
  assert.match(await again.command("help"), /sample_tea/);
  await again.close();
});

const risky = { "app.json": manifest(), "index.ts": code("甲", 'import { execSync } from "node:child_process";') };
const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const step = () => Math.floor(Date.now() / 30_000);
/** 现在有效、还没用过的码。 */
const fresh = (offset = 0) => codeAt(secret, step() + offset);
const wrongCode = () => String((Number(fresh()) + 1) % 1_000_000).padStart(6, "0");

test("有风险写法的，点了按钮还要发验证码，对了才装", async (t) => {
  const { c, h, make, press, say, find } = await start(t);
  setSecret(secret, 0);
  make(risky);
  await c.until(() => assert.match(c.sent.join("\n"), /有风险的写法\n· 运行其他程序（index\.ts:1）\n点按钮后要发动态验证码/));
  assert.match(find("安装")!.text, /🔐/);
  await press("安装", /运行其他程序（index\.ts:1）[^]*6 位数字/);
  assert.equal(c.count("inbox WHERE app='app_builder' AND kind='install'"), 0);
  const prompt = c.sent.length;
  await say(wrongCode(), /验证码不对，还能试 4 次/, prompt);
  assert.ok(!existsSync("apps/sample_tea"));
  const code = fresh();
  await say(code.slice(0, 3) + " " + code.slice(3), /正在装 喝茶/, prompt);
  await say("/app_builder", /./);
  await c.until(() => assert.match(c.sent.join("\n"), /装好了，现在就能用/));
  // 数字没有当成聊天交给模型。
  assert.equal(c.requests.length, 0);

  make({ "index.ts": risky["index.ts"].replaceAll("甲", "乙") });
  await press("更新", /6 位数字/);
  await say(code, /这个验证码用过了/, c.sent.length);
  assert.match(readFileSync("apps/sample_tea/index.ts", "utf8"), /甲/);
  await h.close();
});

test("选了先不装，等验证码的那次就作废", async (t) => {
  const { c, h, make, press, say } = await start(t);
  setSecret(secret, 0);
  make(risky);
  await press("安装", /6 位数字/);
  const prompt = c.sent.length;
  await press("先不装", /先放着/);
  await say(fresh(), /已过期/, prompt);
  assert.equal(c.requests.length, 0);
  assert.equal(c.count("inbox WHERE app='app_builder' AND kind='install'"), 0);
  await h.close();
});

test("验证时多出来的文件不影响授权", async (t) => {
  const { h, make } = await start(t);
  const { check } = make({ ...first, "run.py": "print(1)" });
  mkdirSync(join(check, "apps/sample_tea/__pycache__"));
  writeFileSync(join(check, "apps/sample_tea/__pycache__/run.pyc"), "缓存");
  const { made, installing, phoneRisks } = await import("../install.ts");
  const risks = phoneRisks(made()[0]);
  assert.deepEqual(risks, ["看不懂的文件，可能是别的语言写的程序（run.py）"]);
  installing(made()[0], risks).apply();
  assert.ok(existsSync("apps/sample_tea/run.py"));
  await h.close();
});

test("文件刚换好就被强行关掉，下次能自动复原再装", async (t) => {
  const { h, make } = await start(t);
  make(first);
  const { made, installing } = await import("../install.ts");
  const [target] = made();
  // 换好文件后，写本机选择这一步停住不走，这时强行关掉。
  const real = readFileSync("just/apps.ts", "utf8");
  writeFileSync("just/apps.ts", 'process.kill(Number(process.env.AOA_KILL), "SIGKILL");');
  const install = pathToFileURL(join(import.meta.dirname, "../install.ts")).href;
  const run = `process.env.AOA_KILL = process.pid; const { made, installing } = await import(${JSON.stringify(install)}); installing(made()[0]).apply();`;
  assert.throws(() => execFileSync(process.execPath, ["--input-type=module", "-e", run], { stdio: "ignore" }), { signal: "SIGKILL" });
  writeFileSync("just/apps.ts", real);
  assert.ok(existsSync("apps/sample_tea/index.ts") && existsSync(join(target.dir, "before")));
  installing(target).apply();
  assert.ok(existsSync("apps/sample_tea/index.ts"));
  await h.close();
});

test("先退回了别的没换完的一份，这次又没装上时，两件事都说清楚", async (t) => {
  const { h, make, source } = await start(t);
  const { made, installing, markInstalled } = await import("../install.ts");
  make(first);
  installing(made()[0]).apply();
  markInstalled(made()[0]);
  make({ "index.ts": code("乙") }, { includes: ["乙"] });
  make({ "index.ts": code("丙") }, { includes: ["乙", "丙"], digest: "对不上" });
  const [later, earlier] = made();
  assert.throws(() => installing(later, []).apply(), /不一样[^]*什么都没有改动/);
  // 换好了文件，没来得及收尾就被强行关掉。
  installing(earlier).apply();
  assert.throws(() => installing(later, []).apply(), (error: Error) => {
    assert.match(error.message, /不一样[^]*上次没换完的 喝茶[^]*已经退回，想用请重新装/);
    assert.doesNotMatch(error.message, /什么都没有改动/);
    return true;
  });
  assert.match(source(), /甲/);
  await h.close();
});

test("终端里输入 install later，回一句话", async (t) => {
  const { h } = await start(t);
  assert.match(await h.command("app_builder", "install later"), /^"好，先放着。[^{}]*"$/);
  await h.close();
});

test("没设置验证码时说明怎么设置，不装", async (t) => {
  const { c, h, make, press } = await start(t);
  make(risky);
  await press("安装", /先在电脑的仓库目录里运行一次 just app-code/);
  assert.equal(c.count("inbox WHERE app='app_builder' AND kind='install'"), 0);
  // 终端里不用验证码。
  await put(c, h, 1);
  await h.close();
});

test("授权只对列出的风险有效，任务里没列到的不装", async (t) => {
  const { h, make } = await start(t);
  make(risky);
  const { made, installing, phoneRisks } = await import("../install.ts");
  const [target] = made();
  assert.throws(() => installing(target, []).apply(), /还没授权：运行其他程序/);
  assert.ok(!existsSync("apps/sample_tea"));
  installing(target, phoneRisks(target)).apply();
  assert.ok(existsSync("apps/sample_tea"));
  await h.close();
});

test("验证码符合标准算法，用过作废，连错五次锁一小时", (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aoa-code-")));
  const cwd = process.cwd();
  process.chdir(dir);
  t.after(() => {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  });
  // RFC 6238 附录 B 的例子，取后 6 位。
  for (const [time, code] of [[59, "287082"], [1111111109, "081804"], [2000000000, "279037"]] as const)
    assert.equal(codeAt(secret, Math.floor(time / 30)), code);
  const at = 2_000_000_000_000;
  const now = Math.floor(at / 30_000);
  setSecret(secret, 0);
  assert.equal(redeem(codeAt(secret, now - 1), at), undefined, "钟差一个时段也行");
  assert.match(redeem(codeAt(secret, now - 1), at)!.reason, /用过了/);
  assert.match(redeem(codeAt(secret, now + 2), at)!.reason, /不对/);
  for (let i = 0; i < 3; i++) assert.equal(redeem("12345", at)!.again, true);
  assert.match(redeem("12345", at)!.reason, /锁 1 小时/);
  assert.match(redeem(codeAt(secret, now), at)!.reason, /先锁住了/);
  assert.equal(redeem(codeAt(secret, now + 121), at + 3_630_000), undefined);
  assert.equal(statSync("context/apps/app_builder/code.json").mode & 0o777, 0o600);
});

test("复原时不碰补丁以外的文件，后来又改过代码就不自动复原", async (t) => {
  const { h, make, source } = await start(t);
  const { made, installing, markInstalled } = await import("../install.ts");
  make({ ...first, ".gitignore": "local.json\n" });
  installing(made()[0]).apply();
  markInstalled(made()[0]);
  make({ ".gitignore": "", "index.ts": code("乙") });
  writeFileSync("apps/sample_tea/local.json", "我的数据");
  const change = installing(made()[0], []);
  assert.throws(() => change.apply(), /不一样/, "多出来的文件让指纹对不上");
  assert.equal(readFileSync("apps/sample_tea/local.json", "utf8"), "我的数据");
  assert.match(source(), /甲/);

  // 装到一半被强行关掉，之后用户又改了代码。
  installing(made()[0]).apply();
  writeFileSync("apps/sample_tea/index.ts", "// 我后来写的");
  assert.throws(() => installing(made()[0]).apply(), /不敢自动复原[^]*before/);
  assert.equal(source(), "// 我后来写的");
  await h.close();
});

test("复原登记和本机选择时一字不差，包括默认启用的", async (t) => {
  const { h, make } = await start(t);
  const { made, installing, removing, markInstalled } = await import("../install.ts");
  make(first);
  installing(made()[0]).apply();
  markInstalled(made()[0]);
  const list = readFileSync("apps/installed.json", "utf8").replace('"sample_tea", "enabled": false', '"sample_tea", "enabled": true');
  writeFileSync("apps/installed.json", list);
  writeFileSync("context/apps.json", "{}");
  const change = removing(made()[0]);
  change.apply();
  assert.ok(!existsSync("apps/sample_tea"));
  change.undo();
  assert.equal(readFileSync("apps/installed.json", "utf8"), list);
  assert.deepEqual(JSON.parse(readFileSync("context/apps.json", "utf8")), {});
  await h.close();
});

test("两份新建的，点旧的那份不会换掉新的", async (t) => {
  const { c, h, make, source } = await start(t);
  make(first);
  make({ ...first, "index.ts": code("乙") });
  const { made } = await import("../install.ts");
  const [second, one] = made();
  await say(c, 700, "/app_builder install @" + second.code, /装好了/);
  await say(c, 701, "/app_builder install @" + one.code, /会丢掉那次的修改/);
  assert.match(source(), /乙/);
  await h.close();
});

test("安装时再查一遍实际的文件：报告和补丁对不上、补丁越界，都不装", async (t) => {
  const { c, h, make, press } = await start(t);
  make(first, { digest: "对不上" });
  await press("安装", /没有装上 喝茶[^]*和通过验证的不一样/);
  assert.equal(git(".", "status", "--porcelain", "apps"), "");

  const { dir } = make({ ...first, "/just/apps.ts": "// 被改了\n" });
  assert.match(readFileSync(join(dir, "app.patch"), "utf8"), /just\/apps\.ts/);
  await c.until(() => assert.equal(c.buttons.filter(({ text }) => text.includes("安装")).length, 2));
  await press("安装", /以外的文件：just\/apps\.ts/);
  assert.equal(git(".", "status", "--porcelain", "apps", "just"), "");
  assert.match(await h.command("app_builder"), /生成|做过/);
  await h.close();
});

test("新版起不来时退回旧版并说明原因，旧版照常用", async (t) => {
  const { h, c, make, say, press, source } = await start(t);
  make(first);
  await press("安装", /装好了/);
  const before = git(".", "status", "--porcelain", "-uall", "apps") + source();
  make({ "index.ts": code("乙") + 'export function start() { throw new Error("新版起不来"); }\n' });
  await press("更新", /没有装上 喝茶[^]*新版起不来/);
  assert.equal(git(".", "status", "--porcelain", "-uall", "apps") + source(), before);
  await say("/sample_tea", /甲收到/);
  // 没装成的不算装过，仍列在「还没装」里。
  await say("/app_builder", /做好了还没装　喝茶/);
  assert.equal(c.count("inbox WHERE app='app_builder' AND kind='install' AND status='failed'"), 1);
  await h.close();
});

test("按钮认准卡片上那一份，重复点不重复装，别的私聊点了没用", async (t) => {
  const { c, h, make, press, find, source } = await start(t);
  make(first);
  await press("安装", /装好了/);
  await press("安装", /已经装着了/);
  make({ "index.ts": code("乙") });
  await c.until(() => assert.ok(find("更新")));
  const old = find("更新")!.callback_data!;
  make({ "index.ts": code("丙") });
  await c.until(() => assert.notEqual(find("更新")!.callback_data, old));
  c.updates.push({ update_id: 900, callback_query: { id: "x", data: old, from: { id: 8, is_bot: false }, message: { message_id: 1, chat: { id: 8, type: "private" } } } } as never);
  c.press(901, old);
  await c.until(() => assert.match(c.sent.join("\n"), /更新好了/));
  assert.match(source(), /乙/);
  assert.equal(c.count("inbox WHERE app='app_builder' AND kind='install'"), 2);
  await h.close();
});

/** 装上一份，不经手机。 */
async function put(c: Awaited<ReturnType<typeof start>>["c"], h: Awaited<ReturnType<typeof start>>["h"], count: number) {
  await h.command("app_builder", "install sample_tea");
  await c.until(() => assert.equal(c.count("inbox WHERE app='app_builder' AND kind='install' AND status='done'"), count));
}
const stateOf = () => git(".", "status", "--porcelain", "-uall", "apps") + readFileSync("apps/installed.json", "utf8");

test("只能从最近一份退起，旧消息上的退回按钮不会抽掉中间一份", async (t) => {
  const { c, h, make, press, find } = await start(t);
  make(first);
  await put(c, h, 1);
  make({ "a.ts": "export {};" }, { includes: ["甲"] });
  await put(c, h, 2);
  await c.until(() => assert.ok(find("退回上一版")));
  const old = find("退回上一版")!.callback_data!;
  make({ "b.ts": "export {};" }, { includes: ["乙"] });
  await put(c, h, 3);
  await c.until(() => assert.notEqual(find("退回上一版")!.callback_data, old));
  c.press(800, old);
  await c.until(() => assert.match(c.sent.join("\n"), /之后又装了更新的一份/));
  assert.ok(existsSync("apps/sample_tea/a.ts"));
  await h.close();
});

test("点旧卡片不会悄悄去掉后来的修改", async (t) => {
  const { c, h, make, press, find, source } = await start(t);
  make(first);
  await put(c, h, 1);
  make({ "index.ts": code("乙") }, { includes: ["乙"] });
  await c.until(() => assert.ok(find("更新")));
  const old = find("更新")!.callback_data!;
  make({ "index.ts": code("丙") }, { includes: ["乙", "丙"] });
  await put(c, h, 2);
  c.press(800, old);
  await c.until(() => assert.match(c.sent.join("\n"), /没有装上 喝茶[^]*会丢掉/));
  assert.match(source(), /丙/);
  await h.close();
});

test("安装中途出错，什么都不留下", async (t) => {
  const { c, h, make, press } = await start(t);
  const before = stateOf();
  make(first);
  writeFileSync("context/apps.json", "坏的");
  await press("安装", /没有装上 喝茶/);
  assert.equal(stateOf(), before);
  assert.equal(readFileSync("context/apps.json", "utf8"), "坏的");
  await h.close();
});

test("目录里有还没登记的代码时不装，也不动它", async (t) => {
  const { c, h, make, press, source } = await start(t);
  make(first);
  mkdirSync("apps/sample_tea");
  writeFileSync("apps/sample_tea/index.ts", "// 手写到一半");
  const before = stateOf();
  await press("安装", /没有装上 喝茶/);
  assert.equal(source(), "// 手写到一半");
  assert.equal(stateOf(), before);
  await h.close();
});

test("两份新建的，后一份起不来时换回前一份，重启后前一份仍启用", async (t) => {
  const { c, h, make, press, source } = await start(t);
  make(first);
  make({ ...first, "index.ts": code("乙") + 'export function start() { throw new Error("起不来"); }\n' });
  const { made } = await import("../install.ts");
  const [second, one] = made();
  await say(c, 700, "/app_builder install @" + one.code, /装好了/);
  await say(c, 701, "/app_builder install @" + second.code, /没有装上 喝茶[^]*起不来/);
  assert.match(source(), /甲/);
  assert.equal(JSON.parse(readFileSync("context/apps.json", "utf8")).sample_tea, true);
  await h.close();
});
async function say(c: Awaited<ReturnType<typeof start>>["c"], id: number, text: string, reply: RegExp) {
  c.telegram(id, text);
  await c.until(() => assert.match(c.sent.join("\n"), reply));
}

test("换到一半退出，重启后重做又失败，仍回到动手之前的样子并启动", async (t) => {
  const { c, h, make, source } = await start(t);
  make(first);
  await put(c, h, 1);
  // 两份都从「甲」改起，后一份包含前一份，所以换的时候要先退掉前一份。
  make({ "index.ts": code("乙") }, { includes: ["乙"] });
  make({ "index.ts": code("丙") + 'export function start() { throw new Error("丙起不来"); }\n' }, { includes: ["乙", "丙"] });
  const { made, installing, markInstalled } = await import("../install.ts");
  const [later, earlier] = made();
  installing(earlier).apply();
  markInstalled(earlier);
  const before = stateOf() + source();
  await h.close();
  installing(later).apply();
  assert.match(source(), /丙/);
  const text = JSON.stringify({ undo: false, code: later.code, approved: [] });
  c.db.prepare("INSERT INTO inbox(app,kind,payload,status,attempts,created,updated) VALUES('app_builder','install',?,'running',1,1,1)").run(JSON.stringify({ text }));
  process.env.AOA_SAMPLE_TEA = "on";
  // 真正重启后是新进程，不记得运行中换上的代码。
  const { adoptApp } = (await import(pathToFileURL(resolve("runtime/registry.ts")).href)) as typeof import("../../../runtime/registry.ts");
  adoptApp("sample_tea", undefined);
  const again = await c.boot();
  await c.until(() => assert.match(c.sent.join("\n"), /没有装上 喝茶[^]*丙起不来/));
  assert.equal(stateOf() + source(), before);
  await say(c, 700, "/sample_tea", /乙收到/);
  await again.close();
});

test("主智能体没有安装工具，提示词写明要用户自己来", async (t) => {
  const { c, h } = await start(t);
  c.replies.push("好");
  h.input("你好");
  await c.until(() => assert.equal(c.requests.length, 1));
  assert.deepEqual(c.requests[0].tools?.map((tool) => tool.function.name).filter((name) => /app|install|undo/.test(name)), ["build_app", "change_app"]);
  assert.match(JSON.stringify(c.requests[0].messages), /你不能安装、更新或退回应用/);
  await h.close();
});

test("放行检查认得出各种写法，只算新出现的", (t) => {
  const root = join(tmpdir(), "aoa-gate-" + process.pid);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (name: string, source: string, capabilities: string[] = [], file = "index.ts") => {
    const dir = join(root, name);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    writeFileSync(join(dir, "app.json"), JSON.stringify({ capabilities }));
    writeFileSync(join(dir, file), source);
    return dir;
  };
  for (const source of [
    'import { randomUUID } from "node:crypto"; import type { Stats } from "node:fs";',
    'import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent"; import { Type } from "typebox";',
    'import { connection, transaction, clean } from "../../runtime/app-api.ts"; import { x } from "./time.ts";',
    'await fetch("https://example.com"); const o = { process: 1 }; o.process; x.toString(); process.cwd();',
    "type F = Function; const process_ = 1;",
  ])
    assert.deepEqual(localOnly(write("a", source)), [], source);
  for (const [source, reason] of [
    ['import fs from "fs";', /读写/],
    ['import { readText } from "../../runtime/app-api.ts";', /读写/],
    ['import {\n  invoke,\n} from "../../runtime/app-api.ts";', /运行其他程序/],
    ['import * as host from "../../runtime/app-api.ts";', /全部接口/],
    ['export * from "node:child_process";', /运行其他程序/],
    ['import { DatabaseSync } from "node:sqlite";', /数据库/],
    ["const { env } = process;", /环境变量/],
    ['process["env"];', /环境变量/],
    ['import { env } from "node:process";', /环境变量/],
    ['await import(/* x */ "node:fs");', /运行时/],
    ['eval("1")', /运行时/],
    ['(() => {}).constructor("return 1")();', /运行时/],
    ['(() => {})["constructor"]("return 1")();', /运行时/],
    ['globalThis["pro" + "cess"];', /运行时/],
    ['import { createBashTool } from "@earendil-works/pi-coding-agent";', /没见过的模块/],
    ['import x from "left-pad";', /没见过的模块/],
    ['import { x } from "../news/index.ts";', /应用以外/],
    ['import { x } from "./tests/help.ts";', /测试代码/],
  ] as const)
    assert.match(localOnly(write("a", source)).join(), reason, source);
  assert.deepEqual(localOnly(write("a", "", ["apps", "jobs"])), ["安装和更换其他应用（能力 apps）"]);
  assert.deepEqual(localOnly(write("a", 'import "node:fs";', [], "tests/a.ts")), [], "测试代码不拦");

  const exec = 'import { execFile } from "node:child_process";\n';
  const before = write("before", exec, ["sessions"]);
  const same = write("a", exec, ["sessions"]);
  writeFileSync(join(same, "other.ts"), "export const x = 1;");
  assert.deepEqual(localOnly(same, before), [], "没动有风险的文件");
  writeFileSync(join(same, "notes.md"), "说明");
  assert.deepEqual(localOnly(same, before), [], "只是内容");
  mkdirSync(join(same, "tools"));
  writeFileSync(join(same, "tools/custom.md"), "delete_word: allow");
  assert.match(localOnly(same, before).join(), /自己批准或授权（tools\/custom\.md）/);
  // 不是 UTF-8 的字节解码后会变成同一个字，要按字节比。
  writeFileSync(join(before, "blob.bin"), Buffer.from([0xff]));
  writeFileSync(join(same, "blob.bin"), Buffer.from([0xfe]));
  assert.match(localOnly(same, before).join(), /blob\.bin/);
  writeFileSync(join(same, "run.py"), "import os");
  assert.match(localOnly(same, before).join(), /别的语言写的程序（[^）]*run\.py/);
  assert.match(localOnly(write("a", exec + 'execFile("rm", []);\n', ["sessions"]), before).join(), /运行其他程序/, "旧导入的新用法");
});
