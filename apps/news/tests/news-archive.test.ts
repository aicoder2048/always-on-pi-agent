import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openDb } from "../../../runtime/db.ts";
import { installGoals } from "../../../core/goals.ts";
import type { Finding } from "../types.ts";
import { loadTts } from "../config.ts";
import { createArchive } from "../archive.ts";
import { completeFinding } from "../database/reports.ts";
import { enqueueNews, installNews } from "../database/schema.ts";
import { parseReport } from "../web/report-page.ts";
import { readReports } from "../web/reports.ts";
import { mapCues, parseSrt } from "../web/tts.ts";

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "news-archive-"));
  const db = openDb(":memory:");
  installGoals(db, "bird");
  installNews(db);
  const path = process.env.PATH;
  // Only our local executable is visible. A missing or broken stub cannot run real uvx.
  process.env.PATH = dir;
  t.after(() => {
    process.env.PATH = path;
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const read = (file: string) => readFileSync(join(dir, file), "utf8");
  function add(article?: Extract<Finding, { kind: "report" }>["article"]) {
    const topic = '机器人 "><script>alert(1)</script>';
    const job = enqueueNews(db, topic, "HN", null, null);
    const source = {
      id: "S1",
      title: "演示标题",
      published: null,
      fetched: 0,
      fingerprint: "test",
      url: "https://example.org/news?a=1&b=2",
      origin: "https://example.net/demo",
      excerpt: "仅固定光照",
    };
    const sources = [
      source,
      { ...source, id: "S2", url: "javascript:evil()", origin: "file:///private" },
      { ...source, id: "S3", title: "未引用内容" },
    ];
    for (const s of sources)
      db.prepare("INSERT INTO news_sources(job_id,id,title,url,origin,published,excerpt,fingerprint,fetched) VALUES(?,?,?,?,?,?,?,?,?)").run(
        job,
        s.id,
        s.title,
        s.url,
        s.origin,
        s.published,
        s.excerpt,
        s.fingerprint,
        s.fetched,
      );
    completeFinding(
      db,
      { job, attempt: 1, topic, direct: true, sources, previous: [], now: Date.now() },
      {
        kind: "report",
        article,
        summary: "尚需核对 </script><img src=x> [冒充](https://evil.test/)",
        changes: "只有演示",
        sources: ["S1", "S2"],
        followUp: { question: "稳定吗？", needed: "独立数据", earliest: "2030-01-01" },
      },
    );
  }
  function mockAudio(fail = false) {
    writeFileSync(
      join(dir, "uvx"),
      `#!/bin/sh
set -eu
[ "$1" = edge-tts ] && [ "$2" = --voice ] && [ "$4" = --file ] && [ "$6" = --write-media ] && [ "$8" = --write-subtitles ] || exit 1
echo "$3" >> "$PATH/voices"
/bin/cat "$5" > "$PATH/input"
${fail ? "exit 1" : ""}
printf '%01024d' 1 > "$7"
printf '1\\n00:00:00,000 --> 00:00:01,250\\n机器人\\n' > "$9"
`,
      { mode: 0o700 },
    );
  }
  return { db, dir, add, read, mockAudio };
}

test("纯文本静态归档只链接真实引用，保留未读和手动导出，空闲不重写", async (t) => {
  const { db, dir, read, add } = setup(t);
  const archive = createArchive(db, { dir });
  assert.equal(archive.publish(), join(dir, "index.html"));
  assert.match(read("index.html"), /暂无简报/);
  add();
  add();
  db.exec("UPDATE news_reports SET previous=1 WHERE id=2");
  writeFileSync(join(dir, "2.md"), "手动导出");
  archive.poll();
  const page = read("2.html");
  const index = read("index.html");
  assert.match(index, /data-topic=/);
  assert.match(index, /href="2.html"/);
  assert.match(page, /href="1.html">上份报告 R1/);
  assert.match(page, /href="https:\/\/example.org\/news\?a=1&amp;b=2"/);
  assert.match(page, /href="https:\/\/example.net\/demo"/);
  assert.match(page, /稳定吗？/);
  assert.match(page, /只有演示/);
  assert.match(page, /speechSynthesis/);
  assert.match(page, /&lt;img src=x&gt;/);
  assert.doesNotMatch(
    page + index,
    /<script>alert|<img|href="(?:javascript:|file:|https:\/\/evil)|未引用内容|<audio/,
  );
  assert.equal(read("2.md"), "手动导出");
  assert.equal(db.prepare("SELECT count(*) n FROM outbox WHERE status='unread'").get()?.n, 2);
  const stat = () => statSync(join(dir, "index.html")).ino;
  const before = stat();
  archive.poll();
  assert.equal(stat(), before);
  rmSync(join(dir, "2.html"));
  archive.publish();
  assert.equal(read("2.html"), page);
  assert.ok(!existsSync(join(dir, "audio")));
  await archive.close();
});

test("新报告串行录音，重启沿用首次边界，缺失字幕可补录", async (t) => {
  const { db, dir, read, add, mockAudio } = setup(t);
  mockAudio();
  add();
  const options = { dir, tts: { ...loadTts({}), voice: "test-voice" } };
  const archive = createArchive(db, options);
  add();
  archive.poll();
  add();
  archive.poll();
  assert.ok(!archive.audioPending(1));
  assert.ok(archive.audioPending(2));
  await archive.idle();
  assert.ok(!archive.audioPending(2));
  assert.equal(read("voices"), "test-voice\ntest-voice\n");
  assert.match(read("input"), /尚需核对/);
  assert.doesNotMatch(read("input"), /https:\/\//);
  assert.match(read("index.html"), /id="playall"/);
  assert.doesNotMatch(read("1.html"), /<audio/);
  assert.match(read("2.html"), /src="audio\/2.mp3"/);
  assert.match(read("2.html"), /Edge · test-voice/);
  assert.doesNotMatch(read("2.html"), /晓晓/);
  assert.match(read("3.html"), /CUES=\[\[0,1.25,0\]\]/);
  assert.deepEqual(readdirSync(join(dir, "audio")).sort(), ["2.mp3", "2.srt", "3.mp3", "3.srt"]);
  await archive.close();
  rmSync(join(dir, "audio/3.srt"));
  const restarted = createArchive(db, options);
  restarted.poll();
  await restarted.idle();
  assert.equal(read("voices").trim().split("\n").length, 3);
  assert.match(read("3.html"), /src="audio\/3.mp3"/);
  await restarted.close();
});

test("旁白失败不阻塞浏览器朗读或投递，一小时后重试", async (t) => {
  const { db, dir, read, add, mockAudio } = setup(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  add();
  mockAudio(true);
  const archive = createArchive(db, { dir, tts: { ...loadTts({}), newOnly: false } });
  archive.poll();
  await archive.idle();
  assert.ok(!archive.audioPending(1));
  assert.match(archive.status(), /失败/);
  assert.equal(read("voices").trim(), "zh-CN-XiaoxiaoNeural");
  assert.doesNotMatch(read("1.html"), /<audio/);
  assert.match(read("1.html"), /浏览器朗读/);
  assert.doesNotMatch(read("1.html"), /合成中/);
  assert.deepEqual(readdirSync(join(dir, "audio")), []);
  mockAudio();
  archive.poll();
  await archive.idle();
  assert.equal(read("voices").trim().split("\n").length, 1);
  t.mock.timers.tick(3600000);
  archive.poll();
  await archive.idle();
  assert.match(read("1.html"), /<audio/);
  await archive.close();
});

test("朗读字幕按原文段落跟随", () => {
  const cues = parseSrt("1\r\n00:00:01,500 --> 00:00:02,150\r\n例子\r\n");
  assert.deepEqual(
    mapCues(
      [
        { k: 0, text: "概览" },
        { k: 1, text: "例子。" },
      ],
      cues,
    ),
    [{ start: 1.5, end: 2.15, k: 1 }],
  );
});

test("文章和卡片共用有出处的要点，目录、摘要和朗读不把引用原文当作正文", async (t) => {
  const { db, dir, add, read } = setup(t);
  add({
    title: "机械臂怎样抓取透明杯",
    points: (["热点", "观点与争议", "新进展", "值得关注"] as const).map((section, i) => ({
      section,
      lead: "观察 " + (i + 1),
      text: "一次试验不能推断总体表现。<script>bad()</script>",
      sources: ["S1"],
    })),
    coverage: "只有实验室记录，缺乏独立复核。",
  });
  const archive = createArchive(db, { dir });
  archive.publish();
  const html = read("1.html");
  const parsed = parseReport(readReports(db)[0]);
  assert.equal(parsed.title, "机械臂怎样抓取透明杯");
  assert.deepEqual(
    parsed.sections.slice(0, 6).map((s) => s.heading),
    ["概览", "🔥 热点", "💬 观点与争议", "🆕 新进展", "👀 值得关注", "讨论范围"],
  );
  assert.deepEqual(
    parsed.findings.map((f) => f.lead),
    ["观察 1", "观察 2", "观察 3", "观察 4"],
  );
  assert.equal(parsed.headline, "观察 1");
  assert.match(html, /要点速览/);
  assert.match(html, /id="read-progress"/);
  assert.match(html, /id="pl-sub"/);
  assert.match(read("index.html"), /id="mini-player"/);
  assert.match(html, /class="sub" href="#f-4">观察 4/);
  assert.match(html, /class="num">01/);
  assert.match(html, /href="https:\/\/example.org\/news\?a=1&amp;b=2"/);
  assert.doesNotMatch(html, /<script>bad|href="(?:javascript:|file:)|未引用内容/);
  assert.match(html, /只有实验室记录/);
  assert.deepEqual(
    Array.from(html.matchAll(/data-say="(\d+)"/g), (m) => Number(m[1])),
    parsed.blocks.map((b) => b.k),
  );
  const speech = parsed.blocks.map((b) => b.text).join("\n");
  assert.match(speech, /观察 1。一次试验/);
  assert.doesNotMatch(speech, /演示标题|仅固定光照|https?:|\[S1\]/);
  await archive.close();
});
