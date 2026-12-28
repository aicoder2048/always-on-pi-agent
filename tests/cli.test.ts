import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { piNotice } from "../runtime/commands.ts";

function classroom(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "aoa-just-"));
  t.after(() => rmSync(cwd, { recursive: true }));
  for (const path of [
    "justfile",
    "just",
    "apps",
    "runtime",
    "core",
    "channels",
    "services",
    "extensions",
    "package.json",
  ]) {
    cpSync(path, join(cwd, path), { recursive: true });
  }
  symlinkSync(resolve("node_modules"), join(cwd, "node_modules"));
  mkdirSync(join(cwd, "context/apps/words"), { recursive: true });
  const words = join(cwd, "context/apps/words/words.txt");
  writeFileSync(words, "hello: 你好");
  writeFileSync(join(cwd, "caffeinate"), '#!/bin/sh\nprintf "%s\\n" "$AOA_UNIT" "$@"\n', {
    mode: 0o700,
  });
  const piVersion = (version: string) =>
    writeFileSync(join(cwd, "pi"), `#!/bin/sh\necho ${version}\n`, { mode: 0o700 });
  piVersion(JSON.parse(readFileSync("package.json", "utf8")).engines.pi);
  function run(args: string[], input = "", unit = "", sessions?: string) {
    return spawnSync("just", args, {
      cwd,
      input,
      encoding: "utf8",
      env: {
        ...process.env,
        AOA_IDENTITY: "create",
        PATH: cwd + ":" + process.env.PATH,
        AOA_UNIT: unit,
        AOA_SESSIONS: sessions,
      },
    });
  }
  function just(args: string[], input = "", unit = "", sessions?: string) {
    const result = run(args, input, unit, sessions);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  return { cwd, just, run, words, piVersion };
}

test("just list 和 just words 列出可执行命令，选词表仍需确认", (t) => {
  const { just, words } = classroom(t);
  const list = just(["list"]);
  assert.equal(just([]), list);
  assert.match(list, /just main-model.*deepseek.*openai-codex/);
  assert.match(list, /just worker-model.*deepseek.*openai-codex/);
  assert.match(list, /always-on-agent/);
  assert.match(list, /aoa/);
  assert.match(list, /just aoa demo/);
  assert.doesNotMatch(list, /AOA_SESSIONS/);
  assert.doesNotMatch(list, /^\s*just (?:demo|json-demo)\b/m);
  const choices = just(["words"]);
  assert.match(choices, /just words cet4 demo/);
  for (const file of readdirSync("apps/words/data/wordlists")) {
    assert.ok(choices.includes("just words " + file.replace(/\.txt$/, "") + " [demo]"));
  }
  assert.match(just(["words", "grade3"], "n\n"), /grade3.*完整版.*\d+ 个词[\s\S]*替换/);
  assert.equal(readFileSync(words, "utf8"), "hello: 你好");
  just(["words", "cet6"], "y\n");
  assert.equal(readFileSync(words, "utf8"), readFileSync("apps/words/data/wordlists/cet6.txt", "utf8"));
  assert.match(just(["words", "cet6", "demo"], "y\n"), /cet6.*演示版.*20 个词[\s\S]*替换/);
  assert.equal(readFileSync(words, "utf8"), readFileSync("apps/words/data/demo/cet6.txt", "utf8"));
});

test("默认按天，demo 按分钟，只有后续参数传给 Pi", (t) => {
  const { just } = classroom(t);
  for (const command of ["always-on-agent", "aoa"]) {
    const start = "-i\npi\n-e\nextensions/main.ts\n--models\n\n";
    assert.ok(just([command]).startsWith("day\n" + start));
    const demo = just([command, "demo"], "", "day");
    assert.ok(demo.startsWith("minute\n" + start));
    assert.match(demo, /\n--no-tools\n/);
    for (const args of [[], ["demo"]]) {
      const output = just([command, ...args, "--model", "有 空格"]);
      assert.ok(output.endsWith("\n--model\n有 空格\n"));
    }
  }
  assert.ok(just(["aoa"], "", "minute").startsWith("minute\n"));
  assert.ok(just(["aoa", "day"], "", "minute").startsWith("day\n"));
  assert.ok(just(["aoa", "minute"], "", "day").startsWith("minute\n"));
});

