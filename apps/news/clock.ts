import type { DatabaseSync as DB } from "node:sqlite";

// 授权时钟可在独立演示库推进，不改变模型认证和网络超时使用的系统时钟。
const clocks = new WeakMap<DB, () => number>();

export function setNewsClock(db: DB, clock: () => number) {
  clocks.set(db, clock);
}

export function now(db: DB) {
  return clocks.get(db)?.() ?? Date.now();
}
