import type { DatabaseSync } from "node:sqlite";
export type EventSource = "user" | "remote" | "job" | "timer" | "system";
export type FileRef = { piId: string; relativePath: string };
export type Attempt = { sessionId: number; eventId: number; runId: string };
export type Message = { eventId: number; text: string };
export type Preview = Message & { role: "user" | "assistant" | "context" };
export type Reply = { entryId: string; text: string };
export type History = {
  applied: number[];
  completed: (Attempt & Reply)[];
  preview: Preview[];
};
export type Run = Attempt & {
  root: string;
  file?: FileRef;
  reserve(file: FileRef): void;
  context: Message[];
  text: string;
  eventIds?: number[];
  messages?: { eventId: number; text: string; source?: string }[];
  signal: AbortSignal;
  delta(text: string): void;
};
export interface Runtime {
  inspect(root: string, file: FileRef, sessionId?: number): History | undefined;
  run(req: Run): Promise<Reply>;
}
export type Notice = Attempt & {
  type: "start" | "delta" | "completed" | "interrupted" | "failed";
  text: string;
  eventIds?: number[];
};
export type Summary = {
  id: number;
  title: string;
  updatedAt: number;
  unread: number;
  interrupted?: number;
  storage: "draft" | "reserved" | "ready" | "unavailable";
};
export type Snapshot = { selectedId?: number; sessions: Summary[]; running?: Attempt; queued: number };
export type Options = { db: DatabaseSync; root: string; runtime: Runtime };
