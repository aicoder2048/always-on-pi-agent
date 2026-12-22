import type { DatabaseSync as DB, SQLOutputValue } from "node:sqlite";
import { transaction } from "../runtime/db.ts";

export type Goal = {
  id: number;
  parent: number | null;
  objective: string;
  state: keyof typeof states;
  source: number | null;
  reason: string;
};

export type Planner = (prompt: string, evidenceId: number) => Promise<string>;

const states = {
  proposed: "待采纳",
  active: "进行中",
  paused: "已暂停",
  cancelled: "已取消",
  rejected: "已拒绝",
  completed: "已结束",
};

type GoalApp = {
  change(goal: number, action: string): void;
  details(goal: number, enabled: boolean): string | undefined;
  history?(args: string): string;
  evidence?(action: string, ref: string, args: string[], planner: Planner, enabled: boolean): Promise<string>;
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

/** 版本 2 · 反馈改由公共表发号。旧列 goals.evidence 带着指向 Words 的外键，保留但不再写入。 */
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

/** 保存一条反馈并发放 E 编号。原话只存在这里，应用按编号保存自己的细节。 */
export function addEvidence(db: DB, app: string, goal: number, body: string, revision?: number) {
  const row = db
    .prepare("INSERT INTO goal_evidence(app,goal,body,revision,created) VALUES(?,?,?,?,?)")
    .run(app, goal, body, revision ?? null, Date.now());
  return Number(row.lastInsertRowid);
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
  if (action === "grant") {
    if (g.parent || g.state !== "active") throw new Error("请先启用长期目标。");
    if (args.length !== 2 || !args.every((a) => /^[1-9]\d{0,3}$/.test(a)))
      throw new Error("用法 /aoa:goals grant G1 有效天数 规划次数（均为 1 到 9999 的整数）");
    if (db.prepare("SELECT 1 FROM goal_grants WHERE goal=? AND app='words' AND revoked IS NULL").get(id))
      throw new Error("请先 revoke 原授权。旧计划不会继承新授权。");
    const [days, calls] = args.map(Number);
    db.prepare("INSERT INTO goal_grants(goal,expires,calls) VALUES(?,?,?)").run(
      id,
      Date.now() + days * 86400000,
      calls,
    );
    log(db, id, "监护人", `授权 Words，${days} 天，规划 ${calls} 次`);
    return;
  }
  if (action === "cancel" && args.join(" ") !== "confirm")
    return `取消将永久终止此目标及子目标。确认请输入 /aoa:goals cancel G${id} confirm`;
  if (action === "revoke") {
    const app = args[0]?.toLowerCase() ?? "words";
    if (args.length > 1 || !/^[a-z][a-z0-9-]*$/.test(app))
      throw new Error("用法 /aoa:goals revoke G1 [应用编号]");
    const changed = db
      .prepare("UPDATE goal_grants SET revoked=? WHERE goal=? AND app=? AND revoked IS NULL")
      .run(Date.now(), id, app);
    const deferUntilGrantImport = app === "news" && !apps.get(db)?.has(app);
    if (!changed.changes && !deferUntilGrantImport) throw new Error(`没有可撤回的 ${app} 授权。`);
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

function details(db: DB, g: Goal, enabled: boolean) {
  const lines = [brief(g), `${g.source ? "智能体" : "监护人"}提出 · ${g.reason}`];
  const registry = apps.get(db);
  for (const grant of db.prepare("SELECT * FROM goal_grants WHERE goal=? ORDER BY id DESC").all(g.id)) {
    const app = String(grant.app);
    if (registry?.has(app)) continue;
    const name = app[0].toUpperCase() + app.slice(1);
    const state =
      grant.revoked !== null ? "已撤回" : Number(grant.expires) <= Date.now() ? "已到期" : "等待启用";
    lines.push(`${name}.${grant.action} · ${state} · 截止 ${date(grant.expires)}`);
  }
  for (const hooks of registry?.values() ?? []) {
    const text = hooks.details(g.id, enabled);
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

export function history(db: DB, args: string) {
  const app = apps.get(db)?.get("words");
  if (app?.history) return app.history(args);
  if (args) return "请启用 Words 查看反馈和试验记录。";
  return (
    db
      .prepare("SELECT * FROM goal_events ORDER BY id DESC LIMIT 20")
      .all()
      .map((e) => `G${e.goal} · ${date(e.created)} · ${e.actor} · ${e.detail}`)
      .join("\n") || "暂无记录。"
  );
}

const usage = `/aoa:goals new 目标 · /aoa:goals G1 · /aoa:goals pause|resume|accept|reject|cancel G1
/aoa:goals revoke G1 [应用编号]（默认 Words，撤回 News 用 /aoa:goals revoke G1 news）`;

export async function goalsCommand(
  db: DB,
  args: string,
  planner: Planner,
  wordsEnabled: boolean,
): Promise<string> {
  const [action, ref, ...rest] = args.trim().split(/\s+/);
  if (!action) {
    const rows = db.prepare("SELECT * FROM goals ORDER BY id").all() as Goal[];
    return [goalSummary(db), ...rows.map(brief), usage, apps.get(db)?.get("words")?.usage]
      .filter(Boolean)
      .join("\n");
  }
  if (/^G\d+$/i.test(action) && !ref) return details(db, goal(db, Number(action.slice(1))), wordsEnabled);
  if (action === "new" && ref) {
    const objective = [ref, ...rest].join(" ");
    if (!sentence(objective)) throw new Error("请把目标写在一行内，最多 500 字。");
    const id = transaction(db, () => addGoal(db, objective, "active", "设定长期目标"));
    return details(db, goal(db, id), wordsEnabled);
  }
  if (/^E\d+$/i.test(ref) || action === "feedback") {
    const app = apps.get(db)?.get("words");
    if (!app?.evidence) return "请启用 Words 处理反馈。";
    return app.evidence(action, ref, rest, planner, wordsEnabled);
  }
  if (!/^G\d+$/i.test(ref)) return usage;
  const id = Number(ref.slice(1));
  const result = transaction(db, () => decide(db, goal(db, id), action, rest));
  return result ?? details(db, goal(db, id), wordsEnabled);
}
