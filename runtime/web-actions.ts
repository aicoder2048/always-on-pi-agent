import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { WebAction, WebApp } from "../channels/web/app.ts";
import { transaction } from "./db.ts";

export function webActions(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS web_receipts(
    app TEXT NOT NULL, request TEXT NOT NULL, digest TEXT NOT NULL, message TEXT NOT NULL,
    PRIMARY KEY(app, request)
  )`);
  const lookup = db.prepare("SELECT digest,message FROM web_receipts WHERE app=? AND request=?");
  const save = db.prepare("INSERT INTO web_receipts VALUES(?,?,?,?)");
  return {
    result(app: string, request: string) {
      return lookup.get(app, request)?.message;
    },
    apply(app: string, web: WebApp, input: WebAction) {
      const { action, objectId, args, requestId } = input;
      const digest = createHash("sha256")
        .update(JSON.stringify([action, objectId, args]))
        .digest("hex");
      return transaction(db, () => {
        const previous = lookup.get(app, requestId);
        if (previous) {
          if (previous.digest !== digest) throw new Error("请求编号已用于其他操作，请刷新。");
          return String(previous.message);
        }
        const message = web.act(input);
        save.run(app, requestId, digest, message);
        return message;
      });
    },
  };
}
