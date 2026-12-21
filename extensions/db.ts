import { DatabaseSync as DB } from "node:sqlite";
import type { Task } from "./prompts.ts";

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
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS progress(
      word TEXT PRIMARY KEY, stage INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL,
      mastered INTEGER NOT NULL DEFAULT 0, last_mistake TEXT, updated INTEGER NOT NULL, first_marked INTEGER
    );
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
    CREATE TABLE IF NOT EXISTS chat_settings(
      unit TEXT PRIMARY KEY CHECK(unit IN ('day','minute')),
      policy TEXT NOT NULL DEFAULT 'strict' CHECK(policy IN ('strict','relaxed')),
      interval_ms INTEGER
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
    CREATE TABLE IF NOT EXISTS marks(
      job_id INTEGER, word TEXT, correct INTEGER NOT NULL, PRIMARY KEY(job_id, word)
    );
  `);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('progress') WHERE name='first_marked'").get()) {
    db.exec("ALTER TABLE progress ADD COLUMN first_marked INTEGER");
  }
  return db;
}

export function transaction<T>(db: DB, run: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = run();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function enqueue(db: DB, task: Task): number {
  const now = Date.now();
  return Number(
    db
      .prepare(
        `
    INSERT INTO inbox(kind, payload, status, created, updated) VALUES (?, ?, 'pending', ?, ?)
  `,
      )
      .run(task.kind, JSON.stringify(task), now, now).lastInsertRowid,
  );
}

export function claim(db: DB) {
  const now = Date.now();
  return db
    .prepare(
      `
    UPDATE inbox SET status='running', attempts=attempts+1, updated=?
    WHERE id=(SELECT id FROM inbox WHERE status='pending' AND retry_at<=? ORDER BY id LIMIT 1)
    RETURNING id, payload, grants, attempts, failures, missed
  `,
    )
    .get(now, now) as Job | undefined;
}

export function mail(db: DB, id: number, kind: Mail["kind"], body: string) {
  db.prepare("INSERT INTO outbox(job_id, kind, body, status, created) VALUES (?, ?, ?, 'unread', ?)").run(
    id,
    kind,
    body,
    Date.now(),
  );
}

export function expireSmalltalk(db: DB) {
  db.prepare(
    "UPDATE inbox SET status='cancelled', updated=? WHERE kind='smalltalk' AND status IN ('pending','running')",
  ).run(Date.now());
  db.exec("UPDATE outbox SET status='dismissed' WHERE kind='smalltalk' AND status='unread'");
}

export function takeMail(db: DB) {
  return db
    .prepare(
      `
    UPDATE outbox SET status='read'
    WHERE id=(SELECT id FROM outbox WHERE status='unread' ORDER BY id LIMIT 1)
    RETURNING id, job_id, kind, body
  `,
    )
    .get() as Mail | undefined;
}

export function decide(db: DB, id: number, approve: boolean) {
  transaction(db, () => {
    const row = db
      .prepare("SELECT pending_action, grants FROM inbox WHERE id=? AND status='waiting'")
      .get(id);
    if (!row) throw new Error("找不到这个等待批准的任务，请用 /approvals 查看编号。");
    const grants: Action[] = JSON.parse(String(row.grants));
    if (approve) grants.push(JSON.parse(String(row.pending_action)));
    db.prepare("UPDATE inbox SET status=?, grants=?, pending_action=NULL, updated=? WHERE id=?").run(
      approve ? "pending" : "denied",
      JSON.stringify(grants),
      Date.now(),
      id,
    );
    db.prepare("UPDATE outbox SET status='read' WHERE job_id=? AND kind='approval'").run(id);
    db.prepare(
      "UPDATE model_calls SET events=events||? WHERE id=(SELECT max(id) FROM model_calls WHERE ref=?)",
    ).run(approve ? " · 监护人批准" : " · 监护人拒绝", String(id));
    if (!approve) mail(db, id, "info", `任务 #${id} 已拒绝，没有执行这次操作。`);
  });
}
