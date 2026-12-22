import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openWordsDb as openDb } from "../database/words-db.ts";

import { memoryCard } from "../ui/memory-card.ts";
import { markWord, remember } from "../database/memory.ts";

function workspace(t: TestContext, book: string) {
  const cwd = process.cwd();
  const limit = process.env.AOA_DAILY_NEW;
  const dir = mkdtempSync(join(tmpdir(), "aoa-memory-"));
  const db = openDb(":memory:");
  t.after(() => {
    db.close();
    process.chdir(cwd);
    if (limit === undefined) delete process.env.AOA_DAILY_NEW;
    else process.env.AOA_DAILY_NEW = limit;
    rmSync(dir, { recursive: true });
  });
  process.env.AOA_DAILY_NEW = "20";
  process.chdir(dir);
  mkdirSync("context/apps/words",{recursive:true});
  writeFileSync("context/apps/words/words.txt", book);
  return db;
}

test("记忆卡区分今天跨词库首次判分与本册进度，显示称呼、偏好和每词最近错误", (t) => {
  const db = workspace(t, "bond: 债券");
  const noon = new Date(2026, 2, 8, 12).getTime();
  remember(db, "name", "小明");
  remember(db, "likes", "恐龙");
  remember(db, "level", "初三");
  markWord(db, "bond", true, undefined, noon, "minute");
  writeFileSync("context/apps/words/words.txt", "# 生物医药 · 课堂\nDNA: 脱氧核糖核酸\ncell: 细胞");
  markWord(db, "DNA", false, "拼写有误", noon, "minute");
  markWord(db, "dna", false, "漏了 N", noon + 1000, "minute");
  db.exec("PRAGMA query_only = ON");
  const card = memoryCard(db, noon + 62000);
  const text = (label: string) => card.rows.find((row) => row.label === label)!.text;
  assert.equal(card.badge, "生物医药");
  assert.equal(text("称呼"), "小明");
  assert.equal(text("likes"), "恐龙");
  assert.equal(text("level"), "初三");
  assert.match(text("今日新词"), /全部词库已学 2\/20.*还可学 18/);
  assert.equal(text("本册内 1"), "DNA");
  assert.equal(text("本册外 1"), "bond");
  assert.match(text("本册进度"), /已掌握 0.*学习中 1.*到期 1.*未学 1/);
  assert.equal(text("DNA"), "漏了 N");
  assert.match(card.hint!, /progress.*remember/);
  const tomorrow = memoryCard(db, new Date(noon).setHours(24, 0, 0, 0));
  assert.match(tomorrow.rows.find((row) => row.label === "今日新词")!.text, /0\/20/);
});

test("空词表和只复习模式也可查看记忆", (t) => {
  const db = workspace(t, "");
  process.env.AOA_DAILY_NEW = "0";
  const text = memoryCard(db)
    .rows.map((row) => row.text)
    .join("\n");
  assert.match(text, /未设置/);
  assert.match(text, /0\/0.*还可学 0/);
  assert.match(text, /已掌握 0.*未学 0/);
  assert.match(text, /暂无错误记录/);
});
