import { studyPlan } from "../database/access.ts";
import type { Words as WordsStore } from "../database/access.ts";
import { summary } from "./learning.ts";
import { intervals, type Review, type Unit } from "../database/memory.ts";
export { renderStats } from "./dashboard-view.ts";

function learningMetrics(words: Review[], now: number) {
  const rounds = intervals.map(() => 0);
  for (const word of words) {
    if (!word.fresh && !word.mastered) rounds[word.stage]++;
  }
  return { book: summary(words, now), rounds };
}

export function statsSnapshot(db: WordsStore, unit: Unit, now = Date.now()) {
  const { words, bookTitle, used, limit } = studyPlan(db, now);
  return {
    title: `学习概览 · ${new Date(now).toTimeString().slice(0, 8)}`,
    unit,
    plan: { bookTitle, used, limit },
    ...learningMetrics(words, now),
  };
}
