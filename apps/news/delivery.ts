import { appPath } from "../../runtime/capabilities.ts";
import { resolve } from "node:path";
import type { NewsStore } from "./database/access.ts";
import { loadTts, type Tts } from "./config.ts";
import { createArchive } from "./archive.ts";
import type { createNews } from "./engine.ts";
import { servePrivate } from "../../channels/web/index.ts";
import { reportSite } from "./report-site.ts";
import { telegramReceiver } from "./telegram.ts";

export function createDelivery(
  db: NewsStore,
  news: ReturnType<typeof createNews>,
  env: NodeJS.ProcessEnv = process.env,
  channelStatus?: () => string,
) {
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
  let error = "";
  function startSite(domain: string) {
    try {
      archive.publish();
      site = servePrivate(reportSite(db, dir), domain, stop.signal, (value) => {
        origin = value;
      }).catch(() => {
        if (!stop.signal.aborted) error = "私有站点不可用，请检查 Tailscale 域名、登录账号和 443 端口。";
      });
    } catch {
      error = "私有站点启动失败，请检查归档。";
    }
  }
  const problems = () => [ttsError, error].filter(Boolean).join("\n");
  const status = () => [archive.status(), channelStatus?.(), problems()].filter(Boolean).join("\n");
  return {
    startSite,
    telegram: telegramReceiver(db, {
      command: news.command,
      canNotify: news.canNotify,
      audioPending: archive.audioPending,
      origin: () => (archive.published() ? origin : undefined),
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
