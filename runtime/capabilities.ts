import { authorizations } from "./authorization.ts";
import type { DatabaseSync as DB } from "node:sqlite";
import { readFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import type { AppHost, AppModule, AppRuntime, HostContext } from "./app-api.ts";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Attempt } from "./sessions/index.ts";
import { registerGoalApp } from "../core/goals.ts";
import { scopedDatabase } from "./storage.ts";
import { claim, claimJob, enqueue, mail, transaction, updateJob, version, type Job } from "./db.ts";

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
    ...authorizations(db).scope(id, allowed, signal),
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
      if (id === "app_builder" && kind === "install" && JSON.parse(text).approved?.length)
        throw new Error("安装风险只能由平台授权");
      return enqueue(db, id, { kind, text });
    },
    /** 自己正在做和还在排队的任务，先提交的在前。`since` 是开始或提交的时间。 */
    queue() {
      check("jobs");
      return db
        .prepare("SELECT id,kind,payload,status,updated FROM inbox WHERE app=? AND status IN ('running','pending') ORDER BY id")
        .all(id)
        .map((row) => ({
          id: Number(row.id),
          kind: String(row.kind),
          text: String(JSON.parse(String(row.payload)).text ?? ""),
          running: row.status === "running",
          since: Number(row.updated),
        }));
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

/** 应用在 `start` 中拿到的宿主接口。需要能力的成员，未获准时一取就报错。 */
function hostFor(db: DB, app: App, api: AppApi, signal: AbortSignal, context: Partial<HostContext>): AppHost {
  const { models, sessions, apps, ...open } = context;
  function need(name: string) {
    if (!app.capabilities.includes(name)) throw new Error(app.id + " 未获准使用 " + name);
  }
  return Object.freeze({
    identityVersion: "",
    notify() {},
    channelStatus: () => "Telegram 已关闭",
    hasWeb: () => false,
    unit: "day" as const,
    tui: false,
    show() {},
    report() {},
    ...open,
    api,
    signal,
    get db() {
      need("database");
      return scopedDatabase(db, app.id);
    },
    get models() {
      need("model");
      return models!;
    },
    get sessions() {
      need("sessions");
      return sessions!;
    },
    get apps() {
      need("apps");
      return apps!;
    },
  });
}

/** 返回了这些成员，就要声明同名能力。 */
const guarded = ["web", "mail", "goals", "telegram", "tools"] as const;

/** 应用自己的启动前检查。`just aoa` 和宿主各做一次，没通过只停用这个应用。 */
export function checkApp(app: App) {
  const result: unknown = app.preflight?.();
  if (!(result instanceof Promise)) return;
  result.catch(() => {});
  throw new Error(app.id + " 的 preflight 不能是异步函数");
}

/**
 * 接上一个应用。只写了命令和任务的简单应用，也得到同样的运行接口。
 * `started` 在 `start` 返回后立即收到结果，之后的核对没通过时，调用方据此收尾。
 */
export function openApp(
  db: DB,
  app: App,
  signal: AbortSignal,
  context: Partial<HostContext> = {},
  started?: (own: AppRuntime) => void,
) {
  const strays = (app.followUp ?? []).filter((kind) => app.tasks && !Object.hasOwn(app.tasks, kind));
  if (strays.length) throw new Error(`${app.id} 的 followUp 写了没登记的任务 ${strays.join("、")}`);
  const api = capabilities(db, app, signal);
  version(db, app.id, app.version);
  // 由宿主执行的任务由宿主恢复。自己执行任务的应用，在 start 中自己恢复。
  if (app.queue?.resume)
    db.prepare(
      `UPDATE inbox SET status='pending',updated=? WHERE app=? AND status='running' AND attempts<3
        AND kind IN (SELECT value FROM json_each(?))`,
    ).run(Date.now(), app.id, JSON.stringify(app.queue.resume));
  if (app.tasks) db.prepare("UPDATE inbox SET status='unknown' WHERE app=? AND status='running'").run(app.id);
  const own: AppRuntime = app.start?.(hostFor(db, app, api, signal, context)) ?? {};
  // 异步的 start 不被接受，它之后的报错也不能弄崩进程。
  if (own instanceof Promise) own.catch(() => {});
  started?.(own);
  const proto = Object.getPrototypeOf(own);
  if (proto !== null && Object.getPrototypeOf(proto) !== null)
    throw new Error(app.id + " 的 start 需返回普通对象");
  for (const name of guarded)
    if (own[name] && !app.capabilities.includes(name)) throw new Error(app.id + " 未获准使用 " + name);
  if (!own.tools !== !app.tools) throw new Error(app.id + " 登记的工具与 start 返回的不一致");
  const unknown = (app.remoteTools ?? []).filter((name) => !Object.hasOwn(app.tools ?? {}, name));
  if (unknown.length) throw new Error(app.id + " 的 remoteTools 里有没登记的工具 " + unknown.join("、"));
  const actions = own.telegram?.actions ?? [];
  const ids = [...actions.map(({ id }) => id), ...(app.telegramActions ?? []).map(({ id }) => `${app.id}.${id}`)];
  if (
    (own.telegram && own.telegram.app !== app.id) ||
    actions.some((action) => action.app !== app.id || !action.id.startsWith(app.id + ".")) ||
    new Set(ids).size !== ids.length
  )
    throw new Error(app.id + " 的 Telegram 动作重复，或不属于这个应用");
  if (app.capabilities.includes("deliver") && !app.capabilities.includes("mail"))
    throw new Error(app.id + " 主动送达还需要 mail 能力");
  if (own.mail?.deliver && !app.capabilities.includes("sessions"))
    throw new Error(app.id + " 自行展示还需要 sessions 能力");
  if (own.goals) registerGoalApp(db, app.id, own.goals);
  let polling: Promise<void> | undefined;
  /** 正在做的任务和它们的队。 */
  const working = new Map<Promise<void>, string | undefined>();
  /** 主智能体正在用的工具。 */
  const using = new Set<Promise<unknown>>();
  const tracked = (tool: ToolDefinition): ToolDefinition => ({
    ...tool,
    async execute(...args) {
      const run = tool.execute(...args);
      using.add(run);
      try {
        return await run;
      } finally {
        using.delete(run);
      }
    },
  });
  function launch(kind: string, job: Job, lane?: string) {
    const running = work(kind, job).finally(() => working.delete(running));
    working.set(running, lane);
  }
  /** 领取现在可以做的任务。 */
  function dispatch() {
    if (!app.capabilities.includes("jobs")) return;
    const kinds = Object.keys(app.tasks ?? {});
    if (!app.queue) {
      if (working.size) return;
      for (const kind of kinds) {
        const job = claim(db, app.id, kind);
        if (job) return launch(kind, job);
      }
      return;
    }
    // 前面的还没做，后面同一队的也要等。
    const taken = new Set([...working.values()].filter((lane) => lane !== undefined));
    let free = app.queue.limit - taken.size;
    for (const { id, kind, text, running } of api.queue()) {
      if (running || !kinds.includes(kind)) continue;
      let lane: string | undefined;
      try {
        lane = app.queue.lane(kind, text);
      } catch (error) {
        // 只作废这一条，后面的照常做。
        if (claimJob(db, app.id, id)) updateJob(db, app.id, id, "failed", String(error), Date.now());
        continue;
      }
      if (lane !== undefined) {
        if (taken.has(lane)) continue;
        taken.add(lane);
        if (free-- <= 0) continue;
      }
      const job = claimJob(db, app.id, id);
      if (job) launch(kind, job, lane);
    }
  }
  async function work(kind: string, job: Job) {
    try {
      const result = await app.tasks![kind](JSON.parse(job.payload).text, signal);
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
      if (signal.aborted) return;
      // 已停止或被重新领取的任务，不能被这次的错误改掉。
      db.prepare(
        "UPDATE inbox SET status='failed',error=?,updated=? WHERE app=? AND id=? AND status='running' AND attempts=?",
      ).run(String(error), Date.now(), app.id, job.id, job.attempts);
    }
  }
  return {
    permissions: () => [{ label: "声明能力", text: app.capabilities.join(" · ") || "无" }],
    summary: () => app.summary?.(Object.freeze({ get: api.get, read: api.read })) ?? "",
    resolve(job: number) {
      const result = db
        .prepare(
          "UPDATE inbox SET status='failed',error='监护人已核对，不再重试',updated=? WHERE app=? AND id=? AND status='unknown'",
        )
        .run(Date.now(), app.id, job);
      return result.changes ? "已核对，不再重试。" : "没有这项待核对的操作。";
    },
    ...own,
    ...(own.tools && { tools: (attempt: Attempt) => own.tools!(attempt).map(tracked) }),
    id: app.id,
    capabilities: app.capabilities,
    channels: app.channels,
    toolUses: app.tools,
    remoteTools: app.remoteTools,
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
        dispatch();
      }
      await Promise.all([polling, ...working.keys()]);
    },
    /** 等手上的任务、轮询和工具做完。调用方先停止轮询，否则会一直有新的。 */
    async idle() {
      while (polling || working.size || using.size) await Promise.allSettled([polling, ...working.keys(), ...using]);
    },
    async close() {
      await Promise.all([...working.keys(), polling?.catch(() => {}), own.close?.()]);
    },
  };
}

/** 任务来源说明。应用停用后没有登记，只写应用名。 */
export function jobLabel(app: Pick<AppModule, "id" | "jobLabels">, kind: string, source: string) {
  return app.jobLabels?.[`${kind}:${source}`] ?? app.jobLabels?.[kind] ?? app.id + " · 任务";
}
