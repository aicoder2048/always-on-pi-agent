import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { installGoals } from "../../../core/goals.ts";
import { openDb } from "../../../runtime/db.ts";
import { enqueueNews } from "../database/schema.ts";
import { startNews } from "../database/start.ts";
import { createDelivery } from "../delivery.ts";
import type { Provider } from "../types.ts";

test("普通启动只为新简报生成晓晓语音，离线和显式关闭时禁用合成", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "news-voice-"));
  const cwd = process.cwd();
  const env = process.env;
  cpSync("apps/news/config.json", join(dir, "apps/news/config.json"));
  process.chdir(dir);
  process.env = { PATH: dir };
  const db = openDb(":memory:");
  t.after(() => {
    db.close();
    process.env = env;
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  });
  installGoals(db, "bird");
  writeFileSync(
    join(dir, "uvx"),
    `#!/bin/sh
[ "$1" = edge-tts ] && [ "$2" = --voice ] || exit 1
echo "$3" >> "$PATH/voices"
printf '%01024d' 1 > "$7"
printf '1\\n00:00:00,000 --> 00:00:01,250\\n简报\\n' > "$9"
`,
    { mode: 0o700 },
  );

  const models = {} as ModelRegistry;
  const runtime = startNews(db, "test", undefined, models);
  t.mock.method(runtime.news, "canNarrate", () => true);
  const add = () => {
    const job = enqueueNews(db, "简报", "test", null, null);
    db.prepare(
      "INSERT INTO news_reports(job_id, summary, body, sources) VALUES(?, '摘要', '正文', '[]')",
    ).run(job);
  };
  add();
  const delivery = runtime.connect(false);
  add();
  delivery.poll();
  const page = (id: number) => readFileSync(`context/apps/news/reports/${id}.html`, "utf8");
  const pending = page(2);
  await delivery.idle();
  assert.match(delivery.status(), /Edge 语音 zh-CN-XiaoxiaoNeural/);
  assert.match(pending, /合成中/);
  assert.doesNotMatch(pending, /speechSynthesis/);
  assert.match(page(1), /浏览器朗读/);
  assert.match(page(2), /Edge · 晓晓/);
  assert.match(page(2), /src="audio\/2.mp3"/);
  assert.equal(readFileSync("voices", "utf8"), "zh-CN-XiaoxiaoNeural\n");
  const audio = "context/apps/news/reports/audio";
  assert.equal(existsSync(join(audio, "1.mp3")), false);
  assert.ok(existsSync(join(audio, "2.mp3")));
  await delivery.close();

  for (const flag of ["off", "invalid", ""]) {
    process.env.AOA_NEWS_TTS = flag;
    const disabled = runtime.connect(false);
    assert.match(disabled.status(), /浏览器朗读/);
    if (flag === "off") {
      add();
      disabled.poll();
      assert.match(page(2), /Edge · 晓晓/);
      assert.match(page(3), /浏览器朗读/);
    }
    await disabled.close();
  }
  delete process.env.AOA_NEWS_TTS;
  const resumed = runtime.connect(false);
  add();
  resumed.poll();
  await resumed.idle();
  assert.equal(existsSync(join(audio, "3.mp3")), false);
  assert.ok(existsSync(join(audio, "4.mp3")));
  await resumed.close();
  const local = "context/apps/news/config.json";
  writeFileSync(local, JSON.stringify({ tts: { voice: "zh-CN-YunxiNeural" } }));
  const changed = runtime.connect(false);
  assert.match(changed.status(), /zh-CN-YunxiNeural/);
  add();
  changed.poll();
  await changed.idle();
  assert.match(page(4), /Edge · 晓晓/);
  assert.match(page(5), /Edge · zh-CN-YunxiNeural/);
  assert.equal(readFileSync("voices", "utf8").trim().split("\n").length, 3);
  await changed.close();
  writeFileSync(local, JSON.stringify({ tts: { engine: "exec" } }));
  const invalid = runtime.connect(false);
  assert.match(invalid.error(), /config.json/);
  assert.match(invalid.status(), /浏览器朗读/);
  await invalid.close();
  writeFileSync(local, JSON.stringify({ tts: { enabled: false } }));
  const disabledByFile = runtime.connect(false);
  assert.match(disabledByFile.status(), /浏览器朗读/);
  await disabledByFile.close();
  process.env.AOA_NEWS_TTS = "on";
  process.env.AOA_NEWS_VOICE = "zh-CN-YunyangNeural";
  const forced = runtime.connect(false);
  assert.match(forced.status(), /zh-CN-YunyangNeural/);
  await forced.close();
  const injected: Provider = {
    name: "mock",
    model: "stub",
    search: async () => [],
    pick: async () => ({ kind: "wait", reason: "test" }),
    write: async () => ({ kind: "quiet", reason: "test" }),
  };
  const offline = startNews(db, "test", injected, models);
  for (const disabled of [
    runtime.connect(true),
    offline.connect(false),
    createDelivery(db, runtime.news, { AOA_NEWS_TTS: "off" }),
  ]) {
    assert.match(disabled.status(), /浏览器朗读/);
    await disabled.close();
  }
  await runtime.news.close();
  await offline.news.close();
});
