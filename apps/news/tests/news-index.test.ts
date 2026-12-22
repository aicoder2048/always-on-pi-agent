import assert from "node:assert/strict";
import { test } from "node:test";
import { openDb, enqueue, mail } from "../../../runtime/db.ts";
import { installNews } from "../database/schema.ts";

test("旧索引换成只约束 News，其他应用可用同名输出，News 仍每项任务只投递一份", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  installNews(db);
  db.exec(`
    DROP INDEX one_news_delivery;
    CREATE UNIQUE INDEX one_news_delivery ON outbox(job_id) WHERE kind='news';
  `);
  const other = enqueue(db, "gazette", { kind: "daily" });
  const own = enqueue(db, "news", { kind: "news" });
  mail(db, own, "news", "简报", "news");
  mail(db, other, "news", "早报", "gazette");
  assert.throws(() => mail(db, other, "news", "晚报", "gazette"), /UNIQUE/);
  for (let i = 0; i < 2; i++) installNews(db);
  mail(db, other, "news", "晚报", "gazette");
  assert.throws(() => mail(db, own, "news", "重复", "news"), /UNIQUE/);
  assert.equal(db.prepare("SELECT count(*) n FROM outbox").get()?.n, 3);
});
