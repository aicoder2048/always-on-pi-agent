import type { DatabaseSync } from "node:sqlite";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  listMemory,
  readMemory,
  writeMemory,
  type MemoryKind,
} from "../core/memory.ts";

const MemoryKindSchema = Type.Union([
  Type.Literal("instructions"),
  Type.Literal("index"),
  Type.Literal("reported"),
  Type.Literal("note"),
  Type.Literal("progress"),
]);

export function createMemoryTools(
  db: DatabaseSync,
  opts?: { allowWrite?: boolean },
): ToolDefinition[] {
  const listTool = defineTool({
    name: "memory_list",
    label: "列出长期记忆",
    description: "列出长期记忆条目（只返回路径、类型、摘要和更新时间，不含正文）。可按 kind 筛选。",
    parameters: Type.Object({
      kind: Type.Optional(MemoryKindSchema),
    }),
    async execute(_callId, { kind }, signal) {
      signal?.throwIfAborted();
      const entries = listMemory(db, kind as MemoryKind | undefined);
      const text = entries.length
        ? entries
            .map((e) =>
              e.summary
                ? `- ${e.path} [${e.kind}]: ${e.summary}`
                : `- ${e.path} [${e.kind}]`,
            )
            .join("\n")
        : "（暂无匹配的记忆条目）";
      return { content: [{ type: "text", text }], details: { count: entries.length } };
    },
  });

  const readTool = defineTool({
    name: "memory_read",
    label: "读取长期记忆",
    description: "按路径读取一条长期记忆的完整内容。",
    parameters: Type.Object({
      path: Type.String({ minLength: 1 }),
    }),
    async execute(_callId, { path }, signal) {
      signal?.throwIfAborted();
      const entry = readMemory(db, path);
      if (!entry) {
        return {
          content: [{ type: "text", text: `未找到记忆：${path}` }],
          details: { found: false } as { found: boolean; kind?: MemoryKind; updated?: number },
        };
      }
      const header = entry.summary
        ? `# ${entry.path} [${entry.kind}]\n摘要：${entry.summary}\n\n`
        : `# ${entry.path} [${entry.kind}]\n\n`;
      return {
        content: [{ type: "text", text: header + entry.content }],
        details: { found: true, kind: entry.kind, updated: entry.updated },
      };
    },
  });

  const tools: ToolDefinition[] = [listTool, readTool];

  if (opts?.allowWrite) {
    const writeTool = defineTool({
      name: "memory_write",
      label: "写入长期记忆",
      description:
        "新增或更新一条长期记忆（如 note、progress、instructions、index、reported）。每次都要遵守的长期指令必须写到 instructions.md，索引写到 index.md，写到其他路径不会自动带上。单条上限 16KB。",
      parameters: Type.Object({
        path: Type.String({ minLength: 1 }),
        kind: MemoryKindSchema,
        summary: Type.Optional(Type.String()),
        content: Type.String(),
      }),
      async execute(_callId, { path, kind, summary, content }, signal) {
        signal?.throwIfAborted();
        writeMemory(db, {
          path,
          kind: kind as MemoryKind,
          summary,
          content,
        });
        return {
          content: [{ type: "text", text: `已写入记忆：${path} [${kind}]` }],
          details: { path, kind },
        };
      },
    });
    tools.push(writeTool);
  }

  return tools;
}