test("verify-v2 默认离线，只有指定 autonomy 才进入真实规划，未知目标报错", (t) => {
  const { cwd, just, run } = classroom(t);
  writeFileSync(join(cwd, "node"), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
  const all = just(["verify-v2"]);
  assert.match(all, /^--test\n.*tests\/v2\.test\.ts/s);
  assert.equal(just(["verify-v2", "all"]), all);
  for (const target of ["autonomy", "autonomy-offline"]) {
    assert.equal(just(["verify-v2", target]), `apps/words/just/verify-autonomy.ts\n${target}\n`);
    assert.equal(just(["verify-v2", target, "rhythm"]), `apps/words/just/verify-autonomy.ts\n${target}\nrhythm\n`);
  }
  assert.notEqual(run(["verify-v2", "all", "rhythm"]).status, 0);
  const typo = run(["verify-v2", "autonom"]);
  assert.notEqual(typo.status, 0);
  assert.match(typo.stderr, /用法.*autonomy/);
  assert.equal(typo.stdout, "");
});

test("全局 pi 版本和测试过的不一致时照常启动", (t) => {
  const { just, piVersion } = classroom(t);
  const same = just(["aoa"]);
  piVersion("99.0.0");
  assert.equal(just(["aoa"]), same);
});

test("Pi 版本和测试过的不一致时，启动后提醒两个版本", () => {
  const { pi } = JSON.parse(readFileSync("package.json", "utf8")).engines;
  assert.equal(piNotice(pi), undefined);
  assert.match(piNotice("99.0.0")!, new RegExp(`当前 Pi 是 99\\.0\\.0，.*在 ${pi} 上测试过`));
});

test("主进程固定不带工具，AOA_SESSIONS=off 说明已退役，on 和空值照常启动", (t) => {
  const { cwd, just, run } = classroom(t);
  for (const sessions of [undefined, "", "on"]) {
    const flags = just(["aoa", "demo", "--model", "有 空格"], "", "", sessions).trimEnd().split("\n");
    assert.deepEqual(flags.slice(0, 5), ["minute", "-i", "pi", "-e", "extensions/main.ts"]);
    assert.deepEqual(flags.slice(-2), ["--model", "有 空格"]);
    for (const flag of ["--no-session", "--no-tools", "--no-mcp", "--no-extensions"])
      assert.ok(flags.includes(flag), flag);
    for (const flag of ["--tools", "--system-prompt"]) assert.equal(flags.includes(flag), false, flag);
  }
  for (const value of ["off", "of"]) {
    const retired = run(["aoa"], "", "", value);
    assert.notEqual(retired.status, 0);
    assert.match(retired.stderr, new RegExp(`单会话模式已退役.*AOA_SESSIONS=${value} `));
    assert.equal(retired.stdout, "");
  }
  assert.equal(existsSync(join(cwd, "context/memory.db")), false);
});

test("保存 Telegram Token 时拒绝已退役的渠道变量，不碰钥匙串", (t) => {
  const { run } = classroom(t);
  const env = process.env;
  t.after(() => {
    process.env = env;
  });
  process.env = { ...env, AOA_NEWS_CHANNELS: "/nonexistent.json" };
  delete process.env.AOA_CHANNELS;
  const result = run(["telegram-token"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /AOA_NEWS_CHANNELS 已退役.*AOA_CHANNELS/);
});

test("分别查看和切换主、子模型，切回后文件完全一致", (t) => {
  const { cwd, just } = classroom(t);
  const main = join(cwd, "core/models/main-agent.md");
  const worker = join(cwd, "apps/words/models/worker-subagent.md");
  for (const [command, path, other] of [
    ["main-model", main, worker],
    ["worker-model", worker, main],
  ]) {
    const original = readFileSync(path, "utf8");
    const untouched = readFileSync(other, "utf8");
    const current = just([command]).trim();
    const provider = current.split("/")[0];
    const next = provider === "deepseek" ? "openai-codex" : "deepseek";
    assert.equal(readFileSync(path, "utf8"), original);
    const selected = just([command, next]);
    assert.ok(selected.startsWith(next + "/"));
    assert.equal(just([command]), selected);
    assert.equal(readFileSync(other, "utf8"), untouched);
    const inode = statSync(path).ino;
    assert.equal(just([command, next]), selected);
    assert.equal(statSync(path).ino, inode);
    assert.equal(just([command, provider]).trim(), current);
    assert.equal(readFileSync(path, "utf8"), original);
  }
});

test("保留自定义模型、级别、行内注释、缩进和换行", (t) => {
  const { cwd, just } = classroom(t);
  const path = join(cwd, "core/models/main-agent.md");
  const original = "# 说明\r\n  deepseek/custom:low  # 主\r\n\t# openai-codex/team/v2:max\t# 备用  ";
  writeFileSync(path, original);
  assert.equal(just(["main-model", "openai-codex"]), "openai-codex/team/v2:max\n");
  assert.equal(
    readFileSync(path, "utf8"),
    "# 说明\r\n  # deepseek/custom:low  # 主\r\n\topenai-codex/team/v2:max\t# 备用  ",
  );
  assert.ok(just(["aoa"]).includes("--model\nopenai-codex/team/v2:max\n"));
  just(["main-model", "deepseek"]);
  assert.equal(readFileSync(path, "utf8"), original);
});

test("未知服务商、缺失、重复或无效的模型配置均不改文件", (t) => {
  const { cwd, run } = classroom(t);
  const path = join(cwd, "core/models/main-agent.md");
  const active = "deepseek/a:high";
  const preset = "openai-codex/b:medium";
  const valid = active + "\n# " + preset;
  for (const [provider, config] of [
    ["unknown", valid],
    ["$(echo openai-codex)", valid],
    ["openai-codex", active],
    ["openai-codex", valid + "\n# " + preset],
    ["openai-codex", active + "\n" + preset],
    ["openai-codex", "# " + valid],
    ["openai-codex", valid.replace("medium", "tiny")],
    ["openai-codex", valid.replace("high", "invalid")],
  ]) {
    writeFileSync(path, config);
    const result = run(["main-model", provider]);
    assert.notEqual(result.status, 0, config);
    assert.match(result.stderr, /服务商|main-agent.md/);
    assert.equal(readFileSync(path, "utf8"), config);
  }
});

test("Words 没通过启动前检查时只提示原因，照常启动，不改动数据", (t) => {
  const { words, cwd, run } = classroom(t);
  for (const file of [
    words,
    join(cwd, "apps/words/models/worker-subagent.md"),
    join(cwd, "apps/words/tools"),
  ])
    rmSync(file, { recursive: true });
  for (const file of readdirSync(join(cwd, "apps/words/prompts")))
    if (file.startsWith("worker")) rmSync(join(cwd, "apps/words/prompts", file));
  process.env.AOA_WORDS = "off";
  t.after(() => {
    delete process.env.AOA_WORDS;
  });
  const off = run(["aoa"]);
  assert.match(off.stdout, /--no-tools/);
  assert.equal(off.stderr, "");
  process.env.AOA_WORDS = "oops";
  const typo = run(["aoa"]);
  assert.notEqual(typo.status, 0);
  assert.match(typo.stderr, /AOA_WORDS.*on.*off/);
  process.env.AOA_WORDS = "on";
  const broken = run(["aoa"]);
  assert.equal(broken.status, 0, broken.stderr);
  assert.equal(broken.stdout, off.stdout);
  assert.equal(broken.stderr, "");
  assert.match(checkWords(cwd), /words\.txt/);
  assert.deepEqual(readdirSync(join(cwd, "context/apps/words")), []);
});

/** 照宿主启动时那样检查 Words，返回报错。 */
function checkWords(cwd: string) {
  const code = 'import { loadApp } from "./runtime/registry.ts"; import { checkApp } from "./runtime/capabilities.ts"; checkApp(await loadApp("words"));';
  const { status, stderr } = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd, encoding: "utf8" });
  assert.equal(status, 1);
  return stderr;
}

