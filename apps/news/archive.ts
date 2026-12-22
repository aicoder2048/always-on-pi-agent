import { appPath } from "../../runtime/capabilities.ts";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { NewsStore } from "./database/access.ts";
import { audioStore as openAudioStore } from "./database/access.ts";
import { buildReports } from "./web/reports.ts";
import { narrate } from "./web/tts.ts";
import type { Tts } from "./config.ts";
import type { Block } from "./web/report-page.ts";

type Options = {
  dir?: string;
  tts?: Tts | { enabled: false };
  canNarrate?(job: number): boolean;
};

export function createArchive(db: NewsStore, options: Options = {}) {
  const voice = options.tts?.enabled ? options.tts.voice : "";
  const store = openAudioStore(db, voice, {
    tts: options.tts?.enabled,
    newOnly: options.tts?.enabled ? options.tts.newOnly : undefined,
  });
  return archive(store, voice, options);
}

function archive(audioStore: ReturnType<typeof openAudioStore>, voice: string, options: Options) {
  const dir = resolve(options.dir ?? appPath("news", "reports"));
  const index = join(dir, "index.html");
  const controller = new AbortController();
  const { signal } = controller;
  const queue = new Map<number, Block[]>();
  const { after, latest } = audioStore;
  let version = -1;
  let retry = 0;
  let retryAudio = Infinity;
  let problem = "";
  let active: Promise<void> | undefined;

  // Reports are append-only. Write all articles before switching the public index.
  function publish() {
    const current = latest();
    retryAudio = Infinity;
    const pages = buildReports(dir, audioStore.readReports(), ({ id, job }, hasAudio) => {
      const recorded = audioStore.recording(id);
      const existing = { voice: recorded?.ready === 0 ? recorded.voice : undefined };
      if (!options.tts?.enabled || id <= after) return existing;
      if (hasAudio && recorded?.ready === 0 && (options.tts.newOnly || recorded.voice === voice))
        return existing;
      if (recorded?.voice === voice && recorded.ready > Date.now()) {
        retryAudio = Math.min(retryAudio, recorded.ready);
        return existing;
      }
      if (options.canNarrate && !options.canNarrate(job)) return existing;
      return { pending: true };
    });
    queue.clear();
    for (const { id, blocks, pending } of pages) {
      if (pending) queue.set(id, blocks);
    }
    version = current;
    retry = 0;
    problem = "";
    return index;
  }

  function failed() {
    problem = "归档失败，15 秒后重试";
    retry = Date.now() + 15_000;
    version = -1;
  }

  async function drain() {
    while (queue.size && !signal.aborted) {
      const [id, blocks] = queue.entries().next().value!;
      if (options.canNarrate && !options.canNarrate(audioStore.job(id))) {
        publish();
        continue;
      }
      try {
        await narrate(dir, id, voice, signal, blocks);
      } catch {
        if (signal.aborted) return;
        audioStore.mark(id, Date.now() + 3_600_000);
        publish();
        continue;
      }
      if (signal.aborted) return;
      audioStore.mark(id, 0);
      publish();
    }
  }

  function ensurePublished() {
    if (signal.aborted || Date.now() < retry) return false;
    try {
      if (latest() !== version || Date.now() >= retryAudio || !existsSync(index)) publish();
      return true;
    } catch {
      failed();
      return false;
    }
  }

  function poll() {
    if (ensurePublished() && !active && queue.size) {
      active = drain()
        .catch(failed)
        .finally(() => {
          active = undefined;
        });
    }
  }

  return {
    ensurePublished,
    poll,
    publish,
    async idle() {
      await active;
    },
    async close() {
      controller.abort();
      await active;
    },
    status() {
      const audio = options.tts?.enabled
        ? `Edge 语音 ${voice} · ${options.tts.newOnly ? "仅新简报" : "含历史简报"} · 待合成 ${queue.size}${retryAudio < Infinity ? " · 有录音失败，一小时后重试" : ""}`
        : "浏览器朗读";
      return `简报归档 · ${problem || index} · ${audio}`;
    },
    published() {
      return version === latest() && !problem && existsSync(index);
    },
    audioPending(id: number) {
      return (
        !signal.aborted && !problem && !!options.tts?.enabled && id > after && (id > version || queue.has(id))
      );
    },
  };
}
