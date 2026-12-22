import { appPath } from "../../runtime/capabilities.ts";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { NewsStore } from "./database/access.ts";
import { loadTts, type Tts } from "./config.ts";
import { createArchive } from "./archive.ts";
import type { createNews } from "./engine.ts";
import { servePrivate } from "../../channels/web/index.ts";
import { reportSite } from "./report-site.ts";
import { telegramReceiver } from "./telegram.ts";

export type DeliveryOptions = {
  channelStatus?: () => string;
  warn?: (message: string) => void;
  serve?: typeof servePrivate;
  retryDelayMs?: number;
};

export function createDelivery(
  db: NewsStore,
  news: ReturnType<typeof createNews>,
  env: NodeJS.ProcessEnv = process.env,
  channelStatus?: (() => string) | DeliveryOptions,
) {
  const opts: DeliveryOptions =
    typeof channelStatus === "function" ? { channelStatus } : (channelStatus ?? {});
  const serve = opts.serve ?? servePrivate;
  const retryDelayMs = opts.retryDelayMs ?? 15_000;
  const dir = resolve(appPath("news", "reports"));
  let tts: Tts | undefined;
  let ttsError = "";
  if (env.AOA_NEWS_TTS !== "off") {
    try {
      tts = loadTts(env);
    } catch (error) {
      ttsError = error instanceof Error ? error.message : "News 语音配置无效。";
    }
  }
  const archive = createArchive(db, {
    dir,
    canNarrate: news.canNarrate,
    tts: tts ?? { enabled: false },
  });
  const stop = new AbortController();
  let site: Promise<void> | undefined;
  let origin: string | undefined;
  let siteStarting = false;
  let error = "";
  let lastWarned = "";
  function reportSiteError(message: string) {
    error = message;
    if (message && message !== lastWarned) {
      lastWarned = message;
      opts.warn?.(message);
    }
  }
  function startSite(domain: string) {
    try {
      archive.publish();
    } catch {
      reportSiteError("私有站点启动失败，请检查归档。");
      return;
    }
    siteStarting = true;
    const publishedSite = reportSite(db, dir, archive.ensurePublished);
    site = (async () => {
      while (!stop.signal.aborted) {
        try {
          await serve(publishedSite, domain, stop.signal, (value) => {
            origin = value;
            if (value) {
              siteStarting = false;
              error = "";
              lastWarned = "";
            }
          });
          if (stop.signal.aborted) return;
          origin = undefined;
          siteStarting = false;
          reportSiteError("私有站点已断开，正在尝试重新连接 Tailscale。");
        } catch {
          if (stop.signal.aborted) return;
          origin = undefined;
          siteStarting = false;
          reportSiteError("私有站点不可用，请检查 Tailscale 域名、登录账号和 443 端口。");
        }
        try {
          await sleep(retryDelayMs, undefined, { signal: stop.signal });
        } catch {
          return;
        }
      }
    })();
  }
  const problems = () => [ttsError, error].filter(Boolean).join("\n");
  const status = () => [archive.status(), opts.channelStatus?.(), problems()].filter(Boolean).join("\n");
  return {
    startSite,
    telegram: telegramReceiver(db, {
      command: news.command,
      canNotify: news.canNotify,
      audioPending: archive.audioPending,
      origin: () => (origin && archive.ensurePublished() && archive.published() ? origin : undefined),
      sitePending: () => siteStarting && !origin && !error,
      siteError: () => error,
    }),
    archive: reportSite(db, dir, archive.ensurePublished),
    status,
    error: problems,
    poll: archive.poll,
    idle: archive.idle,
    async close() {
      stop.abort();
      await Promise.all([archive.close(), site]);
    },
  };
}
