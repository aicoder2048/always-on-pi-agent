import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { connection, type Store } from "../../../runtime/storage.ts";
import { migrateFiles } from "../../../runtime/migrate.ts";
import { registerJobDetails } from "../../../runtime/calls.ts";
import { panel, jobDetails, timerSummary } from "./panel.ts";
import { createNews } from "../engine.ts";
import { createDelivery } from "../delivery.ts";
import { newsWeb } from "./web.ts";
import type { PrivateSite } from "../../../channels/web/index.ts";
import type { Provider } from "../types.ts";

export type NewsRuntime = Store<"news">;
export function startNews(
  store: NewsRuntime,
  version: string,
  provider: Provider | undefined,
  models: ModelRegistry,
) {
  const db = connection(store, "news");
  migrateFiles(db, "news", { "context/reports": "reports" });
  const news = createNews(store, version, provider, models);
  registerJobDetails(db, "news", (ref, status) => jobDetails(db, ref, status));
  return {
    news,
    connect(offline: boolean, channelStatus?: () => string, warn?: (message: string) => void) {
      return createDelivery(
        store,
        news,
        offline || provider ? { AOA_NEWS_TTS: "off" } : process.env,
        { channelStatus, warn },
      );
    },
    panel: () => panel(db),
    timerSummary: () => timerSummary(db),
    web: (archive: PrivateSite, status: () => string) => newsWeb(db, news, archive, status),
  };
}
