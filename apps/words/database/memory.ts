import { profileNotes, rememberProfile } from "../../../runtime/app-api.ts";
import type { DatabaseSync } from "node:sqlite";
import { readWordBook, type Word } from "../words.ts";

export type Unit = "day" | "minute";
export type Review = Word & {
  fresh?: true;
  stage: number;
  due: number;
  mastered: boolean;
  last_mistake: string | null;
};

export const intervals = [1, 2, 4, 7, 15] as const;

export function schedule(stage: number, correct: boolean, now: number, unit: Unit) {
  const next = correct ? Math.min(stage + 1, intervals.length) : 0;
  const mastered = next === intervals.length;
  const ms = unit === "day" ? 86_400_000 : 60_000;
  return { stage: next, due: mastered ? now : now + intervals[next] * ms, mastered };
}

export function dailyLimit() {
  const value = process.env.AOA_DAILY_NEW ?? "20";
  if (!/^\d{1,3}$/.test(value)) throw new Error("AOA_DAILY_NEW 必须是 0 到 999 的整数。");
  return Number(value);
}

function progressByWord(db: DatabaseSync) {
  const rows = db.prepare("SELECT * FROM progress").all();
  return new Map(rows.map((row) => [String(row.word), row]));
}

function readBook(progress: ReturnType<typeof progressByWord>, now: number) {
  const { bookTitle, words } = readWordBook();
  const entries = words.map((entry): Review => {
    const row = progress.get(entry.word.toLowerCase());
    if (!row) return { ...entry, fresh: true, stage: 0, due: now, mastered: false, last_mistake: null };
    return {
      ...entry,
      stage: Number(row.stage),
      due: Number(row.due),
      mastered: Boolean(row.mastered),
      last_mistake: row.last_mistake == null ? null : String(row.last_mistake),
    };
  });
  return { bookTitle, words: entries };
}

export function reviews(db: DatabaseSync, now = Date.now()) {
  return readBook(progressByWord(db), now).words;
}

export function dueReview(word: Review, now: number) {
  return !word.fresh && !word.mastered && word.due <= now;
}

export function studySnapshot(db: DatabaseSync, now: number) {
  const limit = dailyLimit();
  const progress = progressByWord(db);
  const { bookTitle, words } = readBook(progress, now);
  const start = new Date(now).setHours(0, 0, 0, 0);
  const end = new Date(now).setHours(24, 0, 0, 0);
  const today: string[] = [];
  for (const [word, row] of progress) {
    const first = row.first_marked;
    if (typeof first === "number" && first >= start && first < end) today.push(word);
  }
  const due = words.filter((word) => dueReview(word, now)).length;
  const fresh = words.filter((word) => word.fresh).length;
  const used = today.length;
  const available = Math.min(fresh, Math.max(0, limit - used));
  return { plan: { bookTitle, words, due, used, limit, available }, today };
}

export function studyPlan(db: DatabaseSync, now = Date.now()) {
  return studySnapshot(db, now).plan;
}

export type StudyPlan = ReturnType<typeof studyPlan>;

export function dueWords(db: DatabaseSync, now = Date.now()) {
  const { words, available } = studyPlan(db, now);
  const batch = words
    .filter((word) => dueReview(word, now))
    .sort((a, b) => a.due - b.due)
    .slice(0, 5);
  const count = Math.min(5 - batch.length, available);
  if (!count) return batch;
  return batch.concat(words.filter((word) => word.fresh).slice(0, count));
}

export function markWord(
  db: DatabaseSync,
  word: string,
  correct: boolean,
  mistake: string | undefined,
  now: number,
  unit: Unit,
): void {
  const key = word.trim().toLowerCase();
  const row = db.prepare("SELECT stage FROM progress WHERE word = ?").get(key);
  const next = schedule(Number(row?.stage ?? 0), correct, now, unit);
  db.prepare(
    `
    INSERT INTO progress (word, stage, due, mastered, last_mistake, updated, first_marked)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(word) DO UPDATE SET
      stage = excluded.stage, due = excluded.due, mastered = excluded.mastered,
      last_mistake = coalesce(excluded.last_mistake, progress.last_mistake),
      updated = excluded.updated
  `,
  ).run(key, next.stage, next.due, Number(next.mastered), correct ? null : (mistake ?? null), now, now);
}

export function preferences(db: DatabaseSync): Record<string, string> {
  const rows = db.prepare("SELECT key, value FROM notes WHERE app='words' ORDER BY key").all();
  return Object.fromEntries(rows.map((row) => [String(row.key), String(row.value)]));
}

export function notes(db: DatabaseSync): Record<string, string> {
  const { name } = profileNotes(db);
  return { ...(name ? { name } : {}), ...preferences(db) };
}

export function remember(db: DatabaseSync, key: string, value: string): void {
  if (key === "name") return rememberProfile(db, key, value);
  if (/^(core|news)\./i.test(key)) throw new Error("不能修改其他模块的记忆。");
  const result = db.prepare(
    `
    INSERT INTO notes (app,key, value, updated) VALUES ('words',?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated = excluded.updated WHERE notes.app='words'
  `,
  ).run(key, value, Date.now());
  if (!result.changes) throw new Error("该名称已被其他模块使用，请更换偏好名称。");
}

export function forgetPreference(db: DatabaseSync, key: string): boolean {
  const result = db.prepare("DELETE FROM notes WHERE app='words' AND key=?").run(key);
  return Number(result.changes) > 0;
}
