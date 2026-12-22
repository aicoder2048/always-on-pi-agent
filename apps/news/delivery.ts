import { appPath } from "../../runtime/capabilities.ts";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { NewsStore } from "./database/access.ts";
import { loadTts, type Tts } from "./config.ts";
import { createArchive } from "./archive.ts";
import type { createNews } from "./engine.ts";
import { servePrivate } from "../../channels/web/index.ts";
import { reportSite } from "./report-site.ts";
import { parseTelegram } from "../../channels/telegram/config.ts";
import { createTelegram } from "./telegram.ts";

export function createDelivery(
  db: NewsStore,
  news: ReturnType<typeof createNews>,
  env: NodeJS.ProcessEnv = process.env,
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
  let telegram: ReturnType<typeof createTelegram> | undefined;
  let error = "";
  if (env.AOA_NEWS_TELEGRAM === "on") {
    try {
      const path = env.AOA_NEWS_CHANNELS || "context/channels.json";
      const config = parseTelegram(JSON.parse(readFileSync(path, "utf8")).telegram);
      telegram = createTelegram(db, config, {
        command: news.command,
        canNotify: news.canNotify,
        audioPending: archive.audioPending,
        origin: () => (archive.published() ? origin : undefined),
      });
      if (config.tailscaleReports && config.notify) {
        archive.publish();
        site = servePrivate(reportSite(db, dir), config.tailscaleReports, stop.signal, (value) => {
          origin = value;
        }).catch(() => {
          if (!stop.signal.aborted) error = "私有站点不可用，请检查 Tailscale 域名、登录账号和 443 端口。";
        });
      }
    } catch {
      error = telegram
        ? "私有站点启动失败，请检查归档。"
        : "Telegram 未启动，请检查渠道配置文件、白名单及凭据。";
    }
  }
  const problems = () => [ttsError, error].filter(Boolean).join("\n");
  const status = () => [archive.status(), telegram?.status(), problems()].filter(Boolean).join("\n");
  return {
    archive: reportSite(db, dir, archive.ensurePublished),
    status,
    error: problems,
    poll() {
      archive.poll();
      telegram?.poll();
    },
    async idle() {
      await Promise.all([archive.idle(), telegram?.idle()]);
    },
    async close() {
      stop.abort();
      await Promise.all([archive.close(), telegram?.close(), site]);
    },
  };
}
