import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { loadTts } from "../config.ts";
import { loadRetrieval } from "../retrieval.ts";
import { readSettings, saveSettings } from "../settings.ts";

const defaults = "apps/news/config.json";
const local = "context/apps/news/config.json";
const config = {
  engine: "last30days",
  sources: ["hn", "devto", "v2ex", "juejin"],
  agentReach: false,
  tts: { enabled: true, engine: "edge-tts", voice: "zh-CN-XiaoxiaoNeural", newOnly: true },
};
const envKeys = ["AOA_NEWS_SOURCE", "AOA_NEWS_TTS", "AOA_NEWS_VOICE", "AOA_NEWS_TTS_BACKFILL"];
const put = (path: string, data: unknown) => writeFileSync(path, JSON.stringify(data));
const get = (path: string) => JSON.parse(readFileSync(path, "utf8"));

function workspace(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "news-settings-"));
  const cwd = process.cwd();
  const env = process.env;
  t.after(() => {
    process.chdir(cwd);
    process.env = env;
    rmSync(dir, { recursive: true, force: true });
  });
  process.chdir(dir);
  process.env = { ...env };
  for (const key of envKeys) delete process.env[key];
  mkdirSync("apps/news", { recursive: true });
  put(defaults, config);
}

function settings() {
  const value = readSettings();
  if ("error" in value) assert.fail(value.error);
  return value;
}

function form() {
  const { revision, engine, sources, agentReach, enabled, voice } = settings();
  return { revision, engine, sources, agentReach, enabled, voice };
}

test("网页保存创建局部覆盖，运行时重启加载新值，默认值继续继承", (t) => {
  workspace(t);
  const before = settings();
  assert.deepEqual(before, {
    revision: before.revision,
    engine: config.engine,
    sources: config.sources,
    agentReach: config.agentReach,
    enabled: config.tts.enabled,
    voice: config.tts.voice,
    newOnly: true,
    overrides: [],
  });
  const defaultsBefore = readFileSync(defaults, "utf8");
  assert.match(saveSettings({ ...form(), engine: "native", sources: ["hn"], enabled: false }), /重启/);
  assert.equal(readFileSync(defaults, "utf8"), defaultsBefore);
  assert.deepEqual(get(local), { engine: "native", sources: ["hn"], tts: { enabled: false } });
  assert.notEqual(settings().revision, before.revision);
  assert.deepEqual(loadRetrieval(), { engine: "native", sources: ["hn"], agentReach: false });
  assert.deepEqual(loadTts({}), { ...config.tts, enabled: false });
  put(defaults, { ...config, agentReach: true, tts: { ...config.tts, voice: "zh-CN-YunxiNeural" } });
  assert.equal(settings().agentReach, true);
  assert.equal(settings().voice, "zh-CN-YunxiNeural");
  assert.deepEqual(readdirSync("context/apps/news"), ["config.json"]);
});

test("网页读写保留旧的局部覆盖及历史补录设置，环境变量只显示名称", (t) => {
  workspace(t);
  mkdirSync("context/apps/news", { recursive: true });
  put(local, { engine: "native", tts: { engine: "edge-tts", newOnly: false } });
  const stored = settings();
  process.env.AOA_NEWS_SOURCE = "private-source";
  process.env.AOA_NEWS_TTS = "off";
  process.env.AOA_NEWS_VOICE = "private-voice";
  process.env.AOA_NEWS_TTS_BACKFILL = "off";
  const current = settings();
  assert.equal(current.revision, stored.revision);
  assert.deepEqual(current.overrides.slice().sort(), envKeys.slice().sort());
  assert.deepEqual({ ...current, overrides: [] }, stored);
  assert.doesNotMatch(JSON.stringify(current), /private/);
  const result = saveSettings({ ...form(), voice: "zh-CN-YunxiNeural" });
  assert.match(result, /重启/);
  assert.match(result, /AOA_NEWS_SOURCE/);
  assert.match(result, /环境变量/);
  assert.doesNotMatch(result, /private/);
  assert.deepEqual(get(local), {
    engine: "native",
    tts: { engine: "edge-tts", newOnly: false, voice: "zh-CN-YunxiNeural" },
  });
  assert.equal(settings().newOnly, false);
});

test("两种文件版本变化都拒绝旧表单，配置不能被非法参数覆盖", (t) => {
  workspace(t);
  const old = form();
  writeFileSync(defaults, readFileSync(defaults, "utf8") + "\n");
  assert.throws(() => saveSettings(old), /刷新/);
  assert.equal(existsSync(local), false);
  const fresh = form();
  saveSettings({ ...fresh, enabled: false });
  assert.throws(() => saveSettings({ ...fresh, voice: "zh-CN-YunxiNeural" }), /刷新/);
  const before = readFileSync(local, "utf8");
  const valid = form();
  for (const patch of [
    { revision: undefined },
    { engine: "shell" },
    { sources: [] },
    { sources: ["hn,devto"] },
    { sources: ["unknown"] },
    { agentReach: "true" },
    { enabled: 1 },
    { voice: "private-invalid" },
    { newOnly: false },
    { tts: { newOnly: false } },
    { token: "private" },
  ]) {
    assert.throws(() => saveSettings({ ...valid, ...patch }), (error: Error) => !error.message.includes("private"));
    assert.equal(readFileSync(local, "utf8"), before);
  }
  for (const key of Object.keys(valid)) {
    const missing: Record<string, unknown> = { ...valid };
    delete missing[key];
    assert.throws(() => saveSettings(missing));
    assert.equal(readFileSync(local, "utf8"), before);
  }
  assert.equal(settings().newOnly, true);
});

test("缺失或无效配置可安全读取错误，网页不能破坏文件", (t) => {
  workspace(t);
  const valid = form();
  rmSync(defaults);
  assert.match((readSettings() as { error: string }).error, /config.json/);
  assert.throws(() => saveSettings(valid));
  assert.equal(existsSync(local), false);
  put(defaults, config);
  mkdirSync("context/apps/news", { recursive: true });
  for (const body of ["{private", JSON.stringify({ tts: { voice: "private-invalid" } }), JSON.stringify({ token: "private" })]) {
    writeFileSync(local, body);
    const state = readSettings();
    assert.ok("error" in state);
    assert.doesNotMatch(state.error, /private/);
    assert.throws(() => saveSettings(valid));
    assert.equal(readFileSync(local, "utf8"), body);
  }
});
