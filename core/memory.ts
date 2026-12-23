import type { DatabaseSync } from "node:sqlite";
import { notes as coreNotes } from "./notes.ts";

export type MemoryKind = "instructions" | "index" | "reported" | "note" | "progress";

export type MemoryLoadMode = "full" | "summary" | "none";

export type MemoryEntry = {
  path: string;
  kind: MemoryKind;
  summary: string;
  content: string;
  updated: number;
};

export const MEMORY_KINDS: readonly MemoryKind[] = [
  "instructions",
  "index",
  "reported",
  "note",
  "progress",
];

export const MAX_MEMORY_BYTES = 16 * 1024;
const MAX_REPORTED_ENTRY_CHARS = 500;
const MAX_PATH_LENGTH = 256;
const REPORTED_PATH = "reported.md";
const INSTRUCTIONS_PATH = "instructions.md";
const INDEX_PATH = "index.md";

const KIND_SET = new Set<string>(MEMORY_KINDS);
const SAFE_SEGMENT = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

function hasTable(db: DatabaseSync, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
}

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  return !!db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name=?").get(table, column);
}

function assertValidPath(path: string): void {
  if (typeof path !== "string" || path.length === 0 || path.length > MAX_PATH_LENGTH) {
    throw new Error(`Invalid memory path: must be 1..${MAX_PATH_LENGTH} characters.`);
  }
  if (path.includes("\0") || path.includes("\\")) {
    throw new Error(`Invalid memory path "${path}": illegal character.`);
  }
  if (path.startsWith("/") || path.endsWith("/")) {
    throw new Error(`Invalid memory path "${path}": must be a relative path.`);
  }
  const segments = path.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || !SAFE_SEGMENT.test(seg)) {
      throw new Error(`Invalid memory path "${path}": unsafe path segment "${seg}".`);
    }
  }
}

function assertValidKind(kind: string): asserts kind is MemoryKind {
  if (!KIND_SET.has(kind)) {
    throw new Error(`Invalid memory kind "${kind}". Expected one of: ${MEMORY_KINDS.join(", ")}.`);
  }
}

function toEntry(row: Record<string, unknown>): MemoryEntry {
  return {
    path: String(row.path),
    kind: String(row.kind) as MemoryKind,
    summary: String(row.summary),
    content: String(row.content),
    updated: Number(row.updated),
  };
}

