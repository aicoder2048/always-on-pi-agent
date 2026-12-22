import { notices } from "./database/access.ts";
import type { NewsStore } from "./database/access.ts";
import type { Receiver } from "../../channels/telegram/index.ts";
import { accept, type Hooks } from "./telegram/commands.ts";
import { completion } from "./telegram/completion.ts";

export function telegramReceiver(db: NewsStore, hooks: Hooks): Receiver {
  const store = notices(db);
  return {
    app: "news",
    help: "News · /news 主题 · /interest list · /timer list · /reports · /status",
    origin: hooks.origin,
    accept: (input) => accept(store, hooks, input),
    finished: store.finished,
    scheduled: store.scheduled,
    message({ kind, job, manager, site, body }) {
      if (job !== null && !hooks.canNotify(job)) return false;
      if (kind === "done" && job !== null) return completion(store, job, hooks, site, manager);
      if (kind === "index")
        return {
          text: site ? `📚 查看历史报告\n${site}/index.html` : "私有网页暂不可用，请在 Pi 中用 /aoa:news open 查看简报。",
        };
      if (kind === "reply") return { text: body };
      return false;
    },
  };
}
