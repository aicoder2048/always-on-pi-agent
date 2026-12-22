import { DatabaseSync } from "node:sqlite";

const connections = new WeakMap<object, DatabaseSync>();

export function scopedDatabase<T extends string>(db: DatabaseSync, app: T) {
  const handle = Object.freeze({ app });
  connections.set(handle, db);
  return handle;
}

export type Store<T extends string> = DatabaseSync | Readonly<{ app: T }>;

export function connection<T extends string>(store: Store<T>, app: T) {
  if (store instanceof DatabaseSync) return store;
  const db = connections.get(store);
  if (!db || store.app !== app) throw new Error("数据库不属于此应用。");
  return db;
}
