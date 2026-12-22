import type { DatabaseSync } from "node:sqlite";
import * as host from "../../../runtime/app-api.ts";
import type { Action, Permission, Store } from "../../../runtime/app-api.ts";
import * as own from "./jobs.ts";
import type { Task } from "../prompts.ts";
import { installWords } from "./words-db.ts";
import * as goals from "./words-goals.ts";
import * as memory from "./memory.ts";

export type Words = Store<"words">;
function operation<A extends unknown[], R>(fn: (db: DatabaseSync, ...args: A) => R) {
  return (db: Words, ...args: A) => fn(host.connection(db, "words"), ...args);
}

export const startCall = operation(host.startCall);
export const takeMail = operation(own.takeMail);
export const decide = operation((db, id: number, approve: boolean) => host.decideApproval(db, id, approve, "words"));
export const resolveChat = operation(own.resolveChat);
export const expireSmalltalk = operation(own.expireSmalltalk);
export const jobKinds = ["quiz", "grade", "smalltalk", "chat_task", "word_delete"] as const;
export const claim = operation((db) => host.claim(db, "words", jobKinds));
export const checkTool = operation(
  (
    db,
    id: number,
    attempt: number,
    kind: string,
    action: Action,
    rule: Permission,
  ) => host.authorize(db, "words", id, attempt, kind, action, rule),
);
export const enqueue = operation((db, task: Task) => host.enqueue(db, "words", task));
export const mail = operation((db, job: number, kind: string, body: string) =>
  host.mail(db, job, kind, body, "words"),
);
export const location = operation((db) => db.location());
export function transaction<T>(db: Words, body: () => T) {
  return host.transaction(host.connection(db, "words"), body);
}

export const reserveTrial = operation(goals.reserveTrial);
export const finishTrial = operation(goals.finishTrial);
export const endTrial = operation(goals.endTrial);
export const trialActive = operation(goals.trialActive);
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
export const install = operation((db, planner?: goals.Planner) => {
  host.migrateFiles(db, "words", {
    "context/words.txt": "words.txt",
    "context/.audio": "audio",
    "context/last-prompt.md": "last-prompt.md",
  });
  installWords(db);
  goals.installWordsGoals(db, planner);
});

export function workerStore(path?: string) {
  const db = host.openDb(path);
  return { store: host.scopedDatabase(db, "words"), close: () => db.close() };
}
