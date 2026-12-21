import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

function classroom(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "aoa-just-"));
  t.after(() => rmSync(cwd, { recursive: true }));
  for (const path of [
    "justfile",
    "just",
    "data",
    "models",
    "prompts",
    "tools",
    "extensions",
    "package.json",
  ]) {
    cpSync(path, join(cwd, path), { recursive: true });
  }
  mkdirSync(join(cwd, "context"));
  const words = join(cwd, "context/words.txt");
  writeFileSync(words, "hello: 你好");
  writeFileSync(join(cwd, "caffeinate"), '#!/bin/sh\nprintf "%s\\n" "$AOA_UNIT" "$@"\n', { mode: 0o700 });
  const piVersion = (version: string) =>
    writeFileSync(join(cwd, "pi"), `#!/bin/sh\necho ${version}\n`, { mode: 0o700 });
  piVersion("1.10.0");
  function run(args: string[], input = "", unit = "", sessions = "") {
    return spawnSync("just", args, {
      cwd,
      input,
      encoding: "utf8",
      env: { ...process.env, PATH: cwd + ":" + process.env.PATH, AOA_UNIT: unit, AOA_SESSIONS: sessions },
    });
  }
  function just(args: string[], input = "", unit = "") {
    const result = run(args, input, unit);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  return { just, run, words, piVersion };
}

test("just list 和 just words 列出可执行命令，选词表仍需确认", (t) => {
  const { just, words } = classroom(t);
  const list = just(["list"]);
  assert.match(list, /always-on-agent/);
  assert.match(list, /aoa/);
  assert.match(list, /just aoa demo/);
  assert.doesNotMatch(list, /^\s*just (?:demo|json-demo)\b/m);
  const choices = just(["words"]);
  assert.match(choices, /just words cet4 demo/);
  for (const file of readdirSync("data/wordlists")) {
    assert.ok(choices.includes("just words " + file.replace(/\.txt$/, "") + " [demo]"));
  }
  assert.match(just(["words", "grade3"], "n\n"), /grade3.*完整版.*\d+ 个词[\s\S]*替换/);
  assert.equal(readFileSync(words, "utf8"), "hello: 你好");
  just(["words", "cet6"], "y\n");
  assert.equal(readFileSync(words, "utf8"), readFileSync("data/wordlists/cet6.txt", "utf8"));
  assert.match(just(["words", "cet6", "demo"], "y\n"), /cet6.*演示版.*20 个词[\s\S]*替换/);
  assert.equal(readFileSync(words, "utf8"), readFileSync("data/demo/cet6.txt", "utf8"));
});

test("默认按天，demo 按分钟，只有后续参数传给 Pi", (t) => {
  const { just } = classroom(t);
  for (const command of ["always-on-agent", "aoa"]) {
    const start =
      "-i\npi\n-e\nextensions/main.ts\n--models\n\n--system-prompt\nprompts/main-agent.system.md\n";
    assert.ok(just([command]).startsWith("day\n" + start));
    const demo = just([command, "demo"], "", "day");
    assert.ok(demo.startsWith("minute\n" + start));
    assert.ok(demo.endsWith("--tools\nenqueue_task\n"));
    for (const args of [[], ["demo"]]) {
      const output = just([command, ...args, "--model", "有 空格"]);
      assert.ok(output.endsWith("enqueue_task\n--model\n有 空格\n"));
    }
  }
  assert.ok(just(["aoa"], "", "minute").startsWith("minute\n"));
  assert.ok(just(["aoa", "day"], "", "minute").startsWith("day\n"));
  assert.ok(just(["aoa", "minute"], "", "day").startsWith("minute\n"));
});

test("全局 pi 版本和 package.json 不一致时拒绝启动", (t) => {
  const { run, piVersion } = classroom(t);
  piVersion("1.9.0");
  const result = run(["aoa"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /全局 pi 是 1\.9\.0，本课需要 1\.10\.0/);
  assert.equal(result.stdout, "");
});

test("多会话保留常驻 Pi，只由 SDK 接管工具和系统提示词", (t) => {
  const { run } = classroom(t);
  for (const args of [[], ["demo"]]) {
    const result = run(["aoa", ...args, "--model", "有 空格"], "", "", "on");
    assert.equal(result.status, 0, result.stderr);
    const flags = result.stdout.trimEnd().split("\n");
    assert.deepEqual(flags.slice(0, 5), [
      args.length ? "minute" : "day",
      "-i",
      "pi",
      "-e",
      "extensions/main.ts",
    ]);
    assert.deepEqual(flags.slice(-2), ["--model", "有 空格"]);
    for (const flag of ["--no-tools", "--no-session", "--no-mcp", "--no-extensions"])
      assert.ok(flags.includes(flag), flag);
    for (const flag of ["--tools", "enqueue_task", "--system-prompt"]) assert.ok(!flags.includes(flag), flag);
  }
});
