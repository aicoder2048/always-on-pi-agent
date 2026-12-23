import * as code from "../apps/words/index.ts";
import type { createWordsWeb } from "../apps/words/database/words-web.ts";
import type { HostContext, LiveApp } from "../runtime/app-api.ts";
import { openApp } from "../runtime/capabilities.ts";
import { transaction } from "../runtime/db.ts";
import { readManifest } from "../runtime/registry.ts";
import { openSessionHost, type HostOptions } from "../runtime/session-host.ts";

const words = { ...code, ...readManifest("words") };

type Options = Omit<HostOptions, "open"> & {
  unit: HostContext["unit"];
  /** 试验计划器替身，省略时与正式一样保持冻结。 */
  double?: unknown;
  /** 与 Words 一起在场的其他应用。 */
  others?: LiveApp[];
  /** 启动后可包装应用，例如把工具改成重复派单。 */
  wrap?(app: LiveApp): LiveApp;
};

/** 不经 Pi 界面，用正式的应用入口把 Words 接到主会话。停用 Words 时只有会话。 */
export async function openWordsSession({ unit, double, others = [], wrap = (app) => app, ...options }: Options) {
  const stop = new AbortController();
  let app: ReturnType<typeof openApp> | undefined;
  let live: readonly LiveApp[] = [];
  let closing: Promise<void> | undefined;
  const host = await openSessionHost({
    ...options,
    open(sessions) {
      if (process.env.AOA_WORDS === "off") return others;
      app = transaction(options.db, () =>
        openApp(options.db, words, stop.signal, {
          unit,
          double,
          sessions: sessions(words.id),
          show: options.show,
          notify: (message, level) => options.ctx.ui.notify(message, level),
        }),
      );
      return (live = [wrap(app), ...others]);
    },
  });
  /** 打开一项未读结果，按输出编号，省略时为最早的一项。 */
  function openNext(output?: number) {
    const mail = output
      ? options.db.prepare("SELECT job_id FROM outbox WHERE id=? AND status='unread'").get(output)
      : options.db
          .prepare("SELECT job_id FROM outbox WHERE status='unread' AND app IN (SELECT value FROM json_each(?)) ORDER BY id")
          .get(JSON.stringify(live.map(({ id }) => id)));
    return host.result(Number(mail?.job_id));
  }
  return {
    ...host,
    live,
    openNext,
    web: app?.web as ReturnType<typeof createWordsWeb> | undefined,
    telegram: app?.telegram,
    activity: () => ({ ...host.activity(), answering: !!app?.status?.() }),
    decided: (id: number, approve: boolean) => app!.decided!(id, approve),
    close: () =>
      (closing ??= (async () => {
        stop.abort();
        await host.close();
        await app?.close();
      })()),
  };
}
