import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

function classroom(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "aoa-just-"));
  t.after(() => rmSync(cwd, { recursive: true }));
  for (const path of ["justfile", "just", "data/wordlists", "models", "prompts", "tools", "extensions"]) {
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
  assert.doesNotMatch(list, /demo/);
  const choices = just(["words"]);
  for (const level of ["grade3", "grade7", "cet4", "cet6"]) {
    assert.ok(choices.includes("just words " + level));
  }
  just(["words", "grade3"], "n\n");
  assert.equal(readFileSync(words, "utf8"), "hello: 你好");
  just(["words", "cet6"], "y\n");
  assert.equal(readFileSync(words, "utf8"), readFileSync("data/wordlists/cet6.txt", "utf8"));
});

test("启动默认按分钟，可切换按天，Pi 参数按原样传递", (t) => {
  const { just } = classroom(t);
  for (const command of ["always-on-agent", "aoa"]) {
    assert.ok(just([command]).startsWith("minute\n-i\npi\n"));
    const day = just([command, "day", "--model", "有 空格"]);
    assert.ok(day.startsWith("day\n-i\npi\n"));
    assert.ok(day.endsWith("extensions/main.ts\n--model\n有 空格\n"));
  }
  assert.ok(just(["aoa"], "", "day").startsWith("day\n"));
  assert.ok(just(["aoa", "minute"], "", "day").startsWith("minute\n"));
});
