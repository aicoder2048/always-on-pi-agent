import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { mail, openDb, scopedDatabase, type AppHost } from "../../../runtime/app-api.ts";
import { setNewsClock } from "../clock.ts";
import { enqueueNews } from "../database/schema.ts";
import { start } from "../index.ts";

test("摘要和 News 统计按新到旧列出未读标题，读过后补上下一份", async (t) => {
  const cwd = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "news-summary-"));
  process.chdir(dir);
  const db = openDb(":memory:");
  t.after(() => {
    db.close();
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  });
  setNewsClock(db, () => 1000);
  db.exec("CREATE TABLE goals(id INTEGER PRIMARY KEY, state TEXT)");
  const app = start({
    db: scopedDatabase(db, "news"),
    signal: new AbortController().signal,
    identityVersion: "test",
    double: { name: "offline" },
  } as AppHost<"news">);
  t.after(async () => { await app.close!(); });
  function summary() {
    const result = app.summary!();
    return typeof result === "string" ? result : result.text;
  }
  function add(topic: string, title?: string) {
    const job = enqueueNews(db, topic, "test", null, null);
    const body = title ? `任务 #${job} · ${topic}\n\n标题 · ${title}\n\n简报 · 内容` : "旧版正文";
    db.prepare("INSERT INTO news_reports(job_id,summary,body,sources) VALUES(?,'摘要',?,'[]')").run(job, body);
    mail(db, job, "news", "通知", "news");
    return job;
  }
  const read = (job: number) => db.prepare("UPDATE outbox SET status='read' WHERE job_id=?").run(job);
  assert.match(summary(), /0 份未读$/);
  add("旧主题");
  add("航天", "月球采样");
  assert.match(summary(), /2 份未读\n• 月球采样\n• 旧主题$/);
  add("机器人", "灵巧手");
  read(add("已读主题", "已读标题"));
  add("能源", "电池回收");
  const newest = add("交通", "新航线");
  const preview = "\n• 新航线\n• 电池回收\n• 灵巧手\n还有 2 份未读";
  assert.ok(summary().endsWith("5 份未读" + preview));
  assert.ok(String(app.stats!()).includes("5 份未读 · 6 份简报" + preview));
  read(newest);
  assert.match(summary(), /4 份未读\n• 电池回收\n• 灵巧手\n• 月球采样\n还有 1 份未读$/);
});
