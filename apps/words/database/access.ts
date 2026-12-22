import type { DatabaseSync } from "node:sqlite";
import { connection, scopedDatabase, type Store } from "../../../runtime/storage.ts";
import { authorize } from "../../../runtime/permissions.ts";
import * as jobs from "../../../runtime/db.ts";
import * as calls from "../../../runtime/calls.ts";
import * as pulse from "../../../runtime/heartbeat.ts";
import { migrateFiles } from "../../../runtime/migrate.ts";
import type { Task } from "../prompts.ts";
import { installWords } from "./words-db.ts";
import * as goals from "./words-goals.ts";
import * as memory from "./memory.ts";

export type Words = Store<"words">;
function operation<A extends unknown[], R>(fn: (db: DatabaseSync, ...args: A) => R) {
  return (db: Words, ...args: A) => fn(connection(db, "words"), ...args);
}

export const startCall = operation(calls.startCall);
export const setHeartbeatState = operation(pulse.setHeartbeatState);
export const heartbeat = operation(pulse.heartbeat);
export const takeMail = operation(jobs.takeMail);
export const decide = operation(jobs.decide);
export const expireSmalltalk = operation(jobs.expireSmalltalk);
export const jobKinds = ["quiz", "grade", "smalltalk", "chat_task", "word_delete"] as const;
export const claim = operation((db) => jobs.claim(db, "words", jobKinds));
export const checkTool = operation(
  (
    db,
    id: number,
    attempt: number,
    kind: string,
    action: jobs.Action,
    rule: import("../../../runtime/permissions.ts").Permission,
  ) => authorize(db, "words", id, attempt, kind, action, rule),
);
export const enqueue = operation((db, task: Task) => jobs.enqueue(db, task, Date.now(), "words"));
export const mail = operation((db, job: number, kind: string, body: string) =>
  jobs.mail(db, job, kind, body, "words"),
);
export const location = operation((db) => db.location());
export function transaction<T>(db: Words, body: () => T) {
  return jobs.transaction(connection(db, "words"), body);
}

export const reserveTrial = operation(goals.reserveTrial);
export const finishTrial = operation(goals.finishTrial);
export const endTrial = operation(goals.endTrial);
export const trialActive = operation(goals.trialActive);
export const planningActive = operation(goals.planningActive);
export const closeFailedGrades = operation(goals.closeFailedGrades);
export const restoreUnreadHints = operation(goals.restoreUnreadHints);
export const studyPlan = operation(memory.studyPlan);
export const studySnapshot = operation(memory.studySnapshot);
export const reviews = operation(memory.reviews);
export const dueWords = operation(memory.dueWords);
export const preferences = operation(memory.preferences);
export const notes = operation(memory.notes);
export const remember = operation(memory.remember);
export const markWord = operation(memory.markWord);
export type { Planner } from "./words-goals.ts";
export const install = operation((db, planner?: goals.Planner) => {
  migrateFiles(db, "words", {
    "context/words.txt": "words.txt",
    "context/.audio": "audio",
    "context/last-prompt.md": "last-prompt.md",
  });
  installWords(db);
  goals.installWordsGoals(db, planner);
});

export function workerStore(path?: string) {
  const db = jobs.openDb(path);
  return { store: scopedDatabase(db, "words"), close: () => db.close() };
}