export function installMemory(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_memory (
      path TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK(kind IN ('instructions','index','reported','note','progress')),
      summary TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL,
      updated INTEGER NOT NULL
    );
  `);
}

export function writeMemory(
  db: DatabaseSync,
  entry: { path: string; kind: MemoryKind; summary?: string; content: string; now?: number },
): void {
  assertValidPath(entry.path);
  assertValidKind(entry.kind);
  const bytes = Buffer.byteLength(entry.content, "utf8");
  if (bytes > MAX_MEMORY_BYTES) {
    throw new Error(
      `Memory entry "${entry.path}" exceeds ${MAX_MEMORY_BYTES} bytes (got ${bytes}).`,
    );
  }
  installMemory(db);
  const summary = (entry.summary ?? "").replace(/\s+/g, " ").trim();
  const updated = entry.now ?? Date.now();
  db.prepare(
    `
    INSERT INTO agent_memory (path, kind, summary, content, updated)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(path) DO UPDATE SET
      kind = excluded.kind,
      summary = excluded.summary,
      content = excluded.content,
      updated = excluded.updated
    `,
  ).run(entry.path, entry.kind, summary, entry.content, updated);
}

export function readMemory(db: DatabaseSync, path: string): MemoryEntry | undefined {
  if (!hasTable(db, "agent_memory")) return undefined;
  const row = db
    .prepare("SELECT path, kind, summary, content, updated FROM agent_memory WHERE path=?")
    .get(path) as Record<string, unknown> | undefined;
  return row ? toEntry(row) : undefined;
}

export function listMemory(db: DatabaseSync, kind?: MemoryKind): MemoryEntry[] {
  if (!hasTable(db, "agent_memory")) return [];
  const rows = kind
    ? db
        .prepare(
          "SELECT path, kind, summary, content, updated FROM agent_memory WHERE kind=? ORDER BY path ASC",
        )
        .all(kind)
    : db
        .prepare("SELECT path, kind, summary, content, updated FROM agent_memory ORDER BY path ASC")
        .all();
  return (rows as Record<string, unknown>[]).map(toEntry);
}

export function memoryLoadMode(entry: Pick<MemoryEntry, "path" | "kind">): MemoryLoadMode {
  if (entry.path === INSTRUCTIONS_PATH || entry.path === INDEX_PATH || entry.path === REPORTED_PATH) {
    return "full";
  }
  if (entry.kind === "note" || entry.kind === "progress") {
    return "summary";
  }
  return "none";
}

export function isBaselineKind(kind: MemoryKind): boolean {
  return kind === "instructions" || kind === "index" || kind === "reported";
}

export function deleteMemory(db: DatabaseSync, path: string): boolean {
  if (!hasTable(db, "agent_memory")) return false;
  const result = db.prepare("DELETE FROM agent_memory WHERE path=?").run(path);
  return Number(result.changes) > 0;
}

export function suggestMemoryPaths(db: DatabaseSync, query: string, limit = 5): string[] {
  const q = query.trim().toLowerCase();
  if (!q || limit <= 0) return [];
  const scored: Array<{ path: string; score: number }> = [];
  for (const entry of listMemory(db)) {
    const p = entry.path.toLowerCase();
    if (p === q) continue;
    const base = p.split("/").pop() ?? p;
    let score = 0;
    if (p.startsWith(q)) score = 3;
    else if (base.startsWith(q)) score = 2;
    else if (p.includes(q) || q.includes(p)) score = 1;
    if (score > 0) scored.push({ path: entry.path, score });
  }
  return scored
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
    .slice(0, limit)
    .map((item) => item.path);
}

export function indexMentionsPath(db: DatabaseSync, path: string): boolean {
  if (!path) return false;
  const index = readMemory(db, INDEX_PATH);
  if (!index?.content) return false;
  return index.content.includes(path);
}

function truncateChars(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return chars.slice(0, Math.max(0, maxChars - 1)).join("") + "…";
}

export function recordReported(
  db: DatabaseSync,
  text: string,
  ref?: string,
  maxEntries = 20,
): void {
  const limit = Math.max(1, Math.floor(maxEntries));
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return;
  const cleanText = truncateChars(normalized, MAX_REPORTED_ENTRY_CHARS);
  const now = Date.now();
  const cleanRef = ref ? truncateChars(ref.replace(/\s+/g, " ").trim(), 120) : "";
  const tag = cleanRef ? ` (${cleanRef})` : "";
  const line = `- [${new Date(now).toISOString()}]${tag} ${cleanText}`;

  const existing = readMemory(db, REPORTED_PATH);
  const lines = existing
    ? existing.content
        .split(/\r?\n/)
        .map((l) => l.trimEnd())
        .filter(Boolean)
    : [];
  lines.push(line);

  let kept = lines.slice(-limit);
  let content = kept.join("\n");
  while (kept.length > 1 && Buffer.byteLength(content, "utf8") > MAX_MEMORY_BYTES) {
    kept = kept.slice(1);
    content = kept.join("\n");
  }
  while (Buffer.byteLength(content, "utf8") > MAX_MEMORY_BYTES) {
    content = truncateChars(content, Math.floor(Array.from(content).length / 2));
  }

  writeMemory(db, {
    path: REPORTED_PATH,
    kind: "reported",
    summary: `最近 ${kept.length} 条已汇报事项`,
    content,
    now,
  });
}

function readSafeCoreNotes(db: DatabaseSync): Array<[string, string]> {
  if (!hasTable(db, "notes") || !hasColumn(db, "notes", "app")) return [];
  return Object.entries(coreNotes(db)).filter(([key, value]) => key !== "name" && value.trim().length > 0);
}

export function loadMemoryBaseline(db: DatabaseSync): string {
  const sections: string[] = [];

  if (hasTable(db, "agent_memory")) {
    const entries = listMemory(db);
    const byPath = new Map(entries.map((entry) => [entry.path, entry]));

    const instructions = byPath.get(INSTRUCTIONS_PATH);
    if (instructions && memoryLoadMode(instructions) === "full" && instructions.content.trim()) {
      sections.push(`### 长期指令 (${INSTRUCTIONS_PATH})\n${instructions.content.trim()}`);
    }

    const index = byPath.get(INDEX_PATH);
    if (index && memoryLoadMode(index) === "full" && index.content.trim()) {
      sections.push(`### 记忆索引 (${INDEX_PATH})\n${index.content.trim()}`);
    }

    const indexed = entries.filter((entry) => memoryLoadMode(entry) === "summary");
    if (indexed.length > 0) {
      const lines = indexed.map((entry) =>
        entry.summary ? `- ${entry.path}: ${entry.summary}` : `- ${entry.path}`,
      );
      sections.push(`### 可查阅记忆\n${lines.join("\n")}`);
    }

    const reported = byPath.get(REPORTED_PATH);
    if (reported && memoryLoadMode(reported) === "full" && reported.content.trim()) {
      sections.push(`### 最近已汇报 (${REPORTED_PATH})\n${reported.content.trim()}`);
    }
  }

  const noteEntries = readSafeCoreNotes(db);
  if (noteEntries.length > 0) {
    const lines = noteEntries.map(([key, value]) => `- ${key}: ${value}`);
    sections.push(`### 核心记忆\n${lines.join("\n")}`);
  }

  return sections.join("\n\n");
}
