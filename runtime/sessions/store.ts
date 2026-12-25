import { createHash, randomUUID } from "node:crypto";
import { maxImages, type Picture } from "./types.ts";
import type { DatabaseSync } from "node:sqlite";
import type {
  Attempt,
  EventSource,
  FileRef,
  History,
  Message,
  Snapshot,
  Summary,
  WakeOutcome,
  WakeRecord,
} from "./types.ts";

type Session = {
  id: number;
  storage_state: Summary["storage"];
  pi_id: string | null;
  pi_file: string | null;
  last_seen_event_id: number;
  stop_notice: number;
};
export type Input = { id: number; key: string; kind: "input" | "context"; text: string; source?: EventSource; images?: Picture[] };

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
    } else {
      db.exec(`
        CREATE TABLE sm_sessions(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          title TEXT NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          last_seen_event_id INTEGER NOT NULL DEFAULT 0,
          pi_id TEXT UNIQUE, pi_file TEXT UNIQUE,
          storage_state TEXT NOT NULL DEFAULT 'draft'
            CHECK(storage_state IN ('draft','reserved','ready','unavailable')),
          stop_notice INTEGER NOT NULL DEFAULT 0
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
          source TEXT NOT NULL DEFAULT 'user', batch_id TEXT,
          CHECK((kind='input' AND status IN ('queued','running','completed','interrupted','resolved','failed','stopped'))
            OR (kind='context' AND status IN ('pending','applied')))
        );
        CREATE INDEX sm_queue ON sm_events(status,id);
        CREATE INDEX sm_history ON sm_events(session_id,status,id);
        INSERT INTO sm_schema VALUES (1);
      `);
    }
    const sessionColumns = new Set(
      (db.prepare("SELECT name FROM pragma_table_info('sm_sessions')").all() as { name: string }[]).map(
        (c) => c.name,
      ),
    );
    if (!sessionColumns.has("stop_notice")) {
      db.exec("ALTER TABLE sm_sessions ADD COLUMN stop_notice INTEGER NOT NULL DEFAULT 0");
    }
    const columns = new Set(
      (db.prepare("SELECT name FROM pragma_table_info('sm_events')").all() as { name: string }[]).map(
        (c) => c.name,
      ),
    );
    if (!columns.has("source")) {
      db.exec("ALTER TABLE sm_events ADD COLUMN source TEXT NOT NULL DEFAULT 'user'");
    }
    if (!columns.has("batch_id")) {
      db.exec("ALTER TABLE sm_events ADD COLUMN batch_id TEXT");
    }
    db.exec("CREATE INDEX IF NOT EXISTS sm_batch ON sm_events(batch_id)");
    const eventsSql = (
      db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='sm_events'").get() as
        | { sql: string }
        | undefined
    )?.sql;
    if (eventsSql && !eventsSql.includes("'stopped'")) {
      db.exec(`
        CREATE TABLE sm_events_new(
          id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER NOT NULL REFERENCES sm_sessions(id),
          source_key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, payload TEXT, digest TEXT NOT NULL,
          status TEXT NOT NULL, run_id TEXT UNIQUE, created_at INTEGER NOT NULL, error TEXT, entry_id TEXT,
          source TEXT NOT NULL DEFAULT 'user', batch_id TEXT,
          CHECK((kind='input' AND status IN ('queued','running','completed','interrupted','resolved','failed','stopped'))
            OR (kind='context' AND status IN ('pending','applied')))
        );
        INSERT INTO sm_events_new(id,session_id,source_key,kind,payload,digest,status,run_id,created_at,error,entry_id,source,batch_id)
          SELECT id,session_id,source_key,kind,payload,digest,status,run_id,created_at,error,entry_id,source,batch_id FROM sm_events;
        DROP TABLE sm_events;
        ALTER TABLE sm_events_new RENAME TO sm_events;
        CREATE INDEX sm_queue ON sm_events(status,id);
        CREATE INDEX sm_history ON sm_events(session_id,status,id);
        CREATE INDEX sm_batch ON sm_events(batch_id);
      `);
    }
    db.exec("CREATE INDEX IF NOT EXISTS sm_source ON sm_events(source,created_at)");
    db.exec(`
      CREATE TABLE IF NOT EXISTS sm_images(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id INTEGER NOT NULL REFERENCES sm_events(id) ON DELETE CASCADE,
        mime TEXT NOT NULL, data BLOB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sm_images_event ON sm_images(event_id);
      CREATE TABLE IF NOT EXISTS sm_wakes(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT UNIQUE NOT NULL,
        session_id INTEGER NOT NULL,
        sources TEXT NOT NULL,
        count INTEGER NOT NULL,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        outcome TEXT NOT NULL CHECK(outcome IN ('running','completed','failed','interrupted','stopped')),
        note TEXT
      )
    `);
    const wakesSql = (
      db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='sm_wakes'").get() as
        | { sql: string }
        | undefined
    )?.sql;
    if (wakesSql && !wakesSql.includes("'stopped'")) {
      db.exec(`
        CREATE TABLE sm_wakes_new(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          run_id TEXT UNIQUE NOT NULL,
          session_id INTEGER NOT NULL,
          sources TEXT NOT NULL,
          count INTEGER NOT NULL,
          started_at INTEGER NOT NULL,
          ended_at INTEGER,
          outcome TEXT NOT NULL CHECK(outcome IN ('running','completed','failed','interrupted','stopped')),
          note TEXT
        );
        INSERT INTO sm_wakes_new(id,run_id,session_id,sources,count,started_at,ended_at,outcome)
          SELECT id,run_id,session_id,sources,count,started_at,ended_at,outcome FROM sm_wakes;
        DROP TABLE sm_wakes;
        ALTER TABLE sm_wakes_new RENAME TO sm_wakes;
      `);
    }
    const wakeColumns = new Set(
      (db.prepare("SELECT name FROM pragma_table_info('sm_wakes')").all() as { name: string }[]).map(
        (c) => c.name,
      ),
    );
    if (!wakeColumns.has("note")) {
      db.exec("ALTER TABLE sm_wakes ADD COLUMN note TEXT");
    }
  });

  function recordWakeStart(runId: string, sessionId: number, sources: EventSource[], count: number) {
    try {
      const unique = [...new Set(sources)];
      db.prepare(
        `INSERT INTO sm_wakes(run_id, session_id, sources, count, started_at, ended_at, outcome)
         VALUES (?,?,?,?,?,NULL,'running')
         ON CONFLICT(run_id) DO NOTHING`,
      ).run(runId, sessionId, JSON.stringify(unique), count, Date.now());
    } catch {
      // 醒睡记录写入失败不得影响主流程
    }
  }
  function recordWakeEnd(
    runId: string,
    outcome: "completed" | "failed" | "interrupted" | "stopped",
    endedAt: number | null,
  ) {
    try {
      db.prepare("UPDATE sm_wakes SET outcome=?, ended_at=? WHERE run_id=?").run(outcome, endedAt, runId);
    } catch {
      // 醒睡记录更新失败不得影响主流程
    }
  }
  function setWakeNote(runId: string, note: string) {
    try {
      db.prepare("UPDATE sm_wakes SET note=? WHERE run_id=?").run(note, runId);
    } catch {
      // 醒睡备注写入失败不得影响主流程
    }
  }
  function wakes(limit = 10): WakeRecord[] {
    const rows = db
      .prepare(
        `SELECT id, run_id AS runId, session_id AS sessionId, sources, count,
                started_at AS startedAt, ended_at AS endedAt, outcome, note
         FROM sm_wakes
         ORDER BY started_at DESC, id DESC
         LIMIT ?`,
      )
      .all(limit) as {
      id: number;
      runId: string;
      sessionId: number;
      sources: string;
      count: number;
      startedAt: number;
      endedAt: number | null;
      outcome: WakeOutcome;
      note: string | null;
    }[];
    return rows.map((r) => ({
      id: Number(r.id),
      runId: r.runId,
      sessionId: Number(r.sessionId),
      sources: JSON.parse(r.sources) as EventSource[],
      count: Number(r.count),
      startedAt: Number(r.startedAt),
      endedAt: r.endedAt === null ? null : Number(r.endedAt),
      outcome: r.outcome,
      note: r.note ?? null,
    }));
  }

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
        (SELECT id FROM sm_events WHERE session_id=s.id AND status='interrupted' ORDER BY id LIMIT 1) AS interrupted
      FROM sm_sessions s ORDER BY updated_at DESC, id DESC
    `,
      )
      .all()
      .map((r) => ({ ...r, interrupted: r.interrupted ?? undefined }) as Summary);
    const queued = db.prepare("SELECT count(*) AS n FROM sm_events WHERE status='queued'").get()!;
    return { selectedId: selectedId ? Number(selectedId) : undefined, sessions, queued: Number(queued.n) };
  }
  function accept({ id, key, kind, text, source, images = [] }: Input) {
    const src: EventSource = source ?? "user";
    if (images.length > maxImages || (images.length && (kind !== "input" || !["user", "remote"].includes(src))))
      throw new Error("单次聊天最多附 4 张图片。");
    const hash = createHash("sha256").update(JSON.stringify(src === "user" ? [id, kind, text] : [id, kind, text, src]));
    for (const image of images) hash.update(image.mimeType + ":" + image.data);
    const digest = hash.digest("hex");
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
      INSERT INTO sm_events(session_id,source_key,kind,payload,digest,status,created_at,source)
      VALUES (?,?,?,?,?,?,?,?)
    `,
      )
      .run(id, key, kind, text, digest, kind === "input" ? "queued" : "pending", Date.now(), src);
    for (const image of images)
      db.prepare("INSERT INTO sm_images(event_id,mime,data) VALUES(?,?,?)")
        .run(result.lastInsertRowid, image.mimeType, Buffer.from(image.data, "base64"));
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
    const row = db
      .prepare("SELECT batch_id FROM sm_events WHERE id=? AND status='interrupted'")
      .get(eventId) as { batch_id: string | null } | undefined;
    if (!row) throw new Error("找不到中断的输入。");
    if (row.batch_id) {
      db.prepare(
        "UPDATE sm_events SET status='resolved', payload=NULL WHERE batch_id=? AND status='interrupted'",
      ).run(row.batch_id);
    } else {
      db.prepare(
        "UPDATE sm_events SET status='resolved', payload=NULL WHERE id=? AND status='interrupted'",
      ).run(eventId);
    }
  }

  const CLAIMABLE_INPUT_SQL = `
    SELECT e.id, e.session_id AS sessionId, e.payload AS text, e.source
    FROM sm_events e JOIN sm_sessions s ON s.id=e.session_id
    WHERE e.kind='input' AND e.status='queued' AND s.storage_state!='unavailable' AND NOT EXISTS (
      SELECT 1 FROM sm_events WHERE session_id=s.id AND status IN ('running','interrupted')
    ) ORDER BY e.id LIMIT 1
  `;

  function hasRunnableQueued(): boolean {
    return Boolean(db.prepare(CLAIMABLE_INPUT_SQL).get());
  }

  function claim() {
    return atomic(() => {
      const head = db.prepare(CLAIMABLE_INPUT_SQL).get() as
        | { id: number; sessionId: number; text: string; source: string }
        | undefined;
      if (!head) return undefined;
      const images = db.prepare("SELECT mime,data FROM sm_images WHERE event_id=? ORDER BY id").all(head.id)
        .map((row): Picture => ({ type: "image", mimeType: row.mime as Picture["mimeType"], data: Buffer.from(row.data as Uint8Array).toString("base64") }));
      // Pi 将所有图片附在同一条用户消息后面。有图片的输入单独运行，避免错配前后的提问。
      const barrierRow = db
        .prepare(
          `
        SELECT min(id) AS id FROM sm_events
        WHERE session_id=? AND id>? AND ((kind='context' AND status='pending')
          OR EXISTS(SELECT 1 FROM sm_images WHERE event_id=sm_events.id))
      `,
        )
        .get(head.sessionId, head.id) as { id: number | null } | undefined;
      const barrier = images.length ? head.id + 1 : barrierRow?.id ?? Number.MAX_SAFE_INTEGER;
      const rows = db
        .prepare(
          `
        SELECT id AS eventId, payload AS text, source FROM sm_events
        WHERE session_id=? AND kind='input' AND status='queued' AND id>=? AND id<?
        ORDER BY id ASC
      `,
        )
        .all(head.sessionId, head.id, barrier) as { eventId: number; text: string; source: string }[];
      const runId = randomUUID();
      const [leader, ...followers] = rows;
      db.prepare("UPDATE sm_events SET status='running', run_id=?, batch_id=? WHERE id=?").run(
        runId,
        runId,
        leader.eventId,
      );
      if (followers.length) {
        const updateFollower = db.prepare(
          "UPDATE sm_events SET status='running', run_id=NULL, batch_id=? WHERE id=?",
        );
        for (const follower of followers) {
          updateFollower.run(runId, follower.eventId);
        }
      }
      const eventIds = rows.map((r) => Number(r.eventId));
      const messages = rows.map((r) => ({
        eventId: Number(r.eventId),
        text: r.text,
        source: r.source,
      }));
      const text = rows.length === 1 ? leader.text : rows.map((r) => r.text).join("\n");
      recordWakeStart(
        runId,
        Number(head.sessionId),
        messages.map((m) => m.source as EventSource),
        messages.length,
      );
      return {
        sessionId: Number(head.sessionId),
        eventId: Number(leader.eventId),
        runId,
        text,
        eventIds,
        messages,
        images: images.length ? images : undefined,
      };
    });
  }
  function running() {
    return db
      .prepare(
        `
      SELECT session_id AS sessionId, id AS eventId, run_id AS runId
      FROM sm_events
      WHERE status='running' AND run_id IS NOT NULL
      GROUP BY COALESCE(batch_id, run_id)
    `,
      )
      .all() as Attempt[];
  }
  function replyTarget(id: number, eventId: number) {
    const row = db
      .prepare("SELECT id, batch_id, run_id, entry_id FROM sm_events WHERE session_id=? AND id=?")
      .get(id, eventId) as
      | { id: number; batch_id: string | null; run_id: string | null; entry_id: string | null }
      | undefined;
    if (!row) return undefined;
    if (row.run_id !== null) return { eventId: Number(row.id), entryId: row.entry_id };
    if (row.batch_id) {
      const leader = db
        .prepare(
          "SELECT id, entry_id FROM sm_events WHERE session_id=? AND batch_id=? AND run_id IS NOT NULL",
        )
        .get(id, row.batch_id) as { id: number; entry_id: string | null } | undefined;
      if (leader) return { eventId: Number(leader.id), entryId: leader.entry_id };
    }
    return { eventId: Number(row.id), entryId: row.entry_id };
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
      SELECT id AS eventId, payload AS text FROM sm_events
      WHERE session_id=? AND status='interrupted'
      ORDER BY id ASC
    `,
      )
      .all(id) as Message[];
  }
  function isFollower(eventId: number) {
    const row = db
      .prepare("SELECT batch_id, run_id FROM sm_events WHERE id=?")
      .get(eventId) as { batch_id: string | null; run_id: string | null } | undefined;
    return Boolean(row && row.batch_id !== null && row.run_id === null);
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
    const byEntry = new Map(history.completed.map((a) => [a.entryId, a]));
    const applied = new Set(history.applied);
    const acknowledged = db
      .prepare(
        `
      SELECT id,run_id,batch_id,entry_id,status FROM sm_events WHERE session_id=? AND status IN ('applied','completed')
    `,
      )
      .all(id);
    for (const row of acknowledged) {
      const event = Number(row.id);
      if (row.status === "applied") {
        if (!applied.has(event)) throw unavailable(id);
      } else if (row.run_id !== null) {
        const reply = replies.get(event);
        if (!reply || reply.runId !== row.run_id || reply.entryId !== row.entry_id)
          throw unavailable(id);
      } else {
        const reply = row.entry_id != null ? byEntry.get(String(row.entry_id)) : undefined;
        if (!reply || reply.runId !== row.batch_id) throw unavailable(id);
      }
    }
  }
  function finish(
    attempt: Attempt,
    history: History | undefined,
    status: "interrupted" | "failed" | "stopped",
    error: string,
    recovery = false,
    userAborted = false,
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
      WHERE ((id=? AND run_id=?) OR batch_id=?) AND session_id=? AND status='running'
    `,
      )
      .run(state, state, reply ? null : error, reply?.entryId ?? null, eventId, runId, runId, sessionId);
    if (!change.changes) throw new Error("运行已失效。");
    if (state === "completed") {
      db.prepare("UPDATE sm_sessions SET stop_notice=0 WHERE id=?").run(sessionId);
    } else if (userAborted && !recovery) {
      db.prepare("UPDATE sm_sessions SET stop_notice=1 WHERE id=?").run(sessionId);
    }
    recordWakeEnd(runId, state, recovery ? null : Date.now());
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
    hasRunnableQueued,
    running,
    replyTarget,
    pending,
    interrupted,
    isFollower,
    setWakeNote,
    wakes,
    reserve,
    storage,
    verify,
    finish,
  };
}

export function unavailable(id: number) {
  return new Error(`会话 #${id} 历史文件不可用，请恢复备份或新建会话。`);
}
