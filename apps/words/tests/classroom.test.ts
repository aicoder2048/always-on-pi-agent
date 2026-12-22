import {sampleBook} from "./fixtures/book.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { dashboard, heartbeat, state } from "../ui/dashboard.ts";
import { openWordsDb as openDb } from "../database/words-db.ts";
import { enqueue, mail } from "../../../runtime/db.ts";
import { initialize } from "../loop.ts";
import { remember } from "../database/memory.ts";
import { readWords } from "../words.ts";

const books = {
  grade3: 218,
  grade4: 186,
  grade5: 283,
  grade6: 233,
  grade7: 748,
  grade8: 1095,
  grade9: 623,
  grade10: 1258,
  grade11: 1456,
  grade12: 2712,
  cet4: 4125,
  cet6: 5401,
  tech: 100,
  finance: 100,
  biomed: 100,
};

test("正式词库无重复词头，每个词有中文释义，高三和六级覆盖前一级", () => {
  const keys = (grade: string) => readWords(`apps/words/data/wordlists/${grade}.txt`).map((w) => w.word.toLowerCase());
  for (const [grade, count] of Object.entries(books)) {
    const path = `apps/words/data/wordlists/${grade}.txt`;
    const words = readWords(path);
    assert.equal(words.length, count, grade);
    assert.equal(
      readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => line.trim() && !line.startsWith("#")).length,
      count,
      grade,
    );
    for (const entry of words)
      assert.match(entry.meanings.join(""), /\p{Script=Han}/u, grade + " " + entry.word);
  }
  assert.deepEqual(new Set(keys("grade12")), new Set([...keys("grade10"), ...keys("grade11")]));
  assert.deepEqual(keys("cet6").slice(books.cet6 - books.cet4), keys("cet4"));
});

test("正式词库和课堂词表都需要确认才替换已有词表", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "aoa-words-"));
  t.after(() => rmSync(cwd, { recursive: true }));
  mkdirSync(join(cwd, "context/apps/words"), {recursive:true});
  cpSync("apps/words/data", join(cwd, "apps/words/data"), { recursive: true });
  const path = join(cwd, "context/apps/words/words.txt");
  writeFileSync(path, "hello: 你好");
  function choose(input: string, ...args: string[]) {
    return spawnSync(process.execPath, [resolve("apps/words/just/words.ts"), ...args], { cwd, input });
  }
  for (const grade of Object.keys(books)) {
    for (const folder of ["wordlists", "demo"]) {
      const args = folder === "demo" ? [grade, "demo"] : [grade];
      const old = readFileSync(path, "utf8");
      assert.equal(choose("n\n", ...args).status, 0);
      assert.equal(readFileSync(path, "utf8"), old);
      assert.equal(choose("y\n", ...args).status, 0);
      if (folder === "demo") assert.equal(readWords(path).length, 20);
      assert.equal(readFileSync(path, "utf8"), readFileSync(`apps/words/data/${folder}/${grade}.txt`, "utf8"));
    }
  }
  const old = readFileSync(path, "utf8");
  for (const args of [["../context/words"], ["grade3", "typo"], ["cet4", "demo", "extra"]]) {
    assert.notEqual(choose("y\n", ...args).status, 0);
    assert.equal(readFileSync(path, "utf8"), old);
  }
});

test("心跳超时优先于审批、工具、答题和新输出", (t) => {
  sampleBook(t);
  const db = openDb(":memory:");
  t.after(() => db.close());
  initialize(db, "minute");
  db.prepare("INSERT INTO heartbeat VALUES ('main', 42, '', '', ?, 0, ?)").run(Date.now(), Date.now());
  remember(db, "name", "小明");
  const title = (answering = false) => {
    const view = dashboard(db, answering ? "answering" : "idle", "mark_word", "minute");
    return view.title + " " + view.status;
  };
  assert.match(title(), /青鸟 · 小明的常驻智能体.*待命/);
  const id = enqueue(db, { kind: "chat_task", request: "查进度" });
  mail(db, id, "info", "进度");
  assert.match(title(), /有新输出/);
  assert.match(title(true), /答题中/);
  db.exec("UPDATE inbox SET status='running'");
  assert.match(title(true), /执行中.*mark_word/);
  enqueue(db, { kind: "chat_task", request: "删词" });
  db.exec("UPDATE inbox SET status='waiting' WHERE status='pending'");
  assert.match(title(true), /等你批准/);
  const h = heartbeat(db)!;
  assert.match(state(h, h.beat + 12000), /等你批准/);
  assert.match(state(h, h.beat + 12001), /晕倒了/);
});
