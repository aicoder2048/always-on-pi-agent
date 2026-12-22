import type { SQLInputValue } from "node:sqlite";
import { connection, type Store } from "../../../runtime/storage.ts";

const words = (db: Store<"words">) => connection(db, "words");

export const queries = {
  runningTask: (db: Store<"words">, ...args: SQLInputValue[]) =>
    words(db)
      .prepare(`SELECT payload FROM inbox WHERE app='words' AND id=? AND status='running'`)
      .get(...args),
  saveMark: (db: Store<"words">, ...args: SQLInputValue[]) =>
    words(db)
      .prepare(`INSERT OR IGNORE INTO marks(job_id, word, correct) VALUES (?, ?, ?)`)
      .run(...args),
  mark: (db: Store<"words">, ...args: SQLInputValue[]) =>
    words(db)
      .prepare(`SELECT correct FROM marks WHERE job_id=? AND word=?`)
      .get(...args),
  firstReply: (db: Store<"words">) =>
    words(db)
      .prepare(
        `SELECT id, body FROM outbox WHERE app='words' AND kind='info' AND status='unread' ORDER BY id LIMIT 1`,
      )
      .get(),
  latestApproval: (db: Store<"words">) =>
    words(db)
      .prepare(`SELECT max(id) AS id FROM outbox WHERE app='words' AND kind='approval' AND status='unread'`)
      .get(),
  readOutput: (db: Store<"words">, ...args: SQLInputValue[]) =>
    words(db)
      .prepare(`UPDATE outbox SET status='read' WHERE app='words' AND id=?`)
      .run(...args),
  smalltalk: (db: Store<"words">) =>
    words(db)
      .prepare(
        `SELECT id, body FROM outbox WHERE app='words' AND kind='smalltalk' AND status='unread' LIMIT 1`,
      )
      .get(),
  feedback: (db: Store<"words">, ...args: SQLInputValue[]) =>
    words(db)
      .prepare(
        `SELECT id, body FROM outbox WHERE app='words' AND job_id=? AND kind='feedback' AND status='unread'`,
      )
      .get(...args),
  jobStatus: (db: Store<"words">, ...args: SQLInputValue[]) =>
    words(db)
      .prepare(`SELECT status FROM inbox WHERE app='words' AND id=?`)
      .get(...args),
  readDenial: (db: Store<"words">, ...args: SQLInputValue[]) =>
    words(db)
      .prepare(
        `UPDATE outbox SET status='read' WHERE app='words' AND id=(SELECT max(id) FROM outbox WHERE app='words' AND job_id=? AND kind='info')`,
      )
      .run(...args),
  payload: (db: Store<"words">, ...args: SQLInputValue[]) =>
    words(db)
      .prepare(`SELECT payload FROM inbox WHERE app='words' AND id=?`)
      .get(...args),
  approvals: (db: Store<"words">) =>
    words(db)
      .prepare(`SELECT id, pending_action FROM inbox WHERE app='words' AND status='waiting' ORDER BY id`)
      .all(),
  chatSettings: (db: Store<"words">, ...args: SQLInputValue[]) =>
    words(db)
      .prepare(`SELECT policy, interval_ms FROM chat_settings WHERE unit=?`)
      .get(...args),
  chatActive: (db: Store<"words">) =>
    words(db).prepare(`SELECT 1 FROM timers WHERE app='words' AND id='smalltalk' AND paused=0`).get(),
  busy: (db: Store<"words">) =>
    words(db)
      .prepare(
        `SELECT status FROM inbox WHERE app='words' AND status IN ('pending','running','waiting') LIMIT 1`,
      )
      .get(),
  unreadBlocker: (db: Store<"words">, ...args: SQLInputValue[]) =>
    words(db)
      .prepare(
        `SELECT kind FROM outbox WHERE app='words' AND status='unread' AND id!=?
    AND (kind!='quiz' OR ?='strict') LIMIT 1`,
      )
      .get(...args),
  recentChats: (db: Store<"words">) =>
    words(db)
      .prepare(
        `SELECT body FROM outbox WHERE app='words' AND kind='smalltalk' AND status='read' ORDER BY id DESC LIMIT 3`,
      )
      .all(),
  hasPlans: (db: Store<"words">) =>
    words(db).prepare(`SELECT 1 FROM sqlite_schema WHERE name='goal_plans'`).get(),
  requeue: (db: Store<"words">, ...args: SQLInputValue[]) =>
    words(db)
      .prepare(`UPDATE inbox SET status='pending',updated=? WHERE app='words' AND id=?`)
      .run(...args),
  hold: (db: Store<"words">, ...args: SQLInputValue[]) =>
    words(db)
      .prepare(`UPDATE inbox SET status='unknown', error=?, updated=? WHERE app='words' AND id=?`)
      .run(...args),
  running: (db: Store<"words">) =>
    words(db).prepare(`SELECT id,kind FROM inbox WHERE app='words' AND status='running'`).all(),
  recover: (db: Store<"words">, ...args: SQLInputValue[]) =>
    words(db)
      .prepare(
        `UPDATE inbox SET status='pending', updated=? WHERE app='words' AND status='running' AND kind IN ('quiz','grade')`,
      )
      .run(...args),
  initChat: (db: Store<"words">, ...args: SQLInputValue[]) =>
    words(db)
      .prepare(`INSERT OR IGNORE INTO chat_settings(unit) VALUES (?)`)
      .run(...args),
  switched: (db: Store<"words">, ...args: SQLInputValue[]) =>
    words(db)
      .prepare(`SELECT 1 FROM timers WHERE app='words' AND id='review' AND every_ms!=?`)
      .get(...args),
  initTimers: (db: Store<"words">, ...args: SQLInputValue[]) =>
    words(db)
      .prepare(
        `INSERT INTO timers(app,id, kind, due, every_ms) VALUES
      ('words','review', 'quiz', ?, ?),
      ('words','smalltalk', 'smalltalk', ?, ?)
    ON CONFLICT(id) DO UPDATE SET due=excluded.due, every_ms=excluded.every_ms
    WHERE timers.app='words' AND (timers.every_ms != excluded.every_ms OR (timers.id='smalltalk' AND (timers.due<=? OR ?)))`,
      )
      .run(...args),
  quizPending: (db: Store<"words">) =>
    words(db)
      .prepare(
        `SELECT 1 FROM inbox WHERE app='words' AND kind IN ('quiz','grade') AND status IN ('pending','running','waiting','unknown')
    UNION ALL SELECT 1 FROM outbox WHERE app='words' AND kind='quiz' AND status='unread'`,
      )
      .get(),
  dueTimers: (db: Store<"words">, ...args: SQLInputValue[]) =>
    words(db)
      .prepare(`SELECT id, due FROM timers WHERE app='words' AND paused=0 AND due<=?`)
      .all(...args),
  advanceReview: (db: Store<"words">, ...args: SQLInputValue[]) =>
    words(db)
      .prepare(`UPDATE timers SET due=? WHERE app='words' AND id='review'`)
      .run(...args),
  advanceChat: (db: Store<"words">, ...args: SQLInputValue[]) =>
    words(db)
      .prepare(`UPDATE timers SET due=?+every_ms WHERE app='words' AND id='smalltalk'`)
      .run(...args),
  gradeMarks: (db: Store<"words">, ...args: SQLInputValue[]) =>
    words(db)
      .prepare(
        `SELECT word, correct, stage, mastered, due, updated FROM marks JOIN progress USING(word) WHERE job_id=?`,
      )
      .all(...args),
  retryMissed: (db: Store<"words">, ...args: SQLInputValue[]) =>
    words(db)
      .prepare(`UPDATE inbox SET missed=1, status='pending', updated=? WHERE app='words' AND id=?`)
      .run(...args),
  current: (db: Store<"words">, ...args: SQLInputValue[]) =>
    words(db)
      .prepare(`SELECT 1 FROM inbox WHERE app='words' AND id=? AND status='running' AND attempts=?`)
      .get(...args),
  waitApproval: (db: Store<"words">, ...args: SQLInputValue[]) =>
    words(db)
      .prepare(
        `UPDATE inbox SET status='waiting', pending_action=?, error=?, updated=? WHERE app='words' AND id=?`,
      )
      .run(...args),
  finish: (db: Store<"words">, ...args: SQLInputValue[]) =>
    words(db)
      .prepare(`UPDATE inbox SET status='done', error=?, updated=? WHERE app='words' AND id=?`)
      .run(...args),
  retry: (db: Store<"words">, ...args: SQLInputValue[]) =>
    words(db)
      .prepare(
        `UPDATE inbox SET status=?, failures=failures+1, error=?, updated=?, retry_at=? WHERE app='words' AND id=?`,
      )
      .run(...args),
  failChat: (db: Store<"words">, ...args: SQLInputValue[]) =>
    words(db)
      .prepare(
        `UPDATE inbox SET status='failed', failures=1, error=?, updated=? WHERE app='words' AND id=? AND status='running'`,
      )
      .run(...args),
  timer: (db: Store<"words">, ...args: SQLInputValue[]) =>
    words(db)
      .prepare(`SELECT paused, due, every_ms FROM timers WHERE app='words' AND id=?`)
      .get(...args),
  pauseChat: (db: Store<"words">) =>
    words(db).prepare(`UPDATE timers SET paused=1 WHERE app='words' AND id='smalltalk'`).run(),
  resumeChat: (db: Store<"words">, ...args: SQLInputValue[]) =>
    words(db)
      .prepare(`UPDATE timers SET paused=0, due=?+every_ms WHERE app='words' AND id='smalltalk' AND paused=1`)
      .run(...args),
  policy: (db: Store<"words">, ...args: SQLInputValue[]) =>
    words(db)
      .prepare(`UPDATE chat_settings SET policy=? WHERE unit=?`)
      .run(...args),
  chatDue: (db: Store<"words">, ...args: SQLInputValue[]) =>
    words(db)
      .prepare(`UPDATE timers SET due=? WHERE app='words' AND id='smalltalk'`)
      .run(...args),
  setInterval: (db: Store<"words">, ...args: SQLInputValue[]) =>
    words(db)
      .prepare(`UPDATE chat_settings SET interval_ms=? WHERE unit=?`)
      .run(...args),
  reschedule: (db: Store<"words">, ...args: SQLInputValue[]) =>
    words(db)
      .prepare(`UPDATE timers SET every_ms=?, due=? WHERE app='words' AND id='smalltalk'`)
      .run(...args),
  pauseReview: (db: Store<"words">, ...args: SQLInputValue[]) =>
    words(db)
      .prepare(`UPDATE timers SET paused=? WHERE app='words' AND id='review'`)
      .run(...args),
  waitingCount: (db: Store<"words">) =>
    words(db).prepare(`SELECT COUNT(*) AS n FROM inbox WHERE app='words' AND status='waiting'`).get(),
  unreadList: (db: Store<"words">) =>
    words(db)
      .prepare(
        `SELECT kind, job_id, strftime('%m-%d %H:%M', created/1000, 'unixepoch', 'localtime') AS time
    FROM outbox WHERE app='words' AND status='unread' AND app='words' ORDER BY id`,
      )
      .all(),
  recentTasks: (db: Store<"words">) =>
    words(db)
      .prepare(
        `SELECT id, kind, json_extract(payload, '$.source') AS source, status,
      strftime('%m-%d %H:%M', created / 1000, 'unixepoch', 'localtime') AS time
    FROM inbox WHERE app='words' ORDER BY id DESC LIMIT 3`,
      )
      .all(),
  pendingTasks: (db: Store<"words">) =>
    words(db)
      .prepare(
        `SELECT id, kind, json_extract(payload, '$.source') AS source, status
    FROM inbox WHERE app='words' AND status IN ('waiting', 'running', 'pending')
    ORDER BY status='running' DESC, id`,
      )
      .all(),
  unread: (db: Store<"words">) =>
    words(db)
      .prepare(`SELECT kind, job_id FROM outbox WHERE app='words' AND status='unread' ORDER BY id`)
      .all(),
};
