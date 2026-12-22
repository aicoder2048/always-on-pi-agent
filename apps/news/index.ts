import { createDelivery } from "./delivery.ts";
import type { createNews } from "./engine.ts";
import type { Provider } from "./types.ts";
import { briefPanel } from "./brief-panel.ts";
import { startNews, type NewsRuntime } from "./database/start.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export const id = "news";
export const version = 2;
export const capabilities = ["jobs", "mail", "files", "tts", "model", "telegram", "web"];
export const channels = ["tui", "telegram", "web"];
export const jobKinds = ["news"];
export { briefPanel };
export function mount() {
  let runtime: ReturnType<typeof startNews>;
  let delivery: ReturnType<typeof createDelivery> | undefined;
  let news: ReturnType<typeof createNews> | undefined;
  function stats() {
    const { active, unread, reports, interests, timers } = runtime.panel();
    return [
      `News · ${active} 项调研中 · ${unread} 份未读 · ${reports} 份简报`,
      `${interests} 个活跃兴趣 · ${timers.active} 个时段运行中 · ${timers.paused} 个暂停`,
      news!.adapter.blocked,
    ]
      .filter(Boolean)
      .join("\n");
  }

  return {
    stats,
    timerSummary: () => runtime.timerSummary(),
    start(database: NewsRuntime, ctx: ExtensionContext, version: string, provider?: Provider) {
      runtime = startNews(database, version, provider, ctx.modelRegistry);
      news = runtime.news;
    },
    connect(ctx: ExtensionContext, offline: boolean, channelStatus?: () => string) {
      delivery = runtime.connect(offline, channelStatus);
      if (delivery.error()) ctx.ui.notify(delivery.error(), "warning");
    },
    telegram: () => delivery!.telegram,
    startSite: (domain: string) => delivery!.startSite(domain),
    poll() {
      news?.poll();
      delivery?.poll();
    },
    grant: (goal: string, scope: string) => news!.command("news", `grant ${goal} ${scope}`),
    resolve: (job: string) => news!.command("news", `resolve ${job} confirm`),
    interrupt: () => news?.interrupt(),
    close: () => Promise.all([news?.close(), delivery?.close()]),
    web: () => runtime.web(delivery!.archive, delivery!.status),
    summary() {
      const { active, unread, timers } = runtime.panel();
      const blocked = news!.adapter.blocked;
      return {
        text: `${active} 项调研中 · ${unread} 份未读${blocked ? " · 配置待核对" : ""}`,
        timers,
      };
    },
  };
}
