import { openStore, unavailable, type Input } from "./store.ts";
import type { Attempt, FileRef, History, Notice, Options, Preview, Runtime, Snapshot } from "./types.ts";

export * from "./types.ts";

export async function createPiRuntime(options: import("./pi-runtime.ts").PiOptions): Promise<Runtime> {
  return (await import("./pi-runtime.ts")).createPiRuntime(options);
}

export function openSessionManager({ db, root, runtime }: Options) {
  const store = openStore(db);
  const listeners = new Set<(notice: Notice) => void>();
  let active: { attempt: Attempt; controller: AbortController; userCancelled: boolean } | undefined;
  let draining: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  let requested = false;
  let retry: NodeJS.Timeout | undefined;
  /** 领取失败后等多久再试。0 表示上次领取成功。 */
  let retryMs = 0;

  function write<T>(body: () => T) {
    if (closing) throw new Error("会话管理器已关闭。");
    return store.atomic(body);
  }

  function inspect(id: number): { file?: FileRef; history?: History } {
    const row = store.session(id);
    if (row.storage_state === "draft") return {};
    const file = { piId: row.pi_id!, relativePath: row.pi_file! };
    let history: History;
    try {
      const found = runtime.inspect(root, file, id);
      if (!found) {
        if (row.storage_state === "reserved") return {};
        throw unavailable(id);
      }
      history = found;
      store.verify(id, history);
    } catch {
      store.atomic(() => store.storage(id, "unavailable"));
      throw unavailable(id);
    }
    if (row.storage_state !== "ready") store.atomic(() => store.storage(id, "ready"));
    return { file, history };
  }

  function preview(id: number) {
    const { history } = inspect(id);
    const { last_seen_event_id: seen } = store.session(id);
    const records: Preview[] = [...(history?.preview ?? [])];
    const applied = new Set(history?.applied);
    for (const item of store.pending(id)) {
      if (!applied.has(item.eventId)) records.push({ ...item, role: "context" });
    }
    const existingUser = new Set(records.filter((m) => m.role === "user").map((m) => m.eventId));
    for (const paused of store.interrupted(id)) {
      if (!existingUser.has(paused.eventId)) {
        records.push({ ...paused, role: "user" });
        existingUser.add(paused.eventId);
      }
    }
    records.sort((a, b) => a.eventId - b.eventId);
    const last = records.findLast((m) => m.role !== "context")?.eventId;
    return records.filter((m) => m.eventId === last || m.eventId > seen);
  }

  function notify(notice: Notice) {
    for (const fn of listeners) {
      try {
        fn(notice);
      } catch (error) {
        // 界面失败不改变已提交的事件。未确认的回复仍能从 preview 读取。
        console.error(error);
      }
    }
  }

  function settle(
    attempt: Attempt,
    status: "interrupted" | "failed" | "stopped",
    error: string,
    recovery = false,
    userAborted = false,
  ) {
    let history: History | undefined;
    let inspectFailed = false;
    try {
      history = inspect(attempt.sessionId).history;
    } catch (cause) {
      inspectFailed = true;
      status = "interrupted";
      error = String(cause);
    }
    if (!recovery && userAborted && !inspectFailed) {
      const toolUsed = history?.toolUsedRuns?.includes(attempt.runId) ?? false;
      status = toolUsed ? "interrupted" : "stopped";
      if (status === "stopped") error = "已停止。";
    }
    // 只有文件中的完成标记能确认这次尝试。异常也可能发生在写完标记之后。
    return store.atomic(() => store.finish(attempt, history, status, error, recovery, userAborted));
  }

  async function execute(
    attempt: Attempt,
    text: string,
    eventIds?: number[],
    messages?: { eventId: number; text: string; source?: string }[],
  ) {
    const { sessionId, eventId } = attempt;
    const controller = new AbortController();
    const { signal } = controller;
    const runState = { attempt, controller, userCancelled: false };
    active = runState;
    const valid = () => !signal.aborted && active?.attempt === attempt;
    const ids = eventIds ? { eventIds } : {};
    let status: "interrupted" | "failed" = "interrupted";
    let error = "运行未写入完成标记，请检查会话。";
    try {
      const { file } = inspect(sessionId);
      const context = store.pending(sessionId, eventId);
      const stoppedNotice = Boolean(store.session(sessionId).stop_notice);
      notify({ ...attempt, ...ids, type: "start", text });
      signal.throwIfAborted();
      await runtime.run({
        ...attempt,
        text,
        eventIds,
        messages,
        ...(stoppedNotice ? { stoppedNotice: true } : {}),
        context,
        file,
        signal,
        root,
        reserve(location) {
          if (!valid()) throw new Error("运行已结束。");
          store.atomic(() => store.reserve(sessionId, location));
        },
        delta(chunk) {
          if (valid()) notify({ ...attempt, ...ids, type: "delta", text: chunk });
        },
      });
    } catch (cause) {
      if (!signal.aborted && !(cause instanceof Error && cause.name === "InterruptedError"))
        status = "failed";
      error = signal.aborted ? "运行已取消。" : String(cause);
    } finally {
      active = undefined;
    }
    try {
      const userAborted = runState.userCancelled && !closing;
      notify({ ...attempt, ...ids, ...settle(attempt, status, error, false, userAborted) });
    } catch (cause) {
      // 确认失败时保留 running，重启核对标记，不能重试工具。
      notify({ ...attempt, ...ids, type: "interrupted", text: `保存失败，请重启。 ${cause}` });
    }
  }

  async function drain() {
    while (!closing) {
      if (db.isTransaction) {
        await new Promise((done) => setTimeout(done, 10));
        continue;
      }
      requested = false;
      const next = store.atomic(store.claim);
      retryMs = 0;
      if (!next) return;
      const { text, eventIds, messages, ...attempt } = next;
      await execute(attempt, text, eventIds, messages);
    }
  }

  function wake() {
    // 调用方可能还在事务中。只在事务结束后从库里重新领取。
    requested = true;
    if (draining || closing) return;
    clearTimeout(retry);
    draining = Promise.resolve()
      .then(drain)
      .catch((error) => {
        if (!retryMs) console.error(error);
        retryMs = Math.min(retryMs * 2 || 500, 30_000);
        if (!closing) retry = setTimeout(wake, retryMs).unref();
      })
      .finally(() => {
        draining = undefined;
        if (requested) wake();
      });
  }

  for (const { id, storage } of store.snapshot().sessions) {
    if (storage === "draft") continue;
    try {
      inspect(id);
    } catch {
      // 单个损坏的历史不阻止其他会话恢复。
    }
  }
  for (const attempt of store.running()) settle(attempt, "interrupted", "上次运行意外结束。", true);
  wake();

  return {
    ensure: (ref: string, title: string, kind?: string) => write(() => store.ensure(ref, title, kind)),
    lookup: store.lookup,
    bind: (ref: string, id: number) => write(() => store.bind(ref, id)),
    select(id: number) {
      inspect(id);
      write(() => store.select(id));
    },
    snapshot(): Snapshot {
      const snapshot = store.snapshot();
      if (active) snapshot.running = { ...active.attempt };
      return snapshot;
    },
    accept(input: Input) {
      const eventId = write(() => store.accept(input));
      if (input.kind === "input") wake();
      return eventId;
    },
    preview,
    reply(id: number, eventId: number) {
      const target = store.replyTarget(id, eventId);
      const completed = inspect(id).history?.completed;
      if (!completed) return undefined;
      if (!target) {
        return completed.find((reply) => reply.sessionId === id && reply.eventId === eventId)?.text;
      }
      return completed.find(
        (reply) =>
          reply.sessionId === id &&
          (reply.eventId === target.eventId ||
            (target.entryId != null && reply.entryId === target.entryId)),
      )?.text;
    },
    isFollower: store.isFollower,
    hasRunnableQueued: store.hasRunnableQueued,
    noteWake: (runId: string, note: string) => store.setWakeNote(runId, note),
    wakes: (limit?: number) => store.wakes(limit),
    seen: (id: number, eventId: number) => write(() => store.seen(id, eventId)),
    resolve(eventId: number) {
      write(() => store.resolve(eventId));
      wake();
    },
    subscribe(fn: (notice: Notice) => void) {
      if (closing) throw new Error("会话管理器已关闭。");
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    cancel(runId: string) {
      if (active?.attempt.runId === runId) {
        active.userCancelled = true;
        active.controller.abort();
      }
    },
    close() {
      if (!closing) {
        closing = Promise.resolve(draining).finally(() => listeners.clear());
        active?.controller.abort();
        clearTimeout(retry);
      }
      return closing;
    },
  };
}
