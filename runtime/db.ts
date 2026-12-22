import { DatabaseSync as DB } from "node:sqlite";

export type Action = { tool: string; input: unknown };
export type Job = {
  id: number;
  payload: string;
  grants: string;
  attempts: number;
  failures: number;
  missed: number;
};
type Mail = {
  id: number;
  job_id: number;
  kind: "quiz" | "feedback" | "approval" | "info" | "smalltalk";
  body: string;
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
    db.exec(nested ? "ROLLBACK TO aoa_nested; RELEASE aoa_nested" : "ROLLBACK");
    throw error;
  }
}

export function version(db: DB, module: string, version: number) {
  const row = db.prepare("SELECT version FROM module_versions WHERE module=?").get(module);
  if (row && Number(row.version) > version) throw new Error(module + " 数据版本过高，请恢复匹配代码。");
  if (row?.version !== version)
    db.prepare("INSERT OR REPLACE INTO module_versions VALUES(?,?)").run(module, version);
}

export function enqueue<T extends { kind: string }>(
  db: DB,
  task: T,
  now = Date.now(),
  app = "words",
): number {
  return Number(
    db
      .prepare(
        `
    INSERT INTO inbox(app,kind,payload,status,created,updated) VALUES (?,?,?,'pending',?,?)
  `,
      )
      .run(app, task.kind, JSON.stringify(task), now, now).lastInsertRowid,
  );
}

export function claim(db: DB, app = "words", kind?: string | readonly string[]) {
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

export function mail(db: DB, id: number, kind: string, body: string, app = "words") {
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

export function expireSmalltalk(db: DB) {
  db.prepare(
    "UPDATE inbox SET status='cancelled', updated=? WHERE app='words' AND kind='smalltalk' AND status IN ('pending','running')",
  ).run(Date.now());
  db.exec("UPDATE outbox SET status='dismissed' WHERE app='words' AND kind='smalltalk' AND status='unread'");
}

export function takeMail(db: DB) {
  return db
    .prepare(
      `
    UPDATE outbox SET status='read'
    WHERE id=(SELECT id FROM outbox WHERE status='unread' AND app='words' ORDER BY id LIMIT 1)
    RETURNING id, job_id, kind, body
  `,
    )
    .get() as Mail | undefined;
}

export function decide(db: DB, id: number, approve: boolean) {
  transaction(db, () => {
    const row = db
      .prepare("SELECT pending_action, grants FROM inbox WHERE app='words' AND id=? AND status='waiting'")
      .get(id);
    if (!row) throw new Error("找不到这个等待批准的任务，请用 /aoa:approvals 查看编号。");
    const grants: Action[] = JSON.parse(String(row.grants));
    if (approve) grants.push(JSON.parse(String(row.pending_action)));
    db.prepare("UPDATE inbox SET status=?, grants=?, pending_action=NULL, updated=? WHERE id=?").run(
      approve ? "pending" : "denied",
      JSON.stringify(grants),
      Date.now(),
      id,
    );
    db.prepare("UPDATE outbox SET status='read' WHERE app='words' AND job_id=? AND kind='approval'").run(id);
    db.prepare(
      "UPDATE model_calls SET events=events||? WHERE id=(SELECT max(id) FROM model_calls WHERE ref=?)",
    ).run(approve ? " · 监护人批准" : " · 监护人拒绝", String(id));
    if (!approve) mail(db, id, "info", `任务 #${id} 已拒绝，没有执行这次操作。`);
  });
}
