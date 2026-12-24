import { createHash } from "node:crypto";
import type { DatabaseSync as DB } from "node:sqlite";

export type Request = {
  model: string;
  systemPrompt: string;
  tools: string[];
  prompt?: string;
};

type Source = {
  role: "main" | "worker" | "planner" | "classifier";
  agent?: string;
  app?: string;
  reference: string;
  context: string;
  identity?: string;
};

export type LastPromptRecord = {
  agent_key: string;
  call_id: number;
  ref: string;
  role: string;
  app: string;
  model: string;
  system_version: string;
  prompt_version: string | null;
  identity_version: string | null;
  context: string;
  tools: string;
  system_prompt: string;
  user_prompt: string;
  started: number;
};

function version(text: string) {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function hasLastPromptsTable(db: DB) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='last_prompts'").get();
}

export function startCall(db: DB, source: Source, request: Request) {
  const { reference, role, context, identity, agent, app } = source;
  const { systemPrompt, model, prompt, tools } = request;
  const now = Date.now();
  const sysVersion = version(systemPrompt);
  const promptVersion = prompt ? version(prompt) : null;
  const toolsText = tools.join(", ");
  const id = db
    .prepare(
      `
    INSERT INTO model_calls(ref,role,model,system_version,prompt_version,identity_version,context,tools,started)
    VALUES (?,?,?,?,?,?,?,?,?)
  `,
    )
    .run(
      reference,
      role,
      model,
      sysVersion,
      promptVersion,
      identity ?? null,
      context,
      toolsText,
      now,
    ).lastInsertRowid;
  if (hasLastPromptsTable(db)) {
    const agentKey = (agent ?? role).toLowerCase();
    db.prepare(
      `
      INSERT OR REPLACE INTO last_prompts(
        agent_key, call_id, ref, role, app, model, system_version, prompt_version,
        identity_version, context, tools, system_prompt, user_prompt, started
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `,
    ).run(
      agentKey,
      Number(id),
      reference,
      role,
      app ?? "",
      model,
      sysVersion,
      promptVersion,
      identity ?? null,
      context,
      toolsText,
      systemPrompt,
      prompt ?? "",
      now,
    );
  }
  return {
    tool(name: string, state: string) {
      db.prepare("UPDATE model_calls SET events=events||? WHERE id=?").run(` · ${name} ${state}`, id);
    },
    finish(state: string) {
      db.prepare("UPDATE model_calls SET state=? WHERE id=?").run(state, id);
    },
  };
}

export function lastPrompt(db: DB, agentKey: string): LastPromptRecord | undefined {
  if (!hasLastPromptsTable(db)) return undefined;
  return db
    .prepare("SELECT * FROM last_prompts WHERE agent_key=?")
    .get(agentKey.toLowerCase()) as LastPromptRecord | undefined;
}

export function allLastPrompts(db: DB): LastPromptRecord[] {
  if (!hasLastPromptsTable(db)) return [];
  return db
    .prepare("SELECT * FROM last_prompts ORDER BY started DESC, call_id DESC")
    .all() as LastPromptRecord[];
}

export type Call = ReturnType<typeof startCall>;

type Describe = (ref: string, status: string) => string[];
const descriptions = new WeakMap<DB, Map<string, Describe>>();
export function registerJobDetails(db: DB, app: string, describe: Describe) {
  const hooks = descriptions.get(db) ?? new Map();
  hooks.set(app, describe);
  descriptions.set(db, hooks);
}

export function forgetJobDetails(db: DB, app: string) {
  descriptions.get(db)?.delete(app);
}

export function callHistory(db: DB, args: string) {
  if (!/^(?:#?\d+|main|classifier)$/i.test(args))
    return "用法 /aoa:agent log 任务号 · /aoa:agent log main · /aoa:agent log classifier";
  const role = args.toLowerCase();
  const ref = args.replace(/^#/, "").toUpperCase();
  const rows = role === "main" || role === "classifier"
    ? db.prepare("SELECT * FROM model_calls WHERE role=? ORDER BY id DESC LIMIT 8").all(role)
    : db.prepare("SELECT * FROM model_calls WHERE ref=? ORDER BY id").all(ref);
  const lines: string[] = [];
  if (/^\d+$/.test(ref)) {
    const job = db.prepare("SELECT app,kind,status,attempts FROM inbox WHERE id=?").get(ref);
    if (!job) return "没有这个任务。";
    const describe = descriptions.get(db)?.get(String(job.app));
    if (describe) lines.push(...describe(ref, String(job.status)));
    const linked =
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name='sm_refs'").get() &&
      db.prepare("SELECT session_id FROM sm_refs WHERE ref=?").get("job:" + ref);
    lines.push(`#${ref} · ${job.kind} · ${job.status} · ${job.attempts} 次`);
    const outputs = db.prepare("SELECT kind,status FROM outbox WHERE job_id=? ORDER BY id").all(ref);
    lines.push(
      [
        linked ? "会话 " + linked.session_id : "Outbox",
        ...outputs.map((row) => `${row.kind} ${row.status}`),
      ].join(" · "),
    );
  }
  if (!rows.length) lines.push("调用详情未记录。");
  for (const row of rows) {
    lines.push(
      `调用 ${row.id} · ${row.role} · ${row.model} · ${row.state} · ${new Date(Number(row.started)).toLocaleString("zh-CN")}`,
      `系统提示词 ${row.system_version}` +
        (row.identity_version ? ` · 身份 ${row.identity_version}` : "") +
        (row.prompt_version ? ` · 任务提示词 ${row.prompt_version}` : ""),
      `上下文 ${row.context}`,
      `工具 ${row.tools || "无"}${row.events}`,
    );
  }
  return lines.join("\n");
}
