import type { NewsStore } from "./database/access.ts";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "@earendil-works/pi-ai";
import { agentName, fillTemplate, readModel, readText } from "../../runtime/app-api.ts";
import { providerStore } from "./database/access.ts";
import { modelInput, validateFinding, validatePick } from "./planner.ts";

import { briefInput, expandInput, validateBrief, validateQuery, validateTerms } from "./brief.ts";
import { enrich, type Net } from "./enrich.ts";
import { routes, searchRoutes, searchTerms } from "./research.ts";
import { loadRetrieval } from "./retrieval.ts";
import type { Provider, Research } from "./types.ts";
export { validatePick, validateFinding } from "./planner.ts";

type Options = { registry?: ModelRegistry; fixtures?: boolean; net?: Net };

async function localRegistry(signal: AbortSignal) {
  const { ModelRuntime, ModelRegistry } = await import("@earendil-works/pi-coding-agent");
  return new ModelRegistry(await ModelRuntime.create({ allowModelNetwork: false, signal }));
}

export function createProvider(db: NewsStore, identity: string, options: Options = {}): Provider {
  return provider(providerStore(db), identity, options);
}

function provider(store: ReturnType<typeof providerStore>, identity: string, options: Options): Provider {
  let targets: ReturnType<typeof routes> = [];
  let registry = options.registry;
  let model = "";
  const templates = { translate: "", expand: "", brief: "", pick: "", write: "" };

  function resolve(models: ModelRegistry) {
    const [path, level] = model.split(":");
    const split = path.indexOf("/");
    const target = models.find(path.slice(0, split), path.slice(split + 1));
    if (!target) throw new Error("Pi 找不到 News 主模型，请检查 core/models/main-agent.md。");
    if (!models.hasConfiguredAuth(target)) throw new Error("News 主模型缺少凭据，请先在 Pi 登录或配置密钥。");
    return { target, reasoning: level === "off" ? undefined : (level as ThinkingLevel) };
  }

  let blocked: string | undefined;
  try {
    if (!options.fixtures) targets = routes(loadRetrieval());
    model = readModel();
    for (const stage of ["translate", "expand", "brief", "pick", "write"] as const) {
      const path = `apps/news/prompts/${stage}.md`;
      templates[stage] = fillTemplate(
        readText(path).trim(),
        /\{(智能体名字)\}/gu,
        { 智能体名字: agentName },
        path,
      );
    }
    if (Object.values(templates).some((text) => !text)) throw new Error("缺少 News 提示词。");
    if (registry) resolve(registry);
  } catch (e) {
    blocked = e instanceof Error ? e.message : "无法读取 News 配置。";
  }

  async function ready(input: Research, signal: AbortSignal) {
    if (blocked) throw new Error(blocked);
    signal.throwIfAborted();
    registry ??= await localRegistry(signal);
    signal.throwIfAborted();
    if (input.grant && !store.active(input)) throw new Error("News 授权已失效。");
    return { models: registry, ...resolve(registry) };
  }

  async function ask<T>(
    stage: keyof typeof templates,
    input: Research,
    signal: AbortSignal,
    validate: (input: Research, raw: unknown) => T,
  ) {
    const { models, target, reasoning } = await ready(input, signal);
    signal.throwIfAborted();
    const inputs = {
      translate: ({ topic }: Research) => JSON.stringify({ topic }),
      expand: expandInput,
      brief: briefInput,
      pick: modelInput,
      write: modelInput,
    };
    const prompt = inputs[stage](input);
    const systemPrompt = templates[stage];
    const call = store.startCall(
      {
        role: "planner",
        agent: "researcher",
        app: "news",
        reference: String(input.job),
        identity,
        context:
          "News · " +
          { translate: "译题", expand: "拓展", brief: "简报", pick: "选题", write: "撰写" }[stage] +
          " · 材料 " +
          input.sources.map((s) => s.id).join(","),
      },
      { model, systemPrompt, prompt, tools: [] },
    );
    const timeout = AbortSignal.timeout(120_000);
    let result;
    try {
      result = await models
        .streamSimple(
          target,
          {
            systemPrompt,
            messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
          },
          {
            signal: AbortSignal.any([signal, timeout]),
            transport: "sse",
            timeoutMs: 120_000,
            maxRetries: 0,
            maxTokens: Math.min(target.maxTokens || 8192, 8192),
            cacheRetention: "none",
            disableContinuation: true,
            reasoning,
          },
        )
        .result();
    } catch {
      call.finish(signal.aborted ? "已中止" : "失败");
      signal.throwIfAborted();
      throw new Error("News 主模型请求失败，请检查凭据、连接和额度。");
    }
    if (signal.aborted || timeout.aborted || result?.stopReason !== "stop") {
      call.finish(signal.aborted ? "已中止" : "失败");
      signal.throwIfAborted();
      throw new Error(
        timeout.aborted ? "News 主模型超时。" : "News 主模型请求未完成，请检查凭据、连接和额度。",
      );
    }
    let raw: unknown;
    try {
      const text = result.content
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("");
      if (text.length > 16384 || result.content.some((p) => p.type === "toolCall")) throw new Error();
      raw = JSON.parse(text);
    } catch {
      call.finish("格式错误");
      throw new Error("News 主模型未返回受限的 JSON 对象。");
    }
    try {
      const result = validate(input, raw);
      call.finish("已返回");
      return result;
    } catch (error) {
      call.finish("校验失败");
      throw error;
    }
  }

  /** 中文主题在英文网站上搜不到东西，先译成英文搜索词。译不出来就用原文，不耽误调研。 */
  async function translate(input: Research, signal: AbortSignal) {
    const { topic, terms, pick } = input;
    if (terms || pick || !/\p{Script=Han}/u.test(topic) || !targets.some((route) => route.english)) return;
    try {
      return await ask("translate", input, signal, (_, raw) => validateQuery(raw));
    } catch {
      signal.throwIfAborted();
    }
  }

  const sources = targets.map((route) => route.name);
  const name = options.fixtures ? "fixtures" : sources.join(",");
  return {
    name,
    model,
    blocked,
    async search(input, signal) {
      if (options.fixtures) throw new Error("固定材料模式禁止联网检索。");
      await ready(input, signal);
      signal.throwIfAborted();
      const stage = input.pick ? "check" : "search";
      store.beginFetch(input, stage, sources);
      const { items, batches } = input.terms
        ? await searchTerms(input, signal, targets)
        : await searchRoutes(input, signal, targets, await translate(input, signal));
      store.endFetch(input, stage, batches);
      const errors = batches.map((b) => b.error).filter(Boolean);
      if (!items.length && errors.length) throw new Error(errors.join(" · "));
      return input.terms ? enrich(items, signal, options.net) : items;
    },
    expand: (input, signal) => ask("expand", input, signal, (_, raw) => validateTerms(raw)),
    brief: (input, signal) => ask("brief", input, signal, validateBrief),
    pick: (input, signal) => ask("pick", input, signal, validatePick),
    write: (input, signal) =>
      ask("write", input, signal, (research, raw) => {
        const finding = validateFinding(research, raw);
        if (finding.kind === "report" && !finding.article) throw new Error("主模型返回的简报缺少文章正文。");
        return finding;
      }),
  };
}
