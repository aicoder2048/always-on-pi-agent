import type { DatabaseSync as DB } from "node:sqlite";
import { openDb, transaction } from "../../../runtime/app-api.ts";

export function openWordsDb(path?: string) {
  const db = openDb(path);
  installWords(db);
  return db;
}

export function installWords(db: DB) {
  transaction(db, () => {
    db.exec(`
    CREATE TABLE IF NOT EXISTS progress(
      word TEXT PRIMARY KEY, stage INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL,
      mastered INTEGER NOT NULL DEFAULT 0, last_mistake TEXT, updated INTEGER NOT NULL, first_marked INTEGER
    );
    CREATE TABLE IF NOT EXISTS chat_settings(
      unit TEXT PRIMARY KEY CHECK(unit IN ('day','minute')),
      policy TEXT NOT NULL DEFAULT 'strict' CHECK(policy IN ('strict','relaxed')),
      interval_ms INTEGER
    );
    CREATE TABLE IF NOT EXISTS marks(
      job_id INTEGER, word TEXT, correct INTEGER NOT NULL, PRIMARY KEY(job_id, word)
    );
    `);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('progress') WHERE name='first_marked'").get()) {
      db.exec("ALTER TABLE progress ADD COLUMN first_marked INTEGER");
    }
  });
}
