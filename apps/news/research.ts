import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { hits, isSite, request, StopError, type ApiName, type Hit, type SourceName } from "./sources.ts";
import { last30days } from "./skills/last30days/index.ts";
import { youtube } from "./skills/last30days/youtube.ts";
import { agentReach } from "./skills/agent-reach/index.ts";
import { siteSearch } from "./skills/agent-reach/sites.ts";
import { heatTotal, TITLE_ONLY } from "./heat.ts";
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

export async function readBody(response: Response) {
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
  name: ApiName,
  term: string,
  end: number,
  signal: AbortSignal,
  days = 30,
): Promise<Hit[]> {
  const start = end - days * 86_400;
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

export type Route = {
  name: string;
  source?: SourceName;
  /** 英文网站，中文主题要换成英文再搜。 */
  english?: boolean;
  /** 连续查询之间的间隔，给会限流的来源用。 */
  pauseMs?: number;
  search(term: string, end: number, signal: AbortSignal, days?: number): Promise<Hit[]>;
};

export function routes(config: Retrieval): Route[] {
  const skill = config.engine === "last30days";
  const targets = config.sources.map((source): Route => {
    if (source === "youtube") return { name: "last30days/youtube", source, search: youtube };
    if (isSite(source))
      return { name: "agent-reach/" + source, source, english: source === "reddit", search: (...args) => siteSearch(source, ...args) };
    return {
      name: skill ? "last30days/" + source : source,
      source,
      english: source === "hn" || source === "devto",
      ...(source === "devto" && { pauseMs: 1000 }),
      search: (term, end, signal, days) => (skill ? last30days : nativeSearch)(source, term, end, signal, days),
    };
  });
  if (config.agentReach) targets.push({ name: "agent-reach/exa", pauseMs: 2000, search: agentReach });
  return targets;
}

const domains = {
  hn: "news.ycombinator.com",
  devto: "dev.to",
  v2ex: "www.v2ex.com",
  juejin: "juejin.cn",
  youtube: "www.youtube.com",
  reddit: "www.reddit.com",
  x: "x.com",
  xiaohongshu: "www.xiaohongshu.com",
};

function materials(route: Route, results: Hit[], end: number, days = 30) {
  const items: Candidate[] = [];
  for (const hit of results.slice(0, days === 30 ? 8 : 20)) {
    const title = plain(hit.title, 200);
    const url = origin(hit.url, "");
    if (
      !title ||
      !url ||
      (hit.at === null && route.source && !isSite(route.source)) ||
      (hit.at !== null && !Number.isSafeInteger(hit.at))
    )
      throw new SourceError("返回格式错误。");
    if (route.source && new URL(url).origin !== "https://" + domains[route.source])
      throw new SourceError("返回了未经允许的站点。");
    if (hit.at !== null && (hit.at < end - days * 86400 || hit.at > end)) continue;
    const excerpt = plain(hit.text, 800) || TITLE_ONLY + title;
    items.push({
      title,
      url,
      origin: origin(hit.origin, url),
      published: hit.at === null ? null : new Date(hit.at * 1000).toISOString(),
      fetched: Date.now(),
      excerpt,
      fingerprint: createHash("sha256").update(normalize(excerpt)).digest("hex"),
      ...(hit.heat !== undefined && { heat: hit.heat }),
    });
  }
  return items;
}

export type Batch = { name: string; ids: string[]; error?: string; note?: string };

function keys(s: Candidate) {
  return [s.url, s.origin, s.fingerprint];
}

function failure(route: Route, error: unknown) {
  const detail =
    error instanceof SourceError || error instanceof StopError
      ? error.message
      : route.source
        ? "检索失败，请检查 Python 3 和数据源连接。"
        : "检索失败，请检查 agent-reach 和 Exa。";
  return route.name + " " + detail;
}

const FRESH_DAYS = 7;
const BRIEF_SOURCES = 24;

const filler = new Set(["a", "an", "and", "for", "in", "of", "on", "the", "to"]);
const singular = (word: string) => word.replace(/ies$/, "y").replace(/(?<=[^s]{2})s$/, "");

/** 站内搜索会放宽匹配，热门但无关的内容要挡在外面。三个词以上允许缺一个，中文按字面匹配。 */
function matches(term: string, { title, excerpt }: Candidate) {
  const text = normalize(title + " " + excerpt);
  const words = new Set(text.split(" ").map(singular));
  const all = normalize(term).split(" ");
  const parts = all.some((part) => !filler.has(part)) ? all.filter((part) => !filler.has(part)) : all;
  const found = parts.filter((part) =>
    /\p{Script=Han}/u.test(part) ? text.includes(part) : words.has(singular(part)),
  );
  return found.length >= (parts.length > 2 ? parts.length - 1 : parts.length);
}

/** 简报检索。每个来源依次查各组词，来源之间并行。各组轮流入选，组内热度高的在前。 */
export async function searchTerms(input: Research, signal: AbortSignal, targets: Route[]) {
  signal.throwIfAborted();
  const terms = input.terms ?? [];
  const end = Math.floor(input.now / 1000);
  const results = await Promise.all(
    targets.map(async (route) => {
      const groups: Candidate[][] = [];
      const errors: string[] = [];
      for (const [i, term] of terms.entries()) {
        signal.throwIfAborted();
        if (i && route.pauseMs) await sleep(route.pauseMs, undefined, { signal });
        try {
          const hits = await route.search(term, end, signal, FRESH_DAYS);
          groups.push(
            materials(route, hits, end, FRESH_DAYS)
              .filter((item) => item.published && matches(term, item))
              .sort((a, b) => heatTotal(b.heat) - heatTotal(a.heat)),
          );
        } catch (error) {
          signal.throwIfAborted();
          errors.push(failure(route, error));
          groups.push([]);
          if (error instanceof StopError) {
            while (groups.length < terms.length) groups.push([]);
            break;
          }
        }
      }
      const batch: Batch = { name: route.name, ids: [], error: undefined };
      if (errors.length === terms.length || (errors.length && !groups.flat().length)) batch.error = errors[0];
      else if (errors.length) batch.note = `${errors.length} 组词检索失败`;
      return { batch, groups };
    }),
  );
  signal.throwIfAborted();
  const identify = (s: Candidate) => [...keys(s), "title " + normalize(s.title)];
  const seen = new Set(input.previous.flatMap(identify));
  const queues = terms.flatMap((_, i) => results.map(({ batch, groups }) => ({ batch, items: groups[i] })));
  const items: Source[] = [];
  while (items.length < BRIEF_SOURCES && queues.some((queue) => queue.items.length))
    for (const { batch, items: queue } of queues) {
      let item = queue.shift();
      while (item && identify(item).some((key) => seen.has(key))) item = queue.shift();
      if (!item) continue;
      for (const key of identify(item)) seen.add(key);
      const id = "S" + (items.length + 1);
      items.push({ id, ...item });
      batch.ids.push(id);
      if (items.length === BRIEF_SOURCES) break;
    }
  return { items, batches: results.map(({ batch }) => batch) };
}

/** `english` 是译好的主题，只给英文网站用。 */
export async function searchRoutes(input: Research, signal: AbortSignal, targets: Route[], english?: string) {
  signal.throwIfAborted();
  const term = query(input);
  const end = Math.floor(input.now / 1000);
  const batches = await Promise.all(
    targets.map(async (route): Promise<Batch & { candidates: Candidate[] }> => {
      const { name } = route;
      const translated = route.english ? english : undefined;
      const note = translated && `用英文搜「${translated}」`;
      try {
        const results = await route.search(translated ?? term, end, signal);
        return { name, candidates: materials(route, results, end), ids: [], note };
      } catch (error) {
        signal.throwIfAborted();
        return { name, candidates: [], ids: [], error: failure(route, error) };
      }
    }),
  );
  signal.throwIfAborted();
  const seen = new Set(input.sources.flatMap(keys));
  const items: Source[] = [];
  // 来源多时，每个来源至少能进两条。
  const limit = Math.max(8, targets.length * 2);
  while (items.length < limit && batches.some((batch) => batch.candidates.length)) {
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
      if (items.length === limit) break;
    }
  }
  return { items, batches: batches.map(({ name, ids, error, note }) => ({ name, ids, error, ...(note && { note }) })) };
}

export function searchSources(input: Research, signal: AbortSignal, sources: SourceName[]) {
  return searchRoutes(input, signal, routes({ engine: "native", sources, agentReach: false }));
}

export async function searchHN(input: Research, signal: AbortSignal): Promise<Source[]> {
  const { items, batches } = await searchSources(input, signal, ["hn"]);
  if (batches[0].error) throw new Error(batches[0].error);
  return items;
}
