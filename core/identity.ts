import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { openDb, transaction } from "../runtime/db.ts";

const memory = "context/memory.db";
const profile = "context/identity.md";
const restore = "请核对工作目录，从同一份备份恢复完整的 context/（数据库、身份文档、会话和词表）。";
const choices = {
  create: "首次使用。可从备份恢复，或创建新的本地身份。",
  adopt: "发现 V1 数据。先退出 Pi 并备份整个 context/ 和 models/，再登记原有身份。",
  resume: "上次登记中断。核对本地文档后继续登记，将保留已有编辑。",
};

export type Identity = {
  agentId: string;
  registeredAt: number;
  origin: "created" | "adopted-v1";
  name: string;
  version: string;
  document: string;
};

function readProfile() {
  if (!existsSync(profile)) throw new Error(`缺少 ${profile}。${restore}`);
  const document = readFileSync(profile, "utf8").trim();
  const [title, ...sections] = document.split(/^##[ \t]+/m);
  const name = title
    .trim()
    .match(/^#\s+([^\n\r]+)$/)?.[1]
    .trim();
  const fields = sections.map((section) => {
    const [heading, ...body] = section.split("\n");
    return body.join("\n").trim() && heading.trim();
  });
  if (!name || !["使命", "原则", "称呼与约定"].every((label) => fields.includes(label))) {
    throw new Error(
      `${profile} 需要一级标题名字和非空的使命、原则、称呼与约定。参照 context/identity.example.md。`,
    );
  }
  const version = createHash("sha256").update(document).digest("hex").slice(0, 12);
  return { name, document, version };
}

function registration(db: DatabaseSync): Pick<Identity, "agentId" | "registeredAt" | "origin"> | undefined {
  const tables = db
    .prepare(
      `SELECT name FROM sqlite_schema
    WHERE type='table' AND name IN ('identity_schema','agent_identity','identity_events')`,
    )
    .all();
  if (!tables.length) return;
  const damaged = `V2 身份登记缺失、损坏或版本不兼容。${restore}`;
  if (tables.length !== 3) throw new Error(damaged);
  const rows = db
    .prepare(
      `
    SELECT agent_id, registered_at, origin FROM agent_identity
    JOIN identity_events USING(agent_id, registered_at, origin)
    WHERE slot=1 AND (SELECT count(*) FROM identity_schema)=1 AND (SELECT version FROM identity_schema)=2
  `,
    )
    .all();
  const row = rows[0];
  if (
    rows.length !== 1 ||
    typeof row.agent_id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(row.agent_id) ||
    typeof row.registered_at !== "number" ||
    !Number.isSafeInteger(row.registered_at) ||
    row.registered_at <= 0 ||
    (row.origin !== "created" && row.origin !== "adopted-v1")
  )
    throw new Error(damaged);
  return { agentId: row.agent_id, registeredAt: row.registered_at, origin: row.origin };
}

/** 用户可以在首次启动前放好应用的配置文件。子目录和最近提示词只会由运行过的应用留下。 */
function appHistory() {
  const root = "context/apps";
  if (!existsSync(root)) return false;
  return readdirSync(root, { withFileTypes: true }).some(
    (app) =>
      app.isDirectory() &&
      readdirSync(`${root}/${app.name}`, { withFileTypes: true }).some(
        (entry) => entry.isDirectory() || entry.name === "last-prompt.md",
      ),
  );
}

function inspectWorkspace(): keyof typeof choices | "ready" {
  if (!existsSync(memory)) {
    if (
      appHistory() ||
      (existsSync("context") &&
        readdirSync("context").some(
          (name) =>
            ["identity.md", "sessions", "last-prompt.md", "reports"].includes(name) ||
            name.startsWith("memory.db-"),
        ))
    )
      throw new Error(`缺少 ${memory}，仍有本地记录。${restore}`);
    return "create";
  }
  const db = new DatabaseSync(memory, { readOnly: true });
  try {
    if (registration(db)) {
      readProfile();
      return "ready";
    }
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='identity_pending'").get()) return "resume";
    if (existsSync(profile) || !db.prepare("SELECT 1 FROM sqlite_schema WHERE name='inbox'").get())
      throw new Error(`无法确认 ${memory} 是原有的 V1 数据库。${restore}`);
    return "adopt";
  } finally {
    db.close();
  }
}

export function inspectIdentity() {
  try {
    return inspectWorkspace();
  } catch (cause) {
    if (cause instanceof Error && !("code" in cause) && !(cause instanceof RangeError)) throw cause;
    throw new Error(`无法读取身份。${cause instanceof Error ? cause.message : cause}。${restore}`, { cause });
  }
}

export function checkIdentityChoice(choice = process.env.AOA_IDENTITY) {
  const state = inspectIdentity();
  if (state !== "ready" && choice !== state)
    throw new Error(`${choices[state]} 确认后运行 AOA_IDENTITY=${state} just aoa`);
  return state;
}

function register(db: DatabaseSync) {
  const existing = registration(db);
  if (existing) return existing;
  const origin = db.prepare("SELECT origin FROM identity_pending").get()?.origin;
  if (origin !== "created" && origin !== "adopted-v1") throw new Error(`无法确认登记来源。${restore}`);
  db.exec(`
    CREATE TABLE identity_schema(version INTEGER PRIMARY KEY);
    INSERT INTO identity_schema VALUES(2);
    CREATE TABLE agent_identity(
      slot INTEGER PRIMARY KEY CHECK(slot=1), agent_id TEXT NOT NULL UNIQUE CHECK(length(agent_id)=36),
      registered_at INTEGER NOT NULL, origin TEXT NOT NULL CHECK(origin IN ('created','adopted-v1'))
    );
    CREATE TABLE identity_events(
      agent_id TEXT PRIMARY KEY, registered_at INTEGER NOT NULL, origin TEXT NOT NULL
    );
  `);
  db.prepare("INSERT INTO agent_identity VALUES (1, ?, ?, ?)").run(randomUUID(), Date.now(), origin);
  db.exec(`
    INSERT INTO identity_events SELECT agent_id, registered_at, origin FROM agent_identity;
    DROP TABLE identity_pending;
  `);
  return registration(db)!;
}

function saveRegistrationOrigin(choice: "create" | "adopt") {
  const path = choice === "create" ? `${memory}.${randomUUID()}.tmp` : memory;
  const db = new DatabaseSync(path);
  try {
    transaction(db, () => {
      db.exec("CREATE TABLE identity_pending(origin TEXT NOT NULL)");
      const origin = choice === "create" ? "created" : "adopted-v1";
      db.prepare("INSERT INTO identity_pending VALUES (?)").run(origin);
    });
  } finally {
    db.close();
  }
  if (path !== memory) {
    linkSync(path, memory);
    unlinkSync(path);
  }
}

function prepareProfile(choice: keyof typeof choices) {
  if (choice !== "resume") saveRegistrationOrigin(choice);
  if (!existsSync(profile)) {
    const example = "context/identity.example.md";
    const template = existsSync(example)
      ? example
      : new URL("../context/identity.example.md", import.meta.url);
    const temp = `${profile}.${randomUUID()}.tmp`;
    writeFileSync(temp, readFileSync(template), { flag: "wx", mode: 0o600 });
    renameSync(temp, profile);
  }
}

export function openIdentity(choice = process.env.AOA_IDENTITY) {
  mkdirSync("context", { recursive: true });
  // 长事务独占单独的文件，Worker 仍能写入学习库。进程中断时 SQLite 自动释放锁。
  const lock = new DatabaseSync("context/host.lock");
  try {
    lock.exec("BEGIN EXCLUSIVE");
  } catch (cause) {
    lock.close();
    throw new Error("工作区已被占用，无法取得运行权。请先退出另一个主进程。", { cause });
  }
  let db: DatabaseSync | undefined;
  function close() {
    try {
      if (db?.isOpen) db.close();
    } finally {
      if (lock.isOpen) lock.close();
    }
  }
  try {
    const state = checkIdentityChoice(choice);
    if (state !== "ready") prepareProfile(state);
    const text = readProfile();
    db = openDb(memory);
    const record = state === "ready" ? registration(db) : transaction(db, () => register(db!));
    if (!record) throw new Error(`身份登记缺失。${restore}`);
    return { db, identity: { ...record, ...text }, close };
  } catch (error) {
    close();
    throw error;
  }
}
