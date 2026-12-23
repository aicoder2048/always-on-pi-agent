import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { openSessionManager } from "./sessions/index.ts";

export const DEFAULT_REMOTE_IDLE_MS = Number.POSITIVE_INFINITY;

export type RouteRecord = {
  sessionId: number;
  updatedAt: number;
};

export type ResolveRemoteOptions = {
  idleMs?: number;
  now?: number;
  forceNew?: boolean;
  title?: string;
};

export function installRoutes(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sm_routes (
      route_key TEXT PRIMARY KEY,
      session_id INTEGER NOT NULL REFERENCES sm_sessions(id),
      updated_at INTEGER NOT NULL
    );
  `);
}

export function getRoute(db: DatabaseSync, routeKey: string): RouteRecord | undefined {
  installRoutes(db);
  const row = db
    .prepare("SELECT session_id, updated_at FROM sm_routes WHERE route_key=?")
    .get(routeKey);
  if (!row) return undefined;
  return {
    sessionId: Number(row.session_id),
    updatedAt: Number(row.updated_at),
  };
}

export function setRoute(
  db: DatabaseSync,
  routeKey: string,
  sessionId: number,
  now = Date.now(),
): void {
  installRoutes(db);
  db.prepare(
    `
    INSERT INTO sm_routes (route_key, session_id, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(route_key) DO UPDATE SET
      session_id = excluded.session_id,
      updated_at = excluded.updated_at
    `,
  ).run(routeKey, sessionId, now);
}

/**
 * Deterministic remote session routing (zero LLM cost):
 * - First-ever session for `binding` uses `remote:<binding>` (preserves existing expectations).
 * - Subsequent calls within `idleMs` (and `!forceNew`) resume the active route session.
 * - When `forceNew` is true OR `now - route.updatedAt >= idleMs`, creates `remote:<binding>:<shortId>`
 *   and updates `sm_routes`.
 */
export function resolveRemoteSession(
  sm: Pick<ReturnType<typeof openSessionManager>, "ensure">,
  db: DatabaseSync,
  binding: string,
  options: ResolveRemoteOptions = {},
): number {
  const idleMs = options.idleMs;
  const now = options.now ?? Date.now();
  const title = options.title?.trim() || "远程私聊";
  const routeKey = "remote:" + binding;
  const route = getRoute(db, routeKey);

  if (!route) {
    const sessionId = sm.ensure(routeKey, title, "remote");
    setRoute(db, routeKey, sessionId, now);
    return sessionId;
  }

  const idleExpired =
    idleMs !== undefined &&
    Number.isFinite(idleMs) &&
    idleMs > 0 &&
    now - route.updatedAt >= idleMs;

  if (!options.forceNew && !idleExpired) {
    setRoute(db, routeKey, route.sessionId, now);
    return route.sessionId;
  }

  const shortId = randomUUID().slice(0, 8);
  const sessionId = sm.ensure(`${routeKey}:${shortId}`, title, "remote");
  setRoute(db, routeKey, sessionId, now);
  return sessionId;
}
