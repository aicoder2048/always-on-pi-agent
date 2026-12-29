import { parseHeat, type Heat } from "./heat.ts";

/** 直接查公开接口的来源。 */
const apis = ["hn", "devto", "v2ex", "juejin"] as const;
/** 要在 Agent Reach 的浏览器里登录的网站。 */
const sites = ["reddit", "x", "xiaohongshu"] as const;
const names = [...apis, "youtube", ...sites] as const;
export type ApiName = (typeof apis)[number];
export type SiteName = (typeof sites)[number];
export type SourceName = (typeof names)[number];
export const isSite = (name: SourceName): name is SiteName => sites.some((site) => site === name);

/** 换搜索词也没用的失败，例如没登录、限流。本轮不再查这个来源。 */
export class StopError extends Error {}

export function parseSources(raw: string | undefined): SourceName[] {
  const requested = raw?.split(",").map((s) => s.trim().toLowerCase());
  if (!requested || requested.some((s) => !names.some((name) => name === s)))
    throw new Error("请用 AOA_NEWS_SOURCE 指定允许发送查询的只读数据源，可选 " + names.join() + "。");
  return names.filter((name) => requested.includes(name));
}

export type Hit = {
  title: unknown;
  text: unknown;
  url: string;
  origin?: unknown;
  at: number | null;
  heat?: Heat | null;
};

function row(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
  return value as Record<string, unknown>;
}

function rows(value: unknown) {
  if (!Array.isArray(value)) throw new Error();
  return value.slice(0, 8).map(row);
}

function id(value: unknown) {
  if (typeof value === "number" && Number.isSafeInteger(value)) value = String(value);
  if (typeof value !== "string" || !/^\d{1,20}$/.test(value)) throw new Error();
  return value;
}

function seconds(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d/.test(value)) throw new Error();
  const utc = /(?:Z|[+-]\d\d:\d\d)$/i.test(value) ? value : value + "Z";
  return Math.floor(Date.parse(utc.replace(" ", "T")) / 1000);
}

export function request(
  source: ApiName,
  query: string,
  start: number,
  end: number,
): { url: URL; init?: RequestInit } {
  switch (source) {
    case "hn": {
      const url = new URL("https://hn.algolia.com/api/v1/search_by_date");
      url.search = new URLSearchParams({
        query,
        tags: "story",
        hitsPerPage: "8",
        numericFilters: "created_at_i>=" + start + ",created_at_i<=" + end,
      }).toString();
      return { url };
    }
    case "devto": {
      const url = new URL("https://dev.to/api/articles/search");
      url.search = new URLSearchParams({ q: query, top: String(Math.ceil((end - start) / 86400)), per_page: "8" }).toString();
      return { url, init: { headers: { Accept: "application/vnd.forem.api-v1+json" } } };
    }
    case "v2ex": {
      const url = new URL("https://www.sov2ex.com/api/search");
      url.search = new URLSearchParams({
        q: query,
        size: "8",
        sort: "sumup",
        operator: "and",
        gte: String(start),
        lte: String(end),
      }).toString();
      return { url };
    }
    case "juejin":
      return {
        url: new URL("https://api.juejin.cn/search_api/v1/search?aid=2608&spider=0"),
        init: {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            key_word: query,
            id_type: 2,
            cursor: "0",
            limit: 8,
            search_type: 0,
            sort_type: 1,
            version: 1,
          }),
        },
      };
  }
}

export function hits(source: ApiName, body: unknown): Hit[] {
  switch (source) {
    case "hn":
      return rows(row(body).hits).map((r) => {
        if (typeof r.objectID !== "string" || typeof r.created_at_i !== "number") throw new Error();
        return {
          title: r.title,
          text: r.story_text,
          at: r.created_at_i,
          url: "https://news.ycombinator.com/item?id=" + id(r.objectID),
          origin: r.url,
          heat: parseHeat({ points: r.points, comments: r.num_comments }),
        };
      });
    case "devto":
      return rows(body).map((r) => {
        if (typeof r.url !== "string" || r.url.length > 1024) throw new Error();
        const link = new URL(r.url);
        if (link.origin !== "https://dev.to" || link.username || link.password || link.pathname === "/")
          throw new Error();
        return {
          title: r.title,
          text: r.description,
          at: seconds(r.published_at),
          url: link.origin + link.pathname,
          origin: r.canonical_url,
          heat: parseHeat({ reactions: r.public_reactions_count, comments: r.comments_count }),
        };
      });
    case "v2ex":
      return rows(row(body).hits).map((hit) => {
        const r = row(hit._source);
        return {
          title: r.title,
          text: r.content,
          at: seconds(r.created),
          url: "https://www.v2ex.com/t/" + id(r.id),
          heat: parseHeat({ replies: r.replies }),
        };
      });
    case "juejin":
      if (row(body).err_no !== 0) throw new Error();
      return rows(row(body).data).map((hit) => {
        const article = row(hit.result_model);
        const r = row(article.article_info);
        return {
          title: r.title,
          text: r.brief_content,
          at: Number(id(r.ctime)),
          url: "https://juejin.cn/post/" + id(article.article_id ?? r.article_id),
          heat: parseHeat({ likes: r.digg_count, comments: r.comment_count }),
        };
      });
  }
}
