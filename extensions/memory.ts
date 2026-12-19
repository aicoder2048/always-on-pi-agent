import type { DatabaseSync } from "node:sqlite";
import { readWords, type Word } from "./words.ts";

export type Unit = "day" | "minute";
export type Review = Word & {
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

export function reviews(db: DatabaseSync, now = Date.now()): Review[] {
  const progress = db.prepare("SELECT * FROM progress WHERE word = ?");
  return readWords().map((entry) => {
    const row = progress.get(entry.word.toLowerCase());
    return {
      ...entry,
      stage: Number(row?.stage ?? 0),
      due: Number(row?.due ?? now),
      mastered: Boolean(row?.mastered),
      last_mistake: row?.last_mistake == null ? null : String(row.last_mistake),
    };
  });
}

export function dueWords(db: DatabaseSync, now = Date.now()) {
  return reviews(db, now)
    .filter((word) => !word.mastered && word.due <= now)
    .sort((a, b) => a.due - b.due)
    .slice(0, 5);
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
    INSERT INTO progress (word, stage, due, mastered, last_mistake, updated)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(word) DO UPDATE SET
      stage = excluded.stage, due = excluded.due, mastered = excluded.mastered,
      last_mistake = coalesce(excluded.last_mistake, progress.last_mistake),
      updated = excluded.updated
  `,
  ).run(key, next.stage, next.due, Number(next.mastered), correct ? null : (mistake ?? null), now);
}

export function notes(db: DatabaseSync): Record<string, string> {
  const rows = db.prepare("SELECT key, value FROM notes ORDER BY key").all();
  return Object.fromEntries(rows.map((row) => [String(row.key), String(row.value)]));
}

export function remember(db: DatabaseSync, key: string, value: string): void {
  db.prepare(
    `
    INSERT INTO notes (key, value, updated) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated = excluded.updated
  `,
  ).run(key, value, Date.now());
}
