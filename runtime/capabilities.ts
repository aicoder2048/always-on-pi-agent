import type { DatabaseSync as DB } from "node:sqlite";
import { readFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { claim, enqueue, mail, transaction, updateJob, version } from "./db.ts";

type Command = (args: string, api: AppApi) => string | Promise<string>;
type Task = (text: string, signal: AbortSignal) => string | Promise<string>;
export type AppSummary =
  | string
  | { text: string; shortcuts?: readonly string[]; timers?: { active: number; paused: number } };
export type AppTelegramAction = {
  id: string;
  subcommand?: string;
  description: string;
  examples?: readonly string[];
  keywords?: readonly string[];
  risk?: "read" | "write" | "costly";
  confirm?: boolean;
  run(args: string, api: AppApi): string;
};
export type SubAgentPillarRow = {
  label?: string;
  text: string;
  tone?: "accent" | "brand" | "cmd" | "success" | "warning" | "error" | "muted";
};

export type SubAgentRoleMeta = {
  id: string;
  app: string;
  role: string;
  title: string;
  summary: string;
};

export type SubAgentSpec = SubAgentRoleMeta & {
  model: string;
  modelHint: string;
  promptPath: string;
  promptParagraphs: readonly string[];
  contextSummary: string;
  contextRows: readonly SubAgentPillarRow[];
  contextHint: string;
  toolsSummary: string;
  toolsRows: readonly SubAgentPillarRow[];
  toolsHint: string;
};

export type App = {
  id: string;
  version: number;
  capabilities: readonly string[];
  channels: readonly string[];
  commands: Record<string, Command>;
  telegram?(args: string, api: AppApi): string;
  telegramActions?: readonly AppTelegramAction[];
  tasks: Record<string, Task>;
  summary?: (api: Pick<AppApi, "get" | "read">) => AppSummary;
  agentRoles?: readonly SubAgentRoleMeta[];
  describeAgents?: (store: unknown, mainModel: string) => readonly SubAgentSpec[];
  agents?: () => readonly SubAgentSpec[];
};

export function appPath(id: string, path: string) {
  if (!/^[a-z][a-z0-9_]*$/.test(id)) throw new Error("非法应用标识");
  let base = "";
  for (const part of ["context", "apps", id, ...path.split("/")]) {
    if (!part || part === "." || part === ".." || part.includes("\\")) throw new Error("非法应用路径");
    base = join(base, part);
    if (lstatSync(base, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error("应用目录不允许符号链接");
  }
  return base;
}

export type AppApi = ReturnType<typeof capabilities>;
export function capabilities(db: DB, app: App, signal: AbortSignal) {
  const { id } = app;
  const allowed = new Set(app.capabilities);
  const kinds = new Set(Object.keys(app.tasks));
  function check(name: string) {
    signal.throwIfAborted();
    if (!allowed.has(name)) throw new Error(id + " 未获准使用 " + name);
  }
  return Object.freeze({
    get(key: string) {
      check("storage");
      return db.prepare("SELECT value FROM app_records WHERE app=? AND key=?").get(id, key)?.value as
        string | undefined;
    },
    put(key: string, value: string) {
      check("storage");
      db.prepare("INSERT OR REPLACE INTO app_records VALUES(?,?,?)").run(id, key, value);
    },
    read(path: string) {
      check("files");
      return readFileSync(appPath(id, path), "utf8");
    },
    submit(kind: string, text: string) {
      check("jobs");
      if (!kinds.has(kind)) throw new Error("未登记此任务");
      return enqueue(db, { kind, text }, Date.now(), id);
    },
    take(output: number) {
      check("mail");
      const row = db
        .prepare("UPDATE outbox SET status='read' WHERE app=? AND id=? AND status='unread' RETURNING body")
        .get(id, output);
      if (!row) throw new Error("没有这项未读输出");
      return String(row.body);
    },
  });
}

export function openApp(db: DB, app: App, signal: AbortSignal) {
  const api = capabilities(db, app, signal);
  version(db, app.id, app.version);
  db.prepare("UPDATE inbox SET status='unknown' WHERE app=? AND status='running'").run(app.id);
  let running: Promise<void> | undefined;
  async function work() {
    if (!app.capabilities.includes("jobs")) return;
    for (const [kind, run] of Object.entries(app.tasks)) {
      const job = claim(db, app.id, kind);
      if (!job) continue;
      try {
        const result = await run(JSON.parse(job.payload).text, signal);
        if (signal.aborted) return;
        transaction(db, () => {
          if (
            !db
              .prepare("SELECT 1 FROM inbox WHERE app=? AND id=? AND status='running' AND attempts=?")
              .get(app.id, job.id, job.attempts)
          )
            return;
          if (app.capabilities.includes("mail")) mail(db, job.id, kind, result, app.id);
          updateJob(db, app.id, job.id, "done", null, Date.now());
        });
      } catch (error) {
        if (!signal.aborted) updateJob(db, app.id, job.id, "failed", String(error), Date.now());
      }
      return;
    }
  }
  return {
    api,
    summary: () => app.summary?.(Object.freeze({ get: api.get, read: api.read })) ?? "",
    poll() {
      if (!signal.aborted && !running)
        running = work().finally(() => {
          running = undefined;
        });
      return running;
    },
  };
}
