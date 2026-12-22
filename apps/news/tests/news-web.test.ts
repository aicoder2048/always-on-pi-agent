import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openDb } from "../../../runtime/db.ts";
import { webActions } from "../../../runtime/web-actions.ts";
import { installGoals, goalsCommand } from "../../../core/goals.ts";
import { createNews } from "../engine.ts";
import { createDelivery } from "../delivery.ts";
import { newsWeb } from "../database/web.ts";
import { timerSummary } from "../database/panel.ts";
import { setNewsClock } from "../clock.ts";
import type { Source } from "../types.ts";

const material: Source = {
  id: "S1",
  title: "新实验",
  url: "https://example.org/experiment",
  origin: "https://example.org",
  published: null,
  excerpt: "十次成功九次。",
  fingerprint: "a",
  fetched: 1,
};

test("网页管理兴趣、一次委托、进度、报告和受限时段使用同一 News 引擎", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "news-web-"));
  const cwd = process.cwd();
  process.chdir(dir);
  mkdirSync("context");
  const db = openDb("context/memory.db");
  let now = new Date(2026, 11, 21, 8).getTime();
  setNewsClock(db, () => now);
  installGoals(db, "bird");
  const goal = (args: string) => goalsCommand(db, args, async () => "", false);
  await goal("new 跟踪机器人");
  let searches = 0,
    release: (() => void) | undefined;
  const news = createNews(db, "test", {
    name: "mock",
    model: "stub",
    async search(r) {
      searches++;
      if (r.topic === "挂起") await new Promise<void>((resolve) => (release = resolve));
      return r.topic === "无进展" || r.pick ? [] : [material];
    },
    async pick() {
      return { kind: "new", question: "成功率？", why: "有数据", needed: "实验", leads: ["S1"] };
    },
    async write() {
      return {
        kind: "report",
        summary: "十次成功九次。",
        changes: "首次发现",
        sources: ["S1"],
        followUp: { question: "不同光照？", needed: "新实验", earliest: "2027-01-01" },
      };
    },
  });
  const delivery = createDelivery(db, news, { AOA_NEWS_TTS: "off" });
  const app = newsWeb(db, news, delivery.archive);
  t.after(async () => {
    release?.();
    await news.close();
    await delivery.close();
    db.close();
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  });
  let n = 0;
  const receipts = webActions(db);
  const action = (
    action: string,
    objectId: string,
    args: Record<string, unknown> = {},
    requestId = String(++n),
  ) => receipts.apply("news", app, { action, objectId, args, requestId });
  const snapshot = () =>
    JSON.parse(JSON.stringify(app.snapshot())) as {
      active: number;
      unread: number;
      interests: { id: number; state: string }[];
      nextInterest: { id: number; name: string } | null;
      runs: { job_id: number; topic: string; outcome: string | null; stage: string | null; reason: string }[];
      reports: { id: number; title: string; hasAudio: boolean }[];
      grants: { id: number; state: string; due: number }[];
      schedules: { id: number; rule: string; due: number }[];
      suggestions: { id: number; question: string; state: string }[];
    };
  const tick = async (hours = 0) => {
    now += hours * 3600000;
    news.poll();
    await news.idle();
    delivery.poll();
    await delivery.idle();
  };
  assert.match(app.page, /aoa\.watch/);
  assert.match(app.page, /<\/head>/);
  assert.match(app.page, /<script>/);
  assert.match(app.page, /id="notice"/);
  assert.doesNotMatch(app.page, /\son[a-z]+=/i);
  assert.equal(snapshot().nextInterest, null);
  assert.equal(timerSummary(db), "运行 0 · 暂停 0");
  assert.match(action("interest-add", "new", { topic: "机器人" }), /兴趣 1/);
  assert.doesNotMatch(action("interest-add", "new", { topic: "机器人" }), /\/(?:interest|timer)\b/);
  assert.equal(searches, 0);
  assert.equal(snapshot().interests[0].state, "active");
  assert.throws(() => action("grant", "1", { rule: "G1 7 3 1 flex" }), /TUI/);
  assert.throws(() => action("revoke", "1"), /TUI/);
  assert.throws(() => action("resolve", "1"), /TUI/);
  assert.throws(() => action("research-interest", "1", { topic: "机器人", source: "other" }), /数据源已变更/);
  const args = { topic: "机器人", source: "mock" };
  const receipt = action("research-interest", "1", args, "same");
  assert.match(receipt, /#1/);
  assert.equal(action("research-interest", "1", args, "same"), receipt);
  assert.equal(snapshot().active, 1);
  await tick();
  assert.equal(snapshot().runs[0].outcome, "report");
  assert.doesNotMatch(JSON.stringify(snapshot().runs), /十次成功九次/);
  assert.match(String(app.read("research", "1")), /模型选题依据 · 有数据 · S1/);
  assert.match(String(app.read("research", "1")), /原始出处 https:\/\/example.org · 指纹 a\n十次成功九次/);
  assert.equal(app.read("research", "999"), "没有这项 News 任务。");
  assert.equal(app.read("export", "1"), undefined);
  assert.throws(() => app.read("research", "invalid"), /编号无效/);
  assert.equal(snapshot().reports[0].id, 1);
  assert.equal(snapshot().reports[0].title, "成功率？");
  assert.equal(snapshot().reports[0].hasAudio, false);
  const detail = app.read("report", "1") as {
    id: number;
    title: string;
    summary: string;
    citations: { id: string; url: string | null }[];
    blocks: { k: number; text: string }[];
    audio: { src: string; cues: number[][]; voice: string | null } | null;
  };
  assert.equal(detail.id, 1);
  assert.equal(detail.title, "成功率？");
  assert.equal(detail.summary, "十次成功九次。");
  assert.equal(detail.citations.length, 1);
  assert.equal(detail.citations[0].url, "https://example.org/experiment");
  assert.equal(detail.audio, null);
  assert.ok(detail.blocks.length > 0);
  assert.deepEqual(app.read("report", "999"), { error: "没有这份简报。" });
  assert.throws(() => app.read("report", "invalid"), /编号无效/);
  mkdirSync(join(app.archive!.directory, "audio"), { recursive: true });
  writeFileSync(join(app.archive!.directory, "audio", "1.mp3"), "0".repeat(1024));
  writeFileSync(
    join(app.archive!.directory, "audio", "1.srt"),
    "1\n00:00:00,000 --> 00:00:01,500\n成功率\n",
  );
  assert.equal(snapshot().reports[0].hasAudio, true);
  const withAudio = app.read("report", "1") as {
    audio: { src: string; cues: number[][]; voice: string | null } | null;
  };
  assert.equal(withAudio.audio?.src, "archive/audio/1.mp3");
  assert.deepEqual(withAudio.audio?.cues, [[0, 1.5, 0]]);
  assert.equal(snapshot().unread, 1);
  assert.ok(app.archive?.published("/1.html"));
  assert.match(readFileSync(join(app.archive!.directory, "1.html"), "utf8"), /十次成功九次/);
  assert.match(action("report-export", "1"), /1\.md$/);
  assert.match(readFileSync("context/apps/news/reports/1.md", "utf8"), /十次成功九次/);
  assert.throws(() => action("report-export", "2"), /没有这份/);
  const q = snapshot().suggestions.find((q) => q.state === "suggested")!;
  action("research-follow", String(q.id), { topic: q.question, source: "mock" });
  await tick();
  assert.equal(snapshot().unread, 2);
  assert.equal(snapshot().reports.length, 2);
  action("research-topic", "new", { topic: "无进展", source: "mock" });
  await tick();
  assert.equal(snapshot().runs[0].outcome, "quiet");
  assert.match(snapshot().runs[0].reason, /没有返回材料/);
  action("research-topic", "new", { topic: "挂起", source: "mock" });
  news.poll();
  assert.equal(snapshot().runs[0].stage, "search");
  action("research-stop", String(snapshot().runs[0].job_id));
  release!();
  await news.idle();
  assert.equal(snapshot().runs[0].outcome, "cancelled");
  assert.equal(snapshot().reports.length, 2);
  assert.throws(() => action("schedule-add", "1", { rule: "every 1h" }), /TUI/);
  assert.match(news.command("news", "grant G1 7 1 1 flex"), /N1/);
  action("schedule-add", "1", { rule: "every 1h" });
  assert.equal(
    timerSummary(db),
    `运行 1 · 暂停 0 · 下次 ${new Date(now + 3600000).toLocaleString("zh-CN")}`,
  );
  action("schedule-edit", "1", { rule: "every 2h", previousRule: "every 1h" });
  assert.equal(snapshot().schedules[0].due, now + 7200000);
  assert.throws(() => action("schedule-edit", "1", { rule: "every 1h", previousRule: "every 1h" }), /刷新/);
  action("schedule-pause", "1");
  assert.equal(timerSummary(db), "运行 0 · 暂停 1");
  const before = searches;
  await goal("pause G1");
  assert.throws(() => action("schedule-resume", "1"), /TUI/);
  await tick(3);
  assert.equal(searches, before);
  await goal("resume G1");
  action("schedule-resume", "1");
  await tick(2);
  assert.equal(snapshot().grants[0].state, "轮数用尽");
  assert.equal(timerSummary(db), "运行 0 · 暂停 0");
  assert.throws(() => action("schedule-add", "1", { rule: "every 1h" }), /轮数用尽/);
  assert.throws(
    () => action("schedule-edit", "1", { rule: "every 1h", previousRule: "every 2h" }),
    /轮数用尽/,
  );
  const exhausted = searches;
  await tick(3);
  assert.equal(searches, exhausted);
  news.command("news", "revoke G1");
  news.command("news", "grant G1 7 2 1 flex");
  assert.throws(() => action("schedule-add", "1", { rule: "every 1h" }), /已撤回/);
  assert.throws(() => action("schedule-resume", "1"), /已撤回/);
  action("interest-pause", "1");
  assert.throws(() => action("research-interest", "1", args), /暂停/);
  action("interest-resume", "1");
  action("interest-remove", "1");
  assert.equal(snapshot().interests.length, 0);
  assert.throws(() => action("interest-resume", "1"), /移除/);

  assert.equal(snapshot().nextInterest, null);
  action("interest-add", "new", { topic: "电池" });
  action("interest-add", "new", { topic: "芯片" });
  assert.deepEqual(snapshot().nextInterest, { id: 2, name: "电池" });
  const battery = { topic: "电池", source: "mock" };
  const chip = { topic: "芯片", source: "mock" };
  const runsBeforeRotation = snapshot().runs.length;
  assert.throws(() => action("research-rotate", "2", { ...battery, source: "other" }), /数据源已变更/);
  assert.throws(() => action("research-rotate", "2", chip), /轮换兴趣已变更/);
  assert.throws(() => action("research-rotate", "3", chip), /轮换兴趣已变更/);
  assert.equal(snapshot().runs.length, runsBeforeRotation);
  const rotation = action("research-rotate", "2", battery, "rotation");
  assert.match(rotation, /电池/);
  assert.equal(snapshot().runs[0].topic, "电池");
  assert.deepEqual(snapshot().nextInterest, { id: 3, name: "芯片" });
  assert.equal(action("research-rotate", "2", battery, "rotation"), rotation);
  assert.equal(snapshot().runs.length, runsBeforeRotation + 1);
  assert.throws(() => action("research-rotate", "2", battery), /轮换兴趣已变更/);
  action("interest-pause", "3");
  assert.throws(() => action("research-rotate", "3", chip), /轮换兴趣已变更/);
  action("interest-resume", "3");
  assert.match(news.command("news", "", "remote-rotation"), /芯片/);
  assert.equal(snapshot().runs[0].topic, "芯片");
  assert.deepEqual(snapshot().nextInterest, { id: 2, name: "电池" });
  assert.match(action("research-rotate", "2", battery), /电池/);
  assert.deepEqual(snapshot().nextInterest, { id: 3, name: "芯片" });

  news.command("news", "revoke G1");
  news.command("news", "grant G1 7 2 2");
  const defaultGrant = snapshot().grants[0];
  assert.ok(defaultGrant.due);
  assert.equal(
    timerSummary(db),
    `运行 1 · 暂停 0 · 下次 ${new Date(defaultGrant.due).toLocaleString("zh-CN")}`,
  );
  await goal("pause G1");
  assert.equal(timerSummary(db), "运行 0 · 暂停 1");
});
