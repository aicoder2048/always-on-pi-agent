import { randomUUID } from "node:crypto";
import type { NewsStore } from "./database/access.ts";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { clean } from "../../runtime/app-api.ts";
import { validateBrief, validateTerms } from "./brief.ts";
import { createProvider, validateFinding, validatePick } from "./provider.ts";
import { openResearch } from "./database/access.ts";
import type { ResearchStore } from "./database/research.ts";
import type { Net } from "./enrich.ts";
import type { Provider, Research, Stage } from "./types.ts";

const newsHelp =
  "主题及公开标题词发往已选公开数据源，材料和写过的主题发往主模型。简报每轮拓展和撰写各 1 次、每源最多检索 4 次，拓展出的搜索词也会发往数据源。检索后读取最热的 Hacker News 帖子，原帖链接的网站自带的摘要和最前面几条评论各最多 10 帖，这些网站会看到来自本机的访问，不带登录信息。指定主题撰写 1 次、每源检索 1 次，中文主题会先用主模型译成英文，给英文网站搜索用。";

function perform(provider: Provider, input: Research, stage: Stage, signal: AbortSignal) {
  switch (stage) {
    case "expand":
      return provider.expand!(input, signal).then(validateTerms);
    case "search":
    case "check":
      return provider.search(input, signal);
    case "pick":
      return provider.pick(input, signal).then((raw) => validatePick(input, raw));
    case "write":
      return input.terms
        ? provider.brief!(input, signal).then((raw) => (raw.kind === "quiet" ? raw : validateBrief(input, raw)))
        : provider.write(input, signal).then((raw) => validateFinding(input, raw));
  }
}

async function execute(store: ResearchStore, provider: Provider, input: Research, signal: AbortSignal) {
  try {
    while (input.next && !signal.aborted) {
      const stage = input.next;
      if (stage !== "expand" && stage !== "search" && !input.sources.length) {
        const reason = input.terms ? "最近 7 天没有新的相关材料。" : "本轮检索没有返回材料。";
        store.saveStage(input, stage, { kind: "quiet", reason });
        return;
      }
      if (!store.beginStage(input, stage)) return;
      const result = await perform(provider, input, stage, signal);
      if (signal.aborted) return;
      store.saveStage(input, stage, result);
    }
  } catch (error) {
    if (signal.aborted) return;
    const message = error instanceof Error ? error.message : "执行失败";
    store.failNews(input, clean(message).slice(0, 320));
  }
}

export function createNews(
  db: NewsStore,
  identityVersion: string,
  injected?: Provider,
  registry?: ModelRegistry,
  net?: Net,
) {
  // 授权要核对当前来源和配置，由引擎处理，数据库层只负责登记。
  const store = openResearch(db, (goal, args) => command("news", `grant G${goal} ${args.join(" ")}`));
  const provider = injected ?? createProvider(db, identityVersion, { registry, net });
  const scope = provider.name;
  const help = [
    newsHelp,
    "数据源 " + (scope || "未配置"),
    provider.model && "主模型 " + provider.model,
    !injected &&
      (process.env.AOA_NEWS_SOURCE !== undefined
        ? "AOA_NEWS_SOURCE 已覆盖文件配置，本次使用直连。"
        : "调研配置见 apps/news/config.json，本机设置见 context/apps/news/config.json。"),
    provider.blocked,
  ]
    .filter(Boolean)
    .join("\n");
  let running: { input: Research; abort: AbortController; work: Promise<void> } | undefined;
  let closed = false;
  let failure: unknown;

  function interrupt() {
    if (running && !store.active(running.input)) running.abort.abort();
  }

  function poll() {
    if (closed) return;
    if (failure) throw failure;
    if (provider.blocked) return;
    store.schedule(scope);
    interrupt();
    if (running) return;
    const input = store.claimNews(scope, !!provider.expand);
    if (!input) return;
    const abort = new AbortController();
    const work = execute(store, provider, input, abort.signal)
      .catch((error) => {
        failure = error;
      })
      .finally(() => {
        running = undefined;
      });
    running = { input, abort, work };
  }

  async function idle() {
    await running?.work;
    if (failure) throw failure;
  }

  function command(
    name: "news" | "interest" | "timer",
    args: string,
    requestId: string = randomUUID(),
    binding?: string,
  ): string {
    if (closed) throw new Error("News 已关闭。");
    const text = store.newsCommand(name, args, requestId, scope, provider.blocked, binding);
    interrupt();
    return clean(name === "news" && args.trim().toLowerCase() === "help" ? text + "\n" + help : text);
  }

  return {
    poll,
    canNotify: (job: number) => !closed && !provider.blocked && store.canNotify(job, scope),
    canNarrate: (job: number) => !closed && !provider.blocked && store.canNarrate(job, scope),
    interrupt,
    idle,
    help,
    adapter: {
      source: scope,
      model: provider.model,
      blocked: provider.blocked ? "News 配置不可用，请在网页「设置」中核对来源与模型。" : undefined,
    },
    command,
    async close() {
      closed = true;
      running?.abort.abort();
      await idle();
    },
  };
}
