import { AsyncLocalStorage } from "node:async_hooks";
import { DatabaseSync as DB } from "node:sqlite";

const originStorage = new AsyncLocalStorage<{ sessionId?: number; background: boolean }>();

/** `background` 表示这次运行不是用户说话引起的，期间派出的任务做完后不再叫醒模型。 */
export function withOriginSession<T>(sessionId: number | undefined, fn: () => T, background = false): T {
  return originStorage.run({ sessionId, background }, fn);
}

export type Action = { tool: string; input: unknown };
export type Job = {
  id: number;
  payload: string;
  grants: string;
  attempts: number;
  failures: number;
  missed: number;
};
export function openDb(path = "context/memory.db") {
  const db = new DB(path);
  try {
    db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS notes(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS inbox(
      id INTEGER PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, grants TEXT NOT NULL DEFAULT '[]', pending_action TEXT,
      error TEXT, created INTEGER NOT NULL, updated INTEGER NOT NULL,
      failures INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0, missed INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS timers(
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, due INTEGER NOT NULL,
      every_ms INTEGER NOT NULL, paused INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS outbox(
      id INTEGER PRIMARY KEY, job_id INTEGER, kind TEXT NOT NULL, body TEXT NOT NULL,
      status TEXT NOT NULL, created INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS heartbeat(
      name TEXT PRIMARY KEY, pid INTEGER, state TEXT, detail TEXT, beat INTEGER, beats INTEGER, started INTEGER
    );
    CREATE TABLE IF NOT EXISTS model_calls(
      id INTEGER PRIMARY KEY, ref TEXT NOT NULL, role TEXT NOT NULL, model TEXT NOT NULL,
      system_version TEXT NOT NULL, prompt_version TEXT, identity_version TEXT, context TEXT NOT NULL,
      tools TEXT NOT NULL, started INTEGER NOT NULL, state TEXT NOT NULL DEFAULT '调用中',
      events TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS calls_by_ref ON model_calls(ref);
    CREATE TABLE IF NOT EXISTS last_prompts(
      agent_key TEXT PRIMARY KEY,
      call_id INTEGER NOT NULL,
      ref TEXT NOT NULL,
      role TEXT NOT NULL,
      app TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL,
      system_version TEXT NOT NULL,
      prompt_version TEXT,
      identity_version TEXT,
      context TEXT NOT NULL,
      tools TEXT NOT NULL,
      system_prompt TEXT NOT NULL,
      user_prompt TEXT NOT NULL,
      started INTEGER NOT NULL
    );
  `);
    transaction(db, () => {
      db.exec(`
      CREATE TABLE IF NOT EXISTS module_versions(module TEXT PRIMARY KEY, version INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS app_records(app TEXT, key TEXT, value TEXT NOT NULL, PRIMARY KEY(app,key));
    `);
      for (const [table, kinds] of [
        ["inbox", "'quiz','grade','chat_task','smalltalk'"],
        ["outbox", "'quiz','feedback','approval','info','smalltalk'"],
      ]) {
        if (!db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name='app'").get(table)) {
          db.exec(`
          ALTER TABLE ${table} ADD COLUMN app TEXT NOT NULL DEFAULT '';
          UPDATE ${table} SET app=CASE WHEN kind IN (${kinds}) THEN 'words' WHEN kind='news' THEN 'news' ELSE '' END;
          CREATE INDEX ${table}_by_app ON ${table}(app,status,id);
        `);
        }
      }
      if (!db.prepare("SELECT 1 FROM pragma_table_info('timers') WHERE name='app'").get()) {
        db.exec(`ALTER TABLE timers ADD COLUMN app TEXT NOT NULL DEFAULT '';
        UPDATE timers SET app='words' WHERE (id='review' AND kind='quiz') OR (id='smalltalk' AND kind='smalltalk')`);
      }
      if (!db.prepare("SELECT 1 FROM pragma_table_info('notes') WHERE name='app'").get()) {
        db.exec(`ALTER TABLE notes ADD COLUMN app TEXT NOT NULL DEFAULT '';
        UPDATE notes SET app=CASE WHEN key='name' OR key LIKE 'core.%' THEN 'core'
          WHEN key LIKE 'news.%' THEN 'news' ELSE 'words' END`);
      }
      if (!db.prepare("SELECT 1 FROM pragma_table_info('inbox') WHERE name='origin_session_id'").get()) {
        db.exec("ALTER TABLE inbox ADD COLUMN origin_session_id INTEGER;");
      }
      if (!db.prepare("SELECT 1 FROM pragma_table_info('inbox') WHERE name='reported_status'").get()) {
        db.exec("ALTER TABLE inbox ADD COLUMN reported_status TEXT;");
      }
      if (!db.prepare("SELECT 1 FROM pragma_table_info('inbox') WHERE name='origin_background'").get()) {
        db.exec("ALTER TABLE inbox ADD COLUMN origin_background INTEGER NOT NULL DEFAULT 0;");
      }
      version(db, "runtime", 1);
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function transaction<T>(db: DB, run: () => T): T {
  const nested = db.isTransaction;
  db.exec(nested ? "SAVEPOINT aoa_nested" : "BEGIN IMMEDIATE");
  try {
    const result = run();
    db.exec(nested ? "RELEASE aoa_nested" : "COMMIT");
    return result;
  } catch (error) {
    // 磁盘满等错误会让 SQLite 自行回滚整个事务，这时再回滚会掩盖原来的错误。
    if (db.isTransaction) db.exec(nested ? "ROLLBACK TO aoa_nested; RELEASE aoa_nested" : "ROLLBACK");
    throw error;
  }
}

/** BUSY、LOCKED、READONLY、IOERR、CORRUPT、FULL、CANTOPEN。数据库本身的问题，稍后重试才有意义。 */
const TRANSIENT_DB_CODES = new Set([5, 6, 8, 10, 11, 13, 14]);

export function isTransientDbError(error: unknown) {
  const { code, errcode } = (error ?? {}) as { code?: unknown; errcode?: unknown };
  return code === "ERR_SQLITE_ERROR" && TRANSIENT_DB_CODES.has(Number(errcode) & 0xff);
}

export function version(db: DB, module: string, version: number) {
  const row = db.prepare("SELECT version FROM module_versions WHERE module=?").get(module);
  if (row && Number(row.version) > version) throw new Error(module + " 数据版本过高，请恢复匹配代码。");
  if (row?.version !== version)
    db.prepare("INSERT OR REPLACE INTO module_versions VALUES(?,?)").run(module, version);
}

export function enqueue<T extends { kind: string }>(
  db: DB,
  app: string,
  task: T,
  now = Date.now(),
): number {
  const origin = originStorage.getStore();
  return Number(
    db
      .prepare(
        `
    INSERT INTO inbox(app,kind,payload,status,created,updated,origin_session_id,origin_background) VALUES (?,?,?,'pending',?,?,?,?)
  `,
      )
      .run(app, task.kind, JSON.stringify(task), now, now, origin?.sessionId ?? null, Number(origin?.background ?? false)).lastInsertRowid,
  );
}

export function claim(db: DB, app: string, kind?: string | readonly string[]) {
  const kinds = kind === undefined ? null : JSON.stringify(typeof kind === "string" ? [kind] : kind);
  const now = Date.now();
  return db
    .prepare(
      `
    UPDATE inbox SET status='running', attempts=attempts+1, updated=?
    WHERE id=(SELECT id FROM inbox WHERE status='pending' AND app=? AND (? IS NULL OR kind IN (SELECT value FROM json_each(?))) AND retry_at<=? ORDER BY id LIMIT 1)
    RETURNING id, payload, grants, attempts, failures, missed
  `,
    )
    .get(now, app, kinds, kinds, now) as Job | undefined;
}

/** 领取指定的一项。已被领走时返回空。 */
export function claimJob(db: DB, app: string, id: number) {
  const now = Date.now();
  return db
    .prepare(
      `UPDATE inbox SET status='running', attempts=attempts+1, updated=?
      WHERE id=? AND app=? AND status='pending' AND retry_at<=?
      RETURNING id, payload, grants, attempts, failures, missed`,
    )
    .get(now, id, app, now) as Job | undefined;
}

export function updateJob(
  db: DB,
  app: string,
  id: number,
  status: string,
  error: string | null,
  now: number,
) {
  const result = db
    .prepare("UPDATE inbox SET status=?,error=?,updated=? WHERE id=? AND app=?")
    .run(status, error, now, id, app);
  if (!result.changes) throw new Error("任务不属于此应用。");
}

export function mail(db: DB, id: number, kind: string, body: string, app: string) {
  if (db.prepare("SELECT 1 FROM inbox WHERE id=? AND app<>?").get(id, app))
    throw new Error("任务不属于此应用。");
  db.prepare("INSERT INTO outbox(app,job_id,kind,body,status,created) VALUES (?,?,?,?,'unread',?)").run(
    app,
    id,
    kind,
    body,
    Date.now(),
  );
}
