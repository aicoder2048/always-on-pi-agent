import assert from "node:assert/strict";
import { test } from "node:test";
import { claim, openDb } from "../runtime/db.ts";
import { takeMail } from "../apps/words/database/access.ts";

for (const lane of ["words", "news"] as const) {
  test(lane + " 仅领取本应用任务，其他任务尝试次数保持为零", () => {
    const db = openDb(":memory:");
    try {
      const insert = db.prepare(
        "INSERT INTO inbox(app,kind,payload,status,created,updated) VALUES (?,?,'{}','pending',0,0)",
      );
      insert.run(lane==="words"?"news":"words",lane === "words" ? "news" : "grade");
      insert.run("future","future");
      insert.run(lane,lane === "words" ? "grade" : "news");
      assert.equal(claim(db, lane)?.id, 3);
      assert.equal(claim(db, lane), undefined);
      assert.equal(
        db.prepare("SELECT count(*) n FROM inbox WHERE status='pending' AND attempts=0").get()?.n,
        2,
      );
      db.exec(
        "INSERT INTO outbox(app,kind,body,status,created) VALUES ('news','news','a','unread',0),('words','quiz','b','unread',0)",
      );
      assert.equal(takeMail(db)?.kind, "quiz");
      assert.equal(takeMail(db), undefined);
    } finally {
      db.close();
    }
  });
}