test("just aoa 保留登记表的停用选择，不强制启用 Words", (t) => {
  const { cwd, run } = classroom(t);
  const file = join(cwd, "apps/installed.json");
  const entries = JSON.parse(readFileSync(file, "utf8"));
  entries.find((app: { id: string }) => app.id === "words").enabled = false;
  writeFileSync(file, JSON.stringify(entries));
  rmSync(join(cwd, "apps/words/models"), { recursive: true });
  const env = process.env;
  t.after(() => {
    process.env = env;
  });
  process.env = { ...env };
  delete process.env.AOA_WORDS;
  const { status, stdout, stderr } = run(["aoa"]);
  assert.equal(status, 0);
  assert.match(stdout, /extensions\/main.ts/);
  assert.equal(stderr, "");
  process.env.AOA_WORDS = "on";
  assert.equal(run(["aoa"]).stderr, "");
  assert.match(checkWords(cwd), /worker-subagent/);
});

function appChoices(t: TestContext) {
  const { cwd, run } = classroom(t);
  const env = process.env;
  t.after(() => {
    process.env = env;
  });
  process.env = { ...env };
  delete process.env.AOA_WORDS;
  delete process.env.AOA_NEWS;
  writeFileSync(
    join(cwd, "caffeinate"),
    '#!/bin/sh\nprintf "words=%s news=%s\\n" "${AOA_WORDS-默认}" "${AOA_NEWS-默认}"\n',
    { mode: 0o700 },
  );
  const ok = (args: string[]) => {
    const result = run(args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  return { cwd, run, ok, file: join(cwd, "context/apps.json") };
}

test("just apps 增减应用后，just aoa 按保存的选择启动", (t) => {
  const { cwd, ok, file } = appChoices(t);
  const manifest = readFileSync(join(cwd, "apps/installed.json"), "utf8");
  assert.equal(ok(["aoa"]), "words=默认 news=默认");
  assert.match(ok(["apps", "list"]), /^words +启用\nnews +启用(\n|$)/);
  assert.equal(ok(["apps"]), ok(["apps", "list"]));
  assert.equal(existsSync(file), false);

  assert.match(ok(["apps", "remove", "news", "words"]), /words +停用\nnews +停用/);
  assert.equal(ok(["aoa"]), "words=off news=off");
  assert.equal(ok(["aoa", "demo"]), "words=off news=off");

  ok(["apps", "add", "news"]);
  ok(["apps", "add", "news"]);
  assert.equal(ok(["aoa"]), "words=off news=默认");
  ok(["apps", "add", "words"]);
  assert.equal(ok(["aoa"]), "words=默认 news=默认");
  assert.equal(readFileSync(join(cwd, "apps/installed.json"), "utf8"), manifest);
});

test("环境变量临时覆盖保存的选择", (t) => {
  const { ok } = appChoices(t);
  ok(["apps", "remove", "words", "news"]);
  process.env.AOA_WORDS = "on";
  assert.equal(ok(["aoa"]), "words=on news=off");
  assert.match(ok(["apps"]), /words +停用.*AOA_WORDS=on/);
  delete process.env.AOA_WORDS;
  ok(["apps", "add", "words", "news"]);
  assert.equal(ok(["aoa"]), "words=默认 news=默认");
});

test("清单默认停用的应用，添加后随 just aoa 启用", (t) => {
  const { cwd, ok } = appChoices(t);
  const manifest = join(cwd, "apps/installed.json");
  const entries = JSON.parse(readFileSync(manifest, "utf8"));
  entries.find((app: { id: string }) => app.id === "news").enabled = false;
  writeFileSync(manifest, JSON.stringify(entries));
  ok(["apps", "add", "news"]);
  assert.equal(ok(["aoa"]), "words=默认 news=on");
});

test("just apps 拒绝未登记、未安装的应用和错误用法，不改动配置", (t) => {
  const { cwd, run, ok, file } = appChoices(t);
  ok(["apps", "remove", "words"]);
  const saved = readFileSync(file, "utf8");
  rmSync(join(cwd, "apps/news"), { recursive: true });
  for (const [args, message] of [
    [["remove", "news", "nope"], /nope.*words.*news/],
    [["add", "news"], /news.*没有安装/],
    [["add"], /用法/],
    [["enable", "news"], /用法/],
    [["list", "news"], /用法/],
  ] as const) {
    const result = run(["apps", ...args]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, message);
    assert.equal(readFileSync(file, "utf8"), saved);
  }
});

test("应用选择文件损坏时，just aoa 停止启动并指出文件", (t) => {
  const { run, file } = appChoices(t);
  for (const text of ["{", "[]", "null", '{"words":"off"}']) {
    writeFileSync(file, text);
    const result = run(["aoa"]);
    assert.notEqual(result.status, 0, text);
    assert.match(result.stderr, /context\/apps\.json/);
    assert.doesNotMatch(result.stdout, /words=/);
  }
});

test("just aoa demo 默认关闭 Telegram，显式 AOA_TELEGRAM=on 可覆盖，正常 just aoa 不强行关闭", (t) => {
  const { cwd } = classroom(t);
  writeFileSync(
    join(cwd, "caffeinate"),
    '#!/bin/sh\nprintf "unit=%s tg=%s\\n" "$AOA_UNIT" "${AOA_TELEGRAM-<unset>}"\n',
    { mode: 0o700 },
  );
  const runAoA = (args: string[], extra: NodeJS.ProcessEnv = {}) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      AOA_IDENTITY: "create",
      PATH: cwd + ":" + process.env.PATH,
      ...extra,
    };
    if (!("AOA_TELEGRAM" in extra)) delete env.AOA_TELEGRAM;
    const result = spawnSync("just", args, { cwd, encoding: "utf8", env });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  assert.equal(runAoA(["aoa"]), "unit=day tg=<unset>");
  assert.equal(runAoA(["aoa", "demo"]), "unit=minute tg=off");
  assert.equal(runAoA(["aoa", "demo"], { AOA_TELEGRAM: "on" }), "unit=minute tg=on");
  assert.equal(runAoA(["aoa"], { AOA_TELEGRAM: "off" }), "unit=day tg=off");
});
