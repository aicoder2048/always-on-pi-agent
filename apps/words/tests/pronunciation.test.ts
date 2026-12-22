import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pronounce } from "../pronunciation.ts";

function studio(t: TestContext) {
  const cwd = process.cwd();
  const path = process.env.PATH;
  const dir = mkdtempSync(join(tmpdir(), "aoa-voice-"));
  process.chdir(dir);
  process.env.PATH = dir;
  t.after(() => {
    process.chdir(cwd);
    process.env.PATH = path;
    rmSync(dir, { recursive: true });
  });
  mkdirSync("context/apps/words/audio", { recursive: true });
  const fake = (name: string, script: string) =>
    writeFileSync(name, "#!/bin/sh\n" + script + "\n", { mode: 0o700 });
  fake("edge-tts", 'printf "%s\\n" "$@" >> args; printf audio');
  fake("afplay", '/bin/cat "$1" >> played');
  return { fake, cache: () => readdirSync("context/apps/words/audio") };
}

test("Edge TTS 只接收词头，短语作为单个参数，第二次播放命中缓存", async (t) => {
  const { cache } = studio(t);
  const word = "-ice cream $(echo surprise)";
  let plays = 0;
  for (let i = 0; i < 2; i++) await pronounce(word, t.signal, () => plays++);
  assert.equal(readFileSync("args", "utf8"), `--voice\nen-US-JennyNeural\n--text=${word}\n`);
  assert.equal(readFileSync("played", "utf8"), "audioaudio");
  assert.equal(plays, 2);
  assert.equal(cache().length, 1);
  assert.match(cache()[0], /^[a-f0-9]{64}\.mp3$/);
});

test("同一个词并发朗读只留下一个完整缓存", async (t) => {
  const { cache } = studio(t);
  await Promise.all([1, 2].map(() => pronounce("apple", t.signal, () => {})));
  assert.equal(cache().length, 1);
  assert.equal(readFileSync("context/apps/words/audio/" + cache()[0], "utf8"), "audio");
});

test("合成空音频、失败或缺少 edge-tts 时不播放、不缓存", async (t) => {
  const { fake, cache } = studio(t);
  let plays = 0;
  for (const script of ["exit 0", "printf partial; exit 1"]) {
    fake("edge-tts", script);
    await assert.rejects(
      pronounce("apple", t.signal, () => plays++),
      /Edge TTS/,
    );
  }
  rmSync("edge-tts");
  await assert.rejects(
    pronounce("apple", t.signal, () => plays++),
    /uv tool install edge-tts/,
  );
  assert.equal(plays, 0);
  assert.deepEqual(cache(), []);
});

test("中途取消朗读会中断播放器且清理临时文件", async (t) => {
  const { fake, cache } = studio(t);
  fake("afplay", "exec /bin/sleep 30");
  const controller = new AbortController();
  await assert.rejects(
    pronounce("library", controller.signal, () => setTimeout(() => controller.abort(), 30)),
    { name: "AbortError" },
  );
  assert.deepEqual(cache(), []);
});

test("播放失败时提示音频问题且不缓存无效内容", async (t) => {
  const { fake, cache } = studio(t);
  fake("afplay", "exit 1");
  await assert.rejects(
    pronounce("apple", t.signal, () => {}),
    /播放失败/,
  );
  assert.deepEqual(cache(), []);
});
