import type { DatabaseSync as DB } from "node:sqlite";
import { readFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import type { AppModule, AppRuntime } from "./app-api.ts";
import { claim, enqueue, mail, transaction, updateJob, version } from "./db.ts";

export type App = AppModule;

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
  const kinds = new Set(Object.keys(app.tasks ?? {}));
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
      return enqueue(db, id, { kind, text });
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

/** 接上一个应用。只写了命令和任务的简单应用，也得到同样的运行接口。 */
export function openApp(db: DB, app: App, signal: AbortSignal) {
  const api = capabilities(db, app, signal);
  version(db, app.id, app.version);
  db.prepare("UPDATE inbox SET status='unknown' WHERE app=? AND status='running'").run(app.id);
  const own: AppRuntime = app.start?.({ api, signal }) ?? {};
  const proto = Object.getPrototypeOf(own);
  if (proto !== null && Object.getPrototypeOf(proto) !== null)
    throw new Error(app.id + " 的 start 需返回普通对象");
  let running: Promise<void> | undefined;
  let polling: Promise<void> | undefined;
  async function work() {
    if (!app.capabilities.includes("jobs")) return;
    for (const [kind, run] of Object.entries(app.tasks ?? {})) {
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
    permissions: () => [{ label: "声明能力", text: app.capabilities.join(" · ") || "无" }],
    summary: () => app.summary?.(Object.freeze({ get: api.get, read: api.read })) ?? "",
    ...own,
    id: app.id,
    api,
    run(command: string, args: string) {
      const handler = app.commands?.[command];
      if (typeof handler === "function") return handler(args, api);
      if (!own.run) throw new Error(app.id + " 没有实现命令 " + command);
      return own.run(command, args);
    },
    // 应用轮询和后台任务各自防重入，长任务不会耽误应用的定时检查。
    async poll() {
      if (!signal.aborted) {
        polling ??= (async () => own.poll?.())().finally(() => {
          polling = undefined;
        });
        running ??= work().finally(() => {
          running = undefined;
        });
      }
      await Promise.all([polling, running]);
    },
    async close() {
      await Promise.all([running, polling?.catch(() => {}), own.close?.()]);
    },
  };
}

/** 任务来源说明。应用停用后没有登记，只写应用名。 */
export function jobLabel(app: Pick<AppModule, "id" | "jobLabels">, kind: string, source: string) {
  return app.jobLabels?.[`${kind}:${source}`] ?? app.jobLabels?.[kind] ?? app.id + " · 任务";
}
