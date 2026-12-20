import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

function classroom(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "aoa-just-"));
  t.after(() => rmSync(cwd, { recursive: true }));
  for (const path of ["justfile", "just", "data", "models", "prompts", "tools", "extensions"]) {
    cpSync(path, join(cwd, path), { recursive: true });
  }
  mkdirSync(join(cwd, "context"));
  const words = join(cwd, "context/words.txt");
  writeFileSync(words, "hello: 你好");
  writeFileSync(join(cwd, "caffeinate"), '#!/bin/sh\nprintf "%s\\n" "$AOA_UNIT" "$@"\n', { mode: 0o700 });
  function just(args: string[], input = "", unit = "") {
    const result = spawnSync("just", args, {
      cwd,
      input,
      encoding: "utf8",
      env: { ...process.env, PATH: cwd + ":" + process.env.PATH, AOA_UNIT: unit },
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  return { just, words };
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
    assert.ok(just([command]).startsWith("day\n-i\nnode\njust/pi.ts\n"));
    const demo = just([command, "demo"], "", "day");
    assert.ok(demo.startsWith("minute\n-i\nnode\njust/pi.ts\n"));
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
