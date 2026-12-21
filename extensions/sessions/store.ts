import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Attempt, FileRef, History, Message, Snapshot, Summary } from "./types.ts";

type Session = {
  id: number;
  storage_state: Summary["storage"];
  pi_id: string | null;
  pi_file: string | null;
  last_seen_event_id: number;
};
export type Input = { id: number; key: string; kind: "input" | "context"; text: string };

const outstanding = `e.status IN ('queued','running','interrupted')
  OR (e.status='completed' AND e.id>s.last_seen_event_id)`;

export function pendingSessions(db: DatabaseSync): number[] {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='sm_sessions'").get()) return [];
  return db
    .prepare(
      `
    SELECT DISTINCT s.id FROM sm_sessions s JOIN sm_events e ON e.session_id=s.id
    WHERE ${outstanding} ORDER BY s.id
  `,
    )
    .all()
    .map((r) => Number(r.id));
}

export function openStore(db: DatabaseSync) {
  function atomic<T>(body: () => T): T {
    db.exec("SAVEPOINT sm_write");
    try {
      const value = body();
      db.exec("RELEASE sm_write");
      return value;
    } catch (error) {
      db.exec("ROLLBACK TO sm_write; RELEASE sm_write");
      throw error;
    }
  }

  atomic(() => {
    db.exec("CREATE TABLE IF NOT EXISTS sm_schema(version INTEGER PRIMARY KEY)");
    const schema = db.prepare("SELECT version FROM sm_schema").get();
    if (schema) {
      if (schema.version !== 1) throw new Error("会话数据库版本不兼容。");
      return;
    }
    db.exec(`
      CREATE TABLE sm_sessions(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        last_seen_event_id INTEGER NOT NULL DEFAULT 0,
        pi_id TEXT UNIQUE, pi_file TEXT UNIQUE,
        storage_state TEXT NOT NULL DEFAULT 'draft'
          CHECK(storage_state IN ('draft','reserved','ready','unavailable'))
      );
      CREATE TABLE sm_selection(
        id INTEGER PRIMARY KEY CHECK(id=1), selected_id INTEGER REFERENCES sm_sessions(id)
      );
      INSERT INTO sm_selection VALUES (1,NULL);
      CREATE TABLE sm_refs(ref TEXT PRIMARY KEY, session_id INTEGER NOT NULL REFERENCES sm_sessions(id));
      CREATE TABLE sm_events(
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER NOT NULL REFERENCES sm_sessions(id),
        source_key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, payload TEXT, digest TEXT NOT NULL,
        status TEXT NOT NULL, run_id TEXT UNIQUE, created_at INTEGER NOT NULL, error TEXT, entry_id TEXT,
        CHECK((kind='input' AND status IN ('queued','running','completed','interrupted','resolved','failed'))
          OR (kind='context' AND status IN ('pending','applied')))
      );
      CREATE INDEX sm_queue ON sm_events(status,id);
      CREATE INDEX sm_history ON sm_events(session_id,status,id);
      INSERT INTO sm_schema VALUES (1);
    `);
  });

  function session(id: number) {
    const row = db.prepare("SELECT * FROM sm_sessions WHERE id=?").get(id) as Session | undefined;
    if (!row) throw new Error(`找不到会话 #${id}。`);
    return row;
  }
  function lookup(ref: string) {
    return db.prepare("SELECT session_id FROM sm_refs WHERE ref=?").get(ref)?.session_id as
      number | undefined;
  }
  function bind(ref: string, id: number) {
    session(id);
    db.prepare("INSERT INTO sm_refs VALUES (?,?) ON CONFLICT(ref) DO NOTHING").run(ref, id);
    if (lookup(ref) !== id) throw new Error(`引用 ${ref} 已属于其他会话。`);
  }
  function ensure(ref: string, title: string, kind = "chat") {
    const found = lookup(ref);
    if (found) return found;
    const now = Date.now();
    const id = Number(
      db
        .prepare(
          `
      INSERT INTO sm_sessions(title,kind,created_at,updated_at) VALUES (?,?,?,?)
    `,
        )
        .run(title, kind, now, now).lastInsertRowid,
    );
    bind(ref, id);
    return id;
  }
  function touch(id: number) {
    db.prepare("UPDATE sm_sessions SET updated_at=? WHERE id=?").run(Date.now(), id);
  }
  function select(id: number) {
    db.prepare("UPDATE sm_selection SET selected_id=?").run(id);
    touch(id);
  }
  function snapshot(): Snapshot {
    const selectedId = db.prepare("SELECT selected_id FROM sm_selection").get()!.selected_id;
    const sessions = db
      .prepare(
        `
      SELECT s.id, s.title, s.updated_at AS updatedAt, s.storage_state AS storage,
        (SELECT count(*) FROM sm_events e WHERE e.session_id=s.id
          AND e.status='completed' AND e.id>s.last_seen_event_id) AS unread,
        (SELECT id FROM sm_events WHERE session_id=s.id AND status='interrupted') AS interrupted
      FROM sm_sessions s ORDER BY updated_at DESC, id DESC
    `,
      )
      .all()
      .map((r) => ({ ...r, interrupted: r.interrupted ?? undefined }) as Summary);
    const queued = db.prepare("SELECT count(*) AS n FROM sm_events WHERE status='queued'").get()!;
    return { selectedId: selectedId ? Number(selectedId) : undefined, sessions, queued: Number(queued.n) };
  }
  function accept({ id, key, kind, text }: Input) {
    const digest = createHash("sha256")
      .update(JSON.stringify([id, kind, text]))
      .digest("hex");
    const found = db.prepare("SELECT id,digest FROM sm_events WHERE source_key=?").get(key);
    if (found) {
      if (found.digest !== digest) throw new Error("相同事件键不能用于不同内容。");
      return Number(found.id);
    }
    const row = session(id);
    if (kind === "input" && row.storage_state === "unavailable") throw unavailable(id);
    const result = db
      .prepare(
        `
      INSERT INTO sm_events(session_id,source_key,kind,payload,digest,status,created_at)
      VALUES (?,?,?,?,?,?,?)
    `,
      )
      .run(id, key, kind, text, digest, kind === "input" ? "queued" : "pending", Date.now());
    touch(id);
    return Number(result.lastInsertRowid);
  }
  function seen(id: number, eventId: number) {
    const change = db
      .prepare(
        `
      UPDATE sm_sessions SET last_seen_event_id=max(last_seen_event_id,?)
      WHERE id=? AND EXISTS(SELECT 1 FROM sm_events WHERE session_id=? AND id=? AND status='completed')
    `,
      )
      .run(eventId, id, id, eventId);
    if (
      !change.changes &&
      !db.prepare("SELECT 1 FROM sm_events WHERE session_id=? AND id=? AND kind='input'").get(id, eventId)
    )
      throw new Error("该会话没有这条回复。");
  }
  function resolve(eventId: number) {
    const result = db
      .prepare(
        `
      UPDATE sm_events SET status='resolved', payload=NULL WHERE id=? AND status='interrupted'
    `,
      )
      .run(eventId);
    if (!result.changes) throw new Error("找不到中断的输入。");
  }

  function claim() {
    const runId = randomUUID();
    return db
      .prepare(
        `
      UPDATE sm_events SET status='running', run_id=?
      WHERE id=(
        SELECT e.id FROM sm_events e JOIN sm_sessions s ON s.id=e.session_id
        WHERE e.status='queued' AND s.storage_state!='unavailable' AND NOT EXISTS (
          SELECT 1 FROM sm_events WHERE session_id=s.id AND status IN ('running','interrupted')
        ) ORDER BY e.id LIMIT 1
      ) RETURNING session_id AS sessionId, id AS eventId, run_id AS runId, payload AS text
    `,
      )
      .get(runId) as (Attempt & { text: string }) | undefined;
  }
  function running() {
    return db
      .prepare(
        `
      SELECT session_id AS sessionId,id AS eventId,run_id AS runId FROM sm_events WHERE status='running'
    `,
      )
      .all() as Attempt[];
  }
  function pending(id: number, before = Number.MAX_SAFE_INTEGER) {
    return db
      .prepare(
        `
      SELECT id AS eventId,payload AS text FROM sm_events
      WHERE session_id=? AND status='pending' AND id<? ORDER BY id
    `,
      )
      .all(id, before) as Message[];
  }
  function interrupted(id: number) {
    return db
      .prepare(
        `
      SELECT id AS eventId,payload AS text FROM sm_events WHERE session_id=? AND status='interrupted'
    `,
      )
      .get(id) as Message | undefined;
  }
  function reserve(id: number, file: FileRef) {
    const change = db
      .prepare(
        `
      UPDATE sm_sessions SET pi_id=?,pi_file=?,storage_state='reserved'
      WHERE id=? AND storage_state IN ('draft','reserved')
    `,
      )
      .run(file.piId, file.relativePath, id);
    if (!change.changes) throw new Error("不能替换已保存的会话文件。");
  }
  function storage(id: number, state: "ready" | "unavailable") {
    db.prepare("UPDATE sm_sessions SET storage_state=? WHERE id=?").run(state, id);
  }

  function verify(id: number, history: History) {
    if (history.completed.some((a) => a.sessionId !== id)) throw unavailable(id);
    const replies = new Map(history.completed.map((a) => [a.eventId, a]));
    const applied = new Set(history.applied);
    const acknowledged = db
      .prepare(
        `
      SELECT id,run_id,entry_id,status FROM sm_events WHERE session_id=? AND status IN ('applied','completed')
    `,
      )
      .all(id);
    for (const row of acknowledged) {
      const event = Number(row.id);
      const reply = replies.get(event);
      if (
        row.status === "applied"
          ? !applied.has(event)
          : !reply || reply.runId !== row.run_id || reply.entryId !== row.entry_id
      )
        throw unavailable(id);
    }
  }
  function finish(
    attempt: Attempt,
    history: History | undefined,
    status: "interrupted" | "failed",
    error: string,
  ) {
    const { eventId, sessionId, runId } = attempt;
    const reply = history?.completed.find(
      (r) => r.eventId === eventId && r.runId === runId && r.sessionId === sessionId,
    );
    const applied = new Set(history?.applied);
    const update = db.prepare("UPDATE sm_events SET status='applied',payload=NULL WHERE id=?");
    for (const item of pending(sessionId, eventId)) {
      if (applied.has(item.eventId)) update.run(item.eventId);
    }
    const state = reply ? "completed" : status;
    const change = db
      .prepare(
        `
      UPDATE sm_events SET status=?,payload=CASE WHEN ?='interrupted' THEN payload END,error=?,entry_id=?
      WHERE id=? AND session_id=? AND run_id=? AND status='running'
    `,
      )
      .run(state, state, reply ? null : error, reply?.entryId ?? null, eventId, sessionId, runId);
    if (!change.changes) throw new Error("运行已失效。");
    touch(sessionId);
    return { type: state, text: reply?.text ?? error } as const;
  }

  return {
    atomic,
    session,
    lookup,
    bind,
    ensure,
    select,
    snapshot,
    accept,
    seen,
    resolve,
    claim,
    running,
    pending,
    interrupted,
    reserve,
    storage,
    verify,
    finish,
  };
}

export function unavailable(id: number) {
  return new Error(`会话 #${id} 历史文件不可用，请恢复备份或新建会话。`);
}
