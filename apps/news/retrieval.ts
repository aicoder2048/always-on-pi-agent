import { readNewsConfig } from "./config.ts";
import { parseSources, type SourceName } from "./sources.ts";

export type Retrieval = {
  engine: "last30days" | "native";
  sources: SourceName[];
  agentReach: boolean;
};

export function parseRetrieval(value: unknown): Retrieval {
  if (
    typeof value !== "object" ||
    !value ||
    Object.keys(value).some((k) => !["engine", "sources", "agentReach"].includes(k)) ||
    !("engine" in value) ||
    (value.engine !== "last30days" && value.engine !== "native") ||
    !("agentReach" in value) ||
    typeof value.agentReach !== "boolean" ||
    !("sources" in value) ||
    !Array.isArray(value.sources) ||
    !value.sources.every((s) => typeof s === "string" && !s.includes(","))
  )
    throw new Error("News 调研配置无效。");
  return {
    engine: value.engine,
    sources: parseSources(value.sources.join(",")),
    agentReach: value.agentReach,
  };
}

export function loadRetrieval(): Retrieval {
  const legacy = process.env.AOA_NEWS_SOURCE;
  if (legacy !== undefined) return { engine: "native", sources: parseSources(legacy), agentReach: false };
  const { config, path } = readNewsConfig();
  try {
    const { tts: _tts, ...retrieval } = config;
    return parseRetrieval(retrieval);
  } catch {
    throw new Error(
      `请检查 ${path}。engine 选 last30days 或 native，sources 选 hn、devto、v2ex、juejin、youtube、reddit、x、xiaohongshu 的非空子集，agentReach 填 true 或 false。`,
    );
  }
}
