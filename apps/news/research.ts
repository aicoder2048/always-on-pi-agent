import { createHash } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { hits, request, type Hit, type SourceName } from "./sources.ts";
import { last30days } from "./skills/last30days/index.ts";
import { agentReach, ReachError } from "./skills/agent-reach/index.ts";
import type { Retrieval } from "./retrieval.ts";
import type { Research, Source } from "./types.ts";
export { parseSources } from "./sources.ts";

export function normalize(text: string) {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function plain(value: unknown, limit: number) {
  if (typeof value !== "string") return "";
  return stripVTControlCharacters(value.slice(0, limit * 8))
    .replace(/<[^>]*>/g, " ")
    .replace(/[\p{C}\s]+/gu, " ")
    .trim()
    .slice(0, limit);
}

function origin(raw: unknown, fallback: string) {
  if (typeof raw !== "string" || raw.length > 1024) return fallback;
  try {
    const link = new URL(raw);
    if (!["https:", "http:"].includes(link.protocol) || link.username || link.password) return fallback;
    link.hash = "";
    for (const key of [...link.searchParams.keys()]) {
      if (/^(utm_|fbclid$|gclid$)/i.test(key)) link.searchParams.delete(key);
    }
    return link.href;
  } catch {
    return fallback;
  }
}

function query(input: Research) {
  const { pick, topic } = input;
  if (!topic.trim() || topic.length > 256 || /[\p{Cc}\p{Cf}]/u.test(topic))
    throw new Error("检索主题无效或过长。");
  if (!pick) return topic;
  if (pick.kind === "wait" || input.direct) throw new Error("不允许补查。");
  const leads = input.sources.filter((s) => pick.leads.includes(s.id));
  const approved = normalize(topic).split(" ");
  const words = leads
    .flatMap((s) => normalize(s.title).split(" "))
    .filter((word) => word.length >= 3 && word.length <= 24 && !approved.includes(word));
  const question = normalize(pick.kind === "new" ? pick.question : input.question!.question);
  const token = words.find((word) => question.includes(word)) ?? words[0];
  return token ? topic + " " + token : topic;
}

type Candidate = Omit<Source, "id">;
class SourceError extends Error {}

async function readBody(response: Response) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new SourceError("检索失败，HTTP " + response.status);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const part of response.body) {
    size += part.byteLength;
    if (size > 512 * 1024) throw new SourceError("响应超过 512 KiB。");
    chunks.push(Buffer.from(part));
  }
  return Buffer.concat(chunks).toString();
}

async function nativeSearch(
  name: SourceName,
  term: string,
  end: number,
  signal: AbortSignal,
): Promise<Hit[]> {
  const start = end - 30 * 86_400;
  const { url, init } = request(name, term, start, end);
  const timeout = AbortSignal.timeout(15_000);
  let body: string;
  try {
    const response = await fetch(url, {
      ...init,
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.any([signal, timeout]),
    });
    body = await readBody(response);
  } catch (e) {
    if (e instanceof SourceError) throw e;
    throw new SourceError(timeout.aborted ? "检索超时。" : "无法连接。");
  }
  try {
    return hits(name, JSON.parse(body));
  } catch {
    throw new SourceError("返回格式错误。");
  }
}

type Route = {
  name: string;
  source?: SourceName;
  search(term: string, end: number, signal: AbortSignal): Promise<Hit[]>;
};

export function routes(config: Retrieval): Route[] {
  const skill = config.engine === "last30days";
  const targets: Route[] = config.sources.map((source) => ({
    name: skill ? "last30days/" + source : source,
    source,
    search: (term, end, signal) => (skill ? last30days : nativeSearch)(source, term, end, signal),
  }));
  if (config.agentReach) targets.push({ name: "agent-reach/exa", search: agentReach });
  return targets;
}

const domains = {
  hn: "news.ycombinator.com",
  devto: "dev.to",
  v2ex: "www.v2ex.com",
  juejin: "juejin.cn",
};

function materials(route: Route, results: Hit[], end: number) {
  const items: Candidate[] = [];
  for (const hit of results.slice(0, 8)) {
    const title = plain(hit.title, 200);
    const url = origin(hit.url, "");
    if (
      !title ||
      !url ||
      (hit.at === null && route.source) ||
      (hit.at !== null && !Number.isSafeInteger(hit.at))
    )
      throw new SourceError("返回格式错误。");
    if (route.source && new URL(url).origin !== "https://" + domains[route.source])
      throw new SourceError("返回了未经允许的站点。");
    if (hit.at !== null && (hit.at < end - 30 * 86400 || hit.at > end)) continue;
    const excerpt = plain(hit.text, 800) || "仅标题 " + title;
    items.push({
      title,
      url,
      origin: origin(hit.origin, url),
      published: hit.at === null ? null : new Date(hit.at * 1000).toISOString(),
      fetched: Date.now(),
      excerpt,
      fingerprint: createHash("sha256").update(normalize(excerpt)).digest("hex"),
    });
  }
  return items;
}

export type Batch = { name: string; ids: string[]; error?: string };

function keys(s: Candidate) {
  return [s.url, s.origin, s.fingerprint];
}

export async function searchRoutes(input: Research, signal: AbortSignal, targets: Route[]) {
  signal.throwIfAborted();
  const term = query(input);
  const end = Math.floor(input.now / 1000);
  const batches = await Promise.all(
    targets.map(async (route): Promise<Batch & { candidates: Candidate[] }> => {
      const { name } = route;
      try {
        const results = await route.search(term, end, signal);
        return { name, candidates: materials(route, results, end), ids: [] };
      } catch (error) {
        signal.throwIfAborted();
        const detail =
          error instanceof SourceError || error instanceof ReachError
            ? error.message
            : route.source
              ? "检索失败，请检查 Python 3 和数据源连接。"
              : "检索失败，请检查 agent-reach 和 Exa。";
        return { name, candidates: [], ids: [], error: name + " " + detail };
      }
    }),
  );
  signal.throwIfAborted();
  const seen = new Set(input.sources.flatMap(keys));
  const items: Source[] = [];
  while (items.length < 8 && batches.some((batch) => batch.candidates.length)) {
    for (const batch of batches) {
      while (batch.candidates.length) {
        const item = batch.candidates.shift()!;
        const identifiers = keys(item);
        if (identifiers.some((key) => seen.has(key))) continue;
        for (const key of identifiers) seen.add(key);
        const id = "S" + (input.sources.length + items.length + 1);
        items.push({ id, ...item });
        batch.ids.push(id);
        break;
      }
      if (items.length === 8) break;
    }
  }
  return { items, batches: batches.map(({ name, ids, error }) => ({ name, ids, error })) };
}

export function searchSources(input: Research, signal: AbortSignal, sources: SourceName[]) {
  return searchRoutes(input, signal, routes({ engine: "native", sources, agentReach: false }));
}

export async function searchHN(input: Research, signal: AbortSignal): Promise<Source[]> {
  const { items, batches } = await searchSources(input, signal, ["hn"]);
  if (batches[0].error) throw new Error(batches[0].error);
  return items;
}
