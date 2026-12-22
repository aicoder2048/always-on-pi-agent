import type { DatabaseSync } from "node:sqlite";
import { connection, type Store } from "../../../runtime/storage.ts";
import { startCall } from "../../../runtime/calls.ts";
import { openTelegram } from "../../../channels/telegram/index.ts";
import { active, beginFetch, endFetch } from "./state.ts";
import * as publication from "./publication.ts";
import * as research from "./research.ts";
import * as notifications from "./notices.ts";

export type NewsStore = Store<"news">;
function operation<A extends unknown[], R>(fn: (db: DatabaseSync, ...args: A) => R) {
  return (store: NewsStore, ...args: A) => fn(connection(store, "news"), ...args);
}

export const openResearch = operation(research.openResearch);
export const notices = operation(notifications.notices);
export const telegram = operation(openTelegram);
export const published = operation(publication.published);
export const audioStore = operation(publication.audioStore);
export const providerStore = operation((db) => ({
  active: active.bind(null, db),
  beginFetch: beginFetch.bind(null, db),
  endFetch: endFetch.bind(null, db),
  startCall: startCall.bind(null, db),
}));
