import type { DatabaseSync } from "node:sqlite";
import type { Action } from "./db.ts";
import { isDeepStrictEqual } from "node:util";

export type Permission = "allow" | "ask" | "deny";
export function authorize(
  db: DatabaseSync,
  app: string,
  id: number,
  attempt: number,
  kind: string,
  action: Action,
  rule: Permission,
): Permission {
  const job = db
    .prepare("SELECT grants FROM inbox WHERE app=? AND id=? AND attempts=? AND kind=? AND status='running'")
    .get(app, id, attempt, kind);
  if (!job) return "deny";
  if (rule !== "ask") return rule;
  const grants: Action[] = JSON.parse(String(job.grants));
  return grants.some((grant) => isDeepStrictEqual(grant, action)) ? "allow" : "ask";
}
