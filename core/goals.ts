import type { DatabaseSync as DB, SQLOutputValue } from "node:sqlite";
import { transaction } from "../runtime/db.ts";
import { appName, installed } from "../runtime/registry.ts";

export type Goal = {
  id: number;
  parent: number | null;
  objective: string;
  state: keyof typeof states;
  source: number | null;
  reason: string;
};

const states = {
  proposed: "待采纳",
  active: "进行中",
  paused: "已暂停",
  cancelled: "已取消",
  rejected: "已拒绝",
  completed: "已结束",
};

/** 应用接入目标系统的接口。登记后才算启用，参数和业务细节都由应用自己解析。 */
export type GoalApp = {
  change(goal: number, action: string): void;
  details(goal: number): string | undefined;
  /** 返回文字则直接显示，否则显示目标详情。 */
  grant?: { usage: string; run(goal: number, args: string[]): string | void };
  feedback?: { usage: string; run(args: string[]): string | Promise<string> };
  evidence?: {
    summary(id: number): string;
    history(id: number): string;
    actions: readonly string[];
    run(action: string, id: number, args: string[]): string | Promise<string>;
  };
  usage?: string;
} & ({ action: string; grants(): Record<string, SQLOutputValue>[] } | { action?: never; grants?: never });

const apps = new WeakMap<DB, Map<string, GoalApp>>();

