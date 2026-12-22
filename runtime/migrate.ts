import {
  existsSync,
  readFileSync,
  mkdirSync,
  lstatSync,
  readdirSync,
  writeFileSync,
  linkSync,
  rmSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { DatabaseSync as DB } from "node:sqlite";
import { appPath } from "./capabilities.ts";
import { transaction, version } from "./db.ts";

export function migrateFiles(db: DB, app: string, files: Record<string, string>) {
  const module = app + ".files";
  if (db.prepare("SELECT 1 FROM module_versions WHERE module=?").get(module)) return;
  function copy(src: string, path: string) {
    const dest = appPath(app, path);
    const stat = lstatSync(src);
    if (stat.isDirectory()) {
      for (const name of readdirSync(src)) copy(join(src, name), path + "/" + name);
      return;
    }
    if (!stat.isFile()) throw new Error("迁移只接受普通文件 " + src);
    const bytes = readFileSync(src);
    if (!existsSync(dest)) {
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      const tmp = dest + "." + randomUUID() + ".tmp";
      try {
        writeFileSync(tmp, bytes, { flag: "wx", mode: 0o600 });
        if (!bytes.equals(readFileSync(tmp))) throw new Error("迁移校验失败 " + src);
        linkSync(tmp, dest);
      } finally {
        rmSync(tmp, { force: true });
      }
    }
    if (!bytes.equals(readFileSync(dest)))
      throw new Error(`迁移冲突，保留双方内容，请核对 ${src} 和 ${dest}`);
  }
  transaction(db, () => {
    for (const [src, path] of Object.entries(files)) if (existsSync(src)) copy(src, path);
    version(db, module, 1);
  });
}

export function migrateSessionInputs(db: DB) {
  transaction(db, () => {
    db.exec(`CREATE TABLE IF NOT EXISTS sm_app_inputs(
      app TEXT PRIMARY KEY, session_id INTEGER NOT NULL REFERENCES sm_sessions(id)
    )`);
    if (db.prepare("SELECT 1 FROM module_versions WHERE module='session.inputs'").get()) return;
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='coach_rounds'").get()) {
      db.exec(`INSERT OR IGNORE INTO sm_app_inputs(app, session_id)
        SELECT 'words', session_id FROM coach_rounds JOIN sm_sessions ON sm_sessions.id=coach_rounds.session_id
        WHERE coach_rounds.status='answering'`);
    }
    version(db, "session.inputs", 1);
  });
}
