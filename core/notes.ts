import type { DatabaseSync } from "node:sqlite";
import { installed } from "../runtime/registry.ts";

export function notes(db: DatabaseSync): Record<string, string> {
  const rows = db.prepare("SELECT key, value FROM notes WHERE app='core' ORDER BY key").all();
  return Object.fromEntries(
    rows.map((row) => [String(row.key).replace(/^core\.memory\./, ""), String(row.value)]),
  );
}

export function remember(db: DatabaseSync, key: string, value: string): void {
  // 停用的应用也保留自己的命名空间。
  const reserved = ["core", ...installed().map((entry) => entry.id)];
  if (reserved.includes(key.toLowerCase().split(".")[0]) && key.includes("."))
    throw new Error("不能覆盖应用的记忆。");
  const result = db
    .prepare(
      `
    INSERT INTO notes (app,key, value, updated) VALUES ('core',?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated = excluded.updated WHERE notes.app='core'
  `,
    )
    .run(key === "name" ? key : "core.memory." + key, value, Date.now());
  if (!result.changes) throw new Error("此名称已被应用使用，请选择其他记忆名称。");
}