export function installGoals(db: DB, agentId: string) {
  transaction(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS goal_owner(slot INTEGER PRIMARY KEY CHECK(slot=1), agent_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS goals(
        id INTEGER PRIMARY KEY, parent INTEGER REFERENCES goals, objective TEXT NOT NULL,
        state TEXT NOT NULL, evidence INTEGER UNIQUE, reason TEXT NOT NULL,
        CHECK(parent IS NULL OR parent<id)
      );
      CREATE TABLE IF NOT EXISTS goal_events(
        id INTEGER PRIMARY KEY, goal INTEGER NOT NULL REFERENCES goals, actor TEXT NOT NULL,
        detail TEXT NOT NULL, created INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS goal_grants(
        id INTEGER PRIMARY KEY, goal INTEGER NOT NULL REFERENCES goals, expires INTEGER NOT NULL,
        calls INTEGER NOT NULL, revoked INTEGER
      );
      CREATE TABLE IF NOT EXISTS goal_offsets(app TEXT PRIMARY KEY, event INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS goal_schema(version INTEGER PRIMARY KEY);
    `);
    db.prepare("INSERT OR IGNORE INTO goal_owner VALUES(1,?)").run(agentId);
    if (db.prepare("SELECT agent_id FROM goal_owner").get()?.agent_id !== agentId)
      throw new Error("目标所属身份不匹配，请检查备份。");
    if (!db.prepare("SELECT 1 FROM goal_schema").get()) {
      db.exec(`
        DROP INDEX IF EXISTS current_grant;
        ALTER TABLE goal_grants ADD COLUMN app TEXT NOT NULL DEFAULT 'words';
        ALTER TABLE goal_grants ADD COLUMN action TEXT NOT NULL DEFAULT 'reduceHint';
        ALTER TABLE goal_grants ADD COLUMN scope TEXT NOT NULL DEFAULT 'due-review';
        ALTER TABLE goal_grants ADD COLUMN ref INTEGER;
        CREATE UNIQUE INDEX current_grant ON goal_grants(goal,app,action) WHERE revoked IS NULL;
        CREATE UNIQUE INDEX grant_reference ON goal_grants(app,action,ref);
        ALTER TABLE goal_events ADD COLUMN app TEXT;
        ALTER TABLE goal_events ADD COLUMN action TEXT;
        INSERT INTO goal_schema VALUES(1);
      `);
    }
    if (db.prepare("SELECT version FROM goal_schema").get()?.version === 1) shareEvidence(db);
    if (db.prepare("SELECT version FROM goal_schema").get()?.version !== 2)
      throw new Error("目标数据库版本不兼容。");
  });
}

/** 版本 2 · 反馈改由公共表发号。旧列 goals.evidence 的外键只认首个应用的反馈表，保留但不再写入。 */
function shareEvidence(db: DB) {
  db.exec(`
    CREATE TABLE goal_evidence(
      id INTEGER PRIMARY KEY, app TEXT NOT NULL, goal INTEGER NOT NULL REFERENCES goals,
      body TEXT, revision INTEGER UNIQUE REFERENCES goal_evidence, created INTEGER NOT NULL
    );
  `);
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='goal_feedback'").get())
    db.exec(`
      INSERT INTO goal_evidence SELECT id,'words',goal,body,revision,created FROM goal_feedback ORDER BY id;
    `);
  db.exec(`
    ALTER TABLE goals ADD COLUMN source INTEGER REFERENCES goal_evidence;
    UPDATE goals SET source=evidence WHERE evidence IS NOT NULL;
    CREATE UNIQUE INDEX goal_source ON goals(source);
    UPDATE goal_schema SET version=2;
  `);
}

export function longTerm(db: DB, id: number) {
  const g = goal(db, id);
  if (g.parent || !["active", "paused"].includes(g.state))
    throw new Error("请指定已采纳且未终止的长期目标。");
  return g;
}

/** 保存一条反馈并发放 E 编号。原话只存在这里，应用按编号保存自己的细节。 */
export function addEvidence(db: DB, app: string, goal: number, body: string, revision?: number) {
  longTerm(db, goal);
  if (
    revision !== undefined &&
    !db.prepare("SELECT 1 FROM goal_evidence WHERE id=? AND app=? AND goal=?").get(revision, app, goal)
  )
    throw new Error("只能修订同一应用、同一目标的反馈。");
  const row = db
    .prepare("INSERT INTO goal_evidence(app,goal,body,revision,created) VALUES(?,?,?,?,?)")
    .run(app, goal, body, revision ?? null, Date.now());
  return Number(row.lastInsertRowid);
}

/** 旧列的默认值仍指向首个应用，写入授权只能走这里或 syncGoalGrants，逐项写明应用、动作和范围。 */
export function addGrant(
  db: DB,
  grant: { goal: number; app: string; action: string; scope: string; expires: number; calls: number },
) {
  const { goal, app, action, scope, expires, calls } = grant;
  if (
    db
      .prepare("SELECT 1 FROM goal_grants WHERE goal=? AND app=? AND action=? AND revoked IS NULL")
      .get(goal, app, action)
  )
    throw new Error(`请先用 /aoa:bot goal revoke G${goal} ${app} 撤回原授权。旧计划不会继承新授权。`);
  db.prepare("INSERT INTO goal_grants(goal,app,action,scope,expires,calls) VALUES(?,?,?,?,?,?)").run(
    goal,
    app,
    action,
    scope,
    expires,
    calls,
  );
}

export function eraseEvidence(db: DB, app: string, id: number) {
  db.prepare("UPDATE goal_evidence SET body=NULL WHERE app=? AND id=?").run(app, id);
}

export function goalGrantActive(
  db: DB,
  app: string,
  action: string,
  ref: number,
  scope: string,
  now: number,
) {
  return !!db
    .prepare(
      `
    SELECT 1 FROM goal_grants a JOIN goals g ON a.goal=g.id
    WHERE a.app=? AND a.action=? AND coalesce(a.ref,a.id)=? AND a.scope=?
      AND a.revoked IS NULL AND a.expires>? AND g.state='active'
  `,
    )
    .get(app, action, ref, scope, now);
}

export function syncGoalGrants(db: DB, app: string) {
  const hooks = apps.get(db)?.get(app);
  if (!hooks?.grants) return;
  const put = db.prepare(`
    INSERT INTO goal_grants(goal,expires,calls,revoked,app,action,ref,scope)
    VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(app,action,ref) DO UPDATE SET revoked=excluded.revoked
      WHERE goal_grants.revoked IS NULL AND excluded.revoked IS NOT NULL
  `);
  for (const g of hooks.grants()) {
    put.run(g.goal, g.expires, g.calls, g.revoked, app, hooks.action, g.ref, g.scope);
  }
}

function replay(db: DB, app: string, hooks: GoalApp) {
  const changes = db
    .prepare(
      `
    SELECT id,goal,action,created FROM goal_events
    WHERE id>coalesce((SELECT event FROM goal_offsets WHERE app=?),0)
      AND action IS NOT NULL AND (app IS NULL OR app=?) ORDER BY id
  `,
    )
    .all(app, app);
  for (const e of changes) {
    if (hooks.grants && (e.action === "revoke" || e.action === "cancel"))
      db.prepare("UPDATE goal_grants SET revoked=? WHERE goal=? AND app=? AND revoked IS NULL").run(
        e.created,
        e.goal,
        app,
      );
    hooks.change(Number(e.goal), String(e.action));
  }
  if (changes.length)
    db.prepare("INSERT OR REPLACE INTO goal_offsets(app,event) VALUES(?,?)").run(app, changes.at(-1)!.id);
}

export function registerGoalApp(db: DB, app: string, hooks: GoalApp) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='goal_schema'").get()) return;
  const registry = apps.get(db) ?? new Map<string, GoalApp>();
  apps.set(db, registry);
  registry.set(app, hooks);
  try {
    transaction(db, () => {
      syncGoalGrants(db, app);
      replay(db, app, hooks);
    });
  } catch (error) {
    registry.delete(app);
    throw error;
  }
}

/** 应用没能启动时撤掉它的登记，之后按未启用处理。 */
export function forgetGoalApp(db: DB, app: string) {
  apps.get(db)?.delete(app);
}

export function log(db: DB, id: number, actor: string, detail: string, action?: string, app?: string) {
  db.prepare("INSERT INTO goal_events(goal,actor,detail,created,action,app) VALUES(?,?,?,?,?,?)").run(
    id,
    actor,
    detail,
    Date.now(),
    action ?? null,
    app ?? null,
  );
  if (action) for (const [name, hooks] of apps.get(db) ?? []) replay(db, name, hooks);
}

export function goal(db: DB, id: number) {
  const row = db.prepare("SELECT * FROM goals WHERE id=?").get(id) as Goal | undefined;
  if (!row) throw new Error(`找不到 G${id}。`);
  return row;
}

export function addGoal(
  db: DB,
  objective: string,
  state: Goal["state"],
  reason: string,
  source: number | null = null,
  parent: number | null = null,
) {
  const id = Number(
    db
      .prepare(
        `
    INSERT INTO goals(parent,objective,state,source,reason) VALUES(?,?,?,?,?)
  `,
      )
      .run(parent, objective, state, source, reason).lastInsertRowid,
  );
  log(db, id, source ? "智能体" : "监护人", reason);
  return id;
}

export function completeGoal(db: DB, id: number) {
  db.prepare("UPDATE goals SET state='completed' WHERE id=? AND state IN ('active','paused')").run(id);
}

export function decide(db: DB, g: Goal, action: string, args: string[]) {
  const id = g.id;
  if (action === "cancel" && args.join(" ") !== "confirm")
    return `取消将永久终止此目标及子目标。确认请输入 /aoa:bot goal cancel G${id} confirm`;
  if (action === "revoke") {
    const app = args[0]?.toLowerCase();
    if (args.length !== 1 || !appId.test(app)) {
      const choices = grantedApps(db, id).map((name) => `/aoa:bot goal revoke G${id} ${name}`);
      throw new Error(["请写明应用，格式 /aoa:bot goal revoke G1 应用。", ...choices].join("\n"));
    }
    const changed = db
      .prepare("UPDATE goal_grants SET revoked=? WHERE goal=? AND app=? AND revoked IS NULL")
      .run(Date.now(), id, app);
    if (!changed.changes) {
      // 升级后从未启用的应用，授权还在它自己的表里。先记下撤权，启用时再核对。
      const known =
        apps.get(db)?.has(app) || db.prepare("SELECT 1 FROM goal_grants WHERE app=? LIMIT 1").get(app);
      if (known) throw new Error(`没有可撤回的 ${app} 授权。`);
      requireInstalled(app);
    }
    log(db, id, "监护人", `撤回 ${app} 授权，相关计划停止`, action, app);
  } else {
    if (action !== "cancel" && args.length) throw new Error("多余参数。");
    const transitions: Record<string, Partial<Record<Goal["state"], Goal["state"]>>> = {
      pause: { active: "paused" },
      resume: { paused: "active" },
      cancel: { active: "cancelled", paused: "cancelled" },
      accept: { proposed: "active" },
      reject: { proposed: "rejected" },
    };
    const next = transitions[action]?.[g.state];
    if (!next) throw new Error(`G${id} ${states[g.state]}，不能执行 ${action}。`);
    db.prepare("UPDATE goals SET state=? WHERE id=?").run(next, id);
    if (next === "cancelled")
      db.prepare("UPDATE goal_grants SET revoked=? WHERE goal=? AND revoked IS NULL").run(Date.now(), id);
    log(db, id, "监护人", action === "accept" ? "采纳，未授权" : states[next], action);
    if (next === "cancelled") {
      const children = db
        .prepare(
          `
        UPDATE goals SET state='cancelled' WHERE parent=? AND state IN ('paused','active') RETURNING id
      `,
        )
        .all(id);
      for (const c of children) log(db, Number(c.id), "监护人", `父目标 G${id} 取消`);
    }
  }
}

export function sentence(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= 500 && !/[\x00-\x1f\x7f]/.test(value);
}

export function date(value: unknown) {
  return new Date(Number(value)).toLocaleString("zh-CN");
}

export function brief(g: Goal) {
  const source = g.source ? ` · E${g.source}` : "";
  const parent = g.parent ? `内部试验 · 父目标 G${g.parent}` : "长期目标";
  return `G${g.id} · ${states[g.state]} · ${parent}${source} · ${g.objective}`;
}

function details(db: DB, g: Goal) {
  const lines = [brief(g), `${g.source ? "智能体" : "监护人"}提出 · ${g.reason}`];
  const registry = apps.get(db);
  for (const grant of db.prepare("SELECT * FROM goal_grants WHERE goal=? ORDER BY id DESC").all(g.id)) {
    const app = String(grant.app);
    if (registry?.has(app)) continue;
    const name = appName(app);
    const state =
      grant.revoked !== null ? "已撤回" : Number(grant.expires) <= Date.now() ? "已到期" : "等待启用";
    lines.push(`${name}.${grant.action} · ${state} · 截止 ${date(grant.expires)}`);
  }
  for (const hooks of registry?.values() ?? []) {
    const text = hooks.details(g.id);
    if (text) lines.push(text);
  }
  if (g.state === "proposed") lines.push("采纳只登记目标。规划和试用均需另行授权。");
  for (const c of db.prepare("SELECT * FROM goals WHERE parent=?").all(g.id) as Goal[]) lines.push(brief(c));
  for (const event of db.prepare("SELECT * FROM goal_events WHERE goal=? ORDER BY id DESC LIMIT 4").all(g.id))
    lines.push(`${date(event.created)} · ${event.actor} · ${event.detail}`);
  return lines.join("\n");
}

export function goalSummary(db: DB) {
  const counts = db
    .prepare(
      `
    SELECT count(*) FILTER (WHERE parent IS NULL AND state='active') AS active,
      count(*) FILTER (WHERE state='proposed') AS pending,
      count(*) FILTER (WHERE parent IS NOT NULL AND state='active') AS trials,
      count(*) FILTER (WHERE state='paused') AS paused FROM goals
  `,
    )
    .get()!;
  return `长期目标 ${counts.active} · 自主试验 ${counts.trials} · 暂停 ${counts.paused} · 待采纳 ${counts.pending}`;
}

const appId = /^[a-z][a-z0-9_]*$/;

function requireInstalled(app: string) {
  if (!installed().some((entry) => entry.id === app)) throw new Error(`没有登记应用 ${app}。`);
}

function requireApp(db: DB, app: string) {
  const hooks = apps.get(db)?.get(app);
  if (hooks) return hooks;
  requireInstalled(app);
  throw new Error(`${app} 未启用。`);
}

/** 目标上尚未撤回授权的应用，含已停用或移走的。 */
export function grantedApps(db: DB, goal: number) {
  return db
    .prepare("SELECT DISTINCT app FROM goal_grants WHERE goal=? AND revoked IS NULL ORDER BY app")
    .all(goal)
    .map((row) => String(row.app));
}

/** 已启用应用的授权与反馈写法，供命令补全和提示使用。 */
export function goalUsages(db: DB, kind: "grant" | "feedback") {
  return [...(apps.get(db) ?? [])].flatMap(([app, hooks]) => {
    const usage = hooks[kind]?.usage;
    return usage ? [{ app, usage }] : [];
  });
}

/** 已有反馈可用的动作。没有反馈时不必提示。 */
export function evidenceActions(db: DB) {
  const rows = db.prepare("SELECT DISTINCT app FROM goal_evidence").all();
  return [...new Set(rows.flatMap((row) => apps.get(db)?.get(String(row.app))?.evidence?.actions ?? []))];
}

function missingApp(db: DB, kind: "grant" | "feedback", prefix: string) {
  const choices = goalUsages(db, kind).map(({ app, usage }) => `/aoa:bot goal ${prefix} ${app} ${usage}`);
  const none = `当前没有已启用的应用可以${kind === "grant" ? "授权" : "接收反馈"}。`;
  return new Error(["请写明应用。", ...(choices.length ? choices : [none])].join("\n"));
}

function grant(db: DB, g: Goal, args: string[]) {
  const app = args[0]?.toLowerCase() ?? "";
  if (!appId.test(app)) throw missingApp(db, "grant", `grant G${g.id}`);
  const hooks = requireApp(db, app);
  if (!hooks.grant) throw new Error(`${app} 不接受授权。`);
  if (g.parent || g.state !== "active") throw new Error("请先启用长期目标。");
  return hooks.grant.run(g.id, args.slice(1)) ?? undefined;
}

function feedback(db: DB, args: string[]) {
  const app = args[0]?.toLowerCase() ?? "";
  // 旧写法 feedback G1 …
  if (!appId.test(app) || (/^g\d+$/.test(app) && !apps.get(db)?.has(app)))
    throw missingApp(db, "feedback", "feedback");
  const hooks = requireApp(db, app);
  if (!hooks.feedback) throw new Error(`${app} 不接受反馈。`);
  return hooks.feedback.run(args.slice(1));
}

function evidence(db: DB, id: number) {
  const row = db.prepare("SELECT * FROM goal_evidence WHERE id=?").get(id);
  if (!row) throw new Error(`找不到 E${id}。`);
  return { app: String(row.app), goal: Number(row.goal), body: row.body, created: row.created };
}

function evidenceLine(db: DB, id: number) {
  const { app, goal } = evidence(db, id);
  const hooks = apps.get(db)?.get(app)?.evidence;
  return `E${id} · G${goal} · ${app} · ${hooks ? hooks.summary(id) : "未启用"}`;
}

const eventLine = (e: Record<string, unknown>) => `G${e.goal} · ${date(e.created)} · ${e.actor} · ${e.detail}`;

export function history(db: DB, args: string) {
  const target = /^G(\d+)$/i.exec(args)?.[1];
  if (target) goal(db, Number(target));
  if (args && !target) {
    const id = Number(/^E(\d+)$/i.exec(args)?.[1] ?? NaN);
    if (Number.isNaN(id)) throw new Error("用法 /aoa:bot goal history G1");
    const row = evidence(db, id);
    const hooks = apps.get(db)?.get(row.app)?.evidence;
    if (hooks) return hooks.history(id);
    return [
      evidenceLine(db, id),
      `${date(row.created)} · 用户原话 · ${row.body ?? "已删除"}`,
      `启用 ${row.app} 后可查看完整记录。`,
    ].join("\n");
  }
  const rows = (table: "goal_evidence" | "goal_events") =>
    db.prepare(`SELECT * FROM ${table} WHERE ?1 IS NULL OR goal=?1 ORDER BY id DESC LIMIT 20`).all(target ?? null);
  const feedbacks = rows("goal_evidence").map((row) => evidenceLine(db, Number(row.id)));
  const events = rows("goal_events").map(eventLine);
  return [...feedbacks, ...events].join("\n") || "暂无记录。";
}

const usage = `/aoa:bot goal new 目标 · /aoa:bot goal G1 · /aoa:bot goal pause|resume|accept|reject|cancel G1
/aoa:bot goal revoke G1 应用 · /aoa:bot goal history G1`;

function usages(db: DB) {
  return [
    usage,
    ...goalUsages(db, "grant").map(({ app, usage }) => `/aoa:bot goal grant G1 ${app} ${usage}`),
    ...goalUsages(db, "feedback").map(({ app, usage }) => `/aoa:bot goal feedback ${app} ${usage}`),
    ...[...(apps.get(db)?.values() ?? [])].flatMap((hooks) => hooks.usage ?? []),
  ].join("\n");
}

/** 只查看，不改动。不是查看时返回 undefined。 */
export function goalsView(db: DB, args: string): string | undefined {
  const [action, ref = "", more] = args.trim().split(/\s+/);
  if (more) return;
  if (!action) {
    const rows = db.prepare("SELECT * FROM goals ORDER BY id").all() as Goal[];
    return [goalSummary(db), ...rows.map(brief), usages(db)].join("\n");
  }
  if (action === "history") return history(db, ref);
  if (/^G\d+$/i.test(action) && !ref) return details(db, goal(db, Number(action.slice(1))));
}

export async function goalsCommand(db: DB, args: string): Promise<string> {
  const view = goalsView(db, args);
  if (view !== undefined) return view;
  const [action, ref, ...rest] = args.trim().split(/\s+/);
  if (action === "new" && ref) {
    const objective = [ref, ...rest].join(" ");
    if (!sentence(objective)) throw new Error("请把目标写在一行内，最多 500 字。");
    const id = transaction(db, () => addGoal(db, objective, "active", "设定长期目标"));
    return details(db, goal(db, id));
  }
  if (action === "feedback") return feedback(db, ref ? [ref, ...rest] : []);
  if (/^E\d+$/i.test(ref)) {
    const id = Number(ref.slice(1));
    const { app } = evidence(db, id);
    const hooks = apps.get(db)?.get(app)?.evidence;
    if (!hooks) throw new Error(`E${id} 属于 ${app}，${app} 未启用，请启用后再处理。`);
    return hooks.run(action, id, rest);
  }
  if (!/^G\d+$/i.test(ref)) return usages(db);
  const id = Number(ref.slice(1));
  const result = transaction(db, () => {
    const g = goal(db, id);
    return action === "grant" ? grant(db, g, rest) : decide(db, g, action, rest);
  });
  return result ?? details(db, goal(db, id));
}
