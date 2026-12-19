import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { dashboard, heartbeat, state } from "../extensions/dashboard.ts";
import { enqueue, mail, openDb } from "../extensions/db.ts";
import { initialize } from "../extensions/loop.ts";
import { remember } from "../extensions/memory.ts";
import { readWords } from "../extensions/words.ts";

test("四套课堂词表都需要确认才替换已有词表", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "aoa-words-"));
  t.after(() => rmSync(cwd, { recursive: true }));
  mkdirSync(join(cwd, "context"));
  cpSync("data/wordlists", join(cwd, "data/wordlists"), { recursive: true });
  const path = join(cwd, "context/words.txt");
  writeFileSync(path, "hello: 你好");
  function choose(grade: string, input: string) {
    return spawnSync(process.execPath, [resolve("just/words.ts"), grade], { cwd, input });
  }
  for (const grade of ["grade3", "grade7", "cet4", "cet6"]) {
    const old = readFileSync(path, "utf8");
    assert.equal(choose(grade, "n\n").status, 0);
    assert.equal(readFileSync(path, "utf8"), old);
    assert.equal(choose(grade, "y\n").status, 0);
    assert.equal(readWords(path).length, 20);
    assert.equal(readFileSync(path, "utf8"), readFileSync(`data/wordlists/${grade}.txt`, "utf8"));
  }
  assert.notEqual(choose("../context/words", "y\n").status, 0);
});

test("心跳超时优先于审批、工具、答题和新输出", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  initialize(db, "minute");
  db.prepare("INSERT INTO heartbeat VALUES ('main', 42, '', '', ?, 0, ?)").run(Date.now(), Date.now());
  remember(db, "name", "小明");
  const title = (answering = false) => {
    const view = dashboard(db, answering ? "answering" : "idle", "mark_word", "minute");
    return view.title + " " + view.status;
  };
  assert.match(title(), /小明的常驻智能体.*待命/);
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
