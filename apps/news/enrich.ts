import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";
import { stripVTControlCharacters } from "node:util";
import { heatTotal, lacksExcerpt } from "./heat.ts";
import { normalize, readBody } from "./research.ts";
import type { Source } from "./types.ts";

const ITEMS = 10;
const COMMENTS = 3;
const ITEM_MS = 5_000;
const PAGE_BYTES = 512 * 1024;
const JUMPS = 3;
const HN = "https://news.ycombinator.com/item?id=";

export type Reply = {
  status: number;
  type?: string;
  encoding?: string;
  location?: string;
  body: AsyncIterable<Uint8Array>;
  close(): void;
};
/** 解析和连接分开，保证连上的就是检查过的那个地址。 */
export type Net = {
  resolve(host: string): Promise<string[]>;
  open(url: URL, address: string, signal: AbortSignal): Promise<Reply>;
};

const internet: Net = {
  resolve: async (host) =>
    (await lookup(host, { all: true, order: "ipv4first" })).map(({ address }) => address),
  open: (url, address, signal) =>
    new Promise((resolve, reject) => {
      const call = request(
        {
          host: address,
          servername: url.hostname,
          path: url.pathname + url.search,
          // 不用全局连接池，避免走代理或复用没检查过的连接。
          agent: false,
          signal,
          headers: {
            Host: url.hostname,
            Accept: "text/html",
            "Accept-Encoding": "identity",
            "User-Agent": "Mozilla/5.0 (compatible; news-brief)",
          },
        },
        (response) => {
          response.on("error", () => {});
          resolve({
            status: response.statusCode ?? 0,
            type: response.headers["content-type"],
            encoding: response.headers["content-encoding"],
            location: response.headers.location,
            body: response,
            close: () => call.destroy(),
          });
        },
      );
      call.on("error", reject);
      call.end();
    }),
};

const reserved = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const)
  reserved.addSubnet(address, prefix, "ipv4");
/** IPv6 只有 2000::/3 是公网，其中还要去掉能绕回 IPv4 的隧道和文档地址。 */
const global6 = new BlockList();
global6.addSubnet("2000::", 3, "ipv6");
const reserved6 = new BlockList();
for (const [address, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const)
  reserved6.addSubnet(address, prefix, "ipv6");

export function isPublic(address: string) {
  const family = isIP(address);
  if (family === 4) return !reserved.check(address);
  return family === 6 && global6.check(address, "ipv6") && !reserved6.check(address, "ipv6");
}

async function connect(url: URL | null, signal: AbortSignal, net: Net) {
  const denied = new Error("不允许访问这个网址。");
  if (!url || url.protocol !== "https:" || url.username || url.password || url.port) throw denied;
  if (isIP(url.hostname.replace(/^\[|\]$/g, ""))) throw denied;
  const addresses = await net.resolve(url.hostname);
  if (!addresses.length || !addresses.every(isPublic)) throw denied;
  signal.throwIfAborted();
  return net.open(url, addresses[0], signal);
}

/** 只读到页面头部结束。 */
async function readHead(body: Reply["body"]) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  let tail = "";
  for await (const part of body) {
    size += part.byteLength;
    if (size > PAGE_BYTES) throw new Error("页面头部超过 512 KiB。");
    chunks.push(part);
    const text = tail + Buffer.from(part).toString("latin1");
    if (/<\/head|<body/i.test(text)) break;
    tail = text.slice(-6);
  }
  return Buffer.concat(chunks);
}

const entities: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", hellip: "…", mdash: "—", ndash: "–",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”",
};

function text(html: string, limit: number) {
  const decoded = html
    .slice(0, limit * 8)
    .replace(/<[^>]*>/g, " ")
    .replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]{2,6}));/gi, (raw, decimal, hex, name) => {
      if (name) return entities[name.toLowerCase()] ?? raw;
      const code = decimal ? Number(decimal) : parseInt(hex, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : " ";
    });
  return stripVTControlCharacters(decoded)
    .replace(/[\p{C}\s]+/gu, " ")
    .trim()
    .slice(0, limit)
    .trim();
}

function summaryOf(html: string) {
  const found: Record<string, string> = {};
  const head = html.split(/<\/head|<body/i, 1)[0];
  // 长度和个数都设上限，恶意页面不能让匹配变慢。
  const pattern = /<meta\s(?:[^>"']|"[^"]{0,4000}"|'[^']{0,4000}'){1,4000}>/iy;
  for (const { index } of [...head.matchAll(/<meta\s/gi)].slice(0, 200)) {
    pattern.lastIndex = index;
    const tag = pattern.exec(head)?.[0] ?? "";
    const fields: Record<string, string> = {};
    for (const [, key, double, single, bare] of tag.matchAll(
      /\s(name|property|content)\s{0,9}=\s{0,9}(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi,
    ))
      fields[key.toLowerCase()] ??= double ?? single ?? bare;
    const name = (fields.name ?? fields.property ?? "").toLowerCase();
    if (["description", "og:description"].includes(name)) found[name] ||= text(fields.content ?? "", 800);
  }
  // 有的网站把标题写进 description，真正的摘要在另一处，所以取长的。
  const { description = "", "og:description": social = "" } = found;
  return social.length > description.length ? social : description;
}

/** 读网页自带的摘要，不读正文。不带登录信息，网站拒绝就放弃。 */
export async function readSummary(raw: string, signal: AbortSignal, net: Net = internet) {
  let url = URL.parse(raw);
  for (let jumps = 0; ; jumps++) {
    const reply = await connect(url, signal, net);
    try {
      if ([301, 302, 303, 307, 308].includes(reply.status) && reply.location) {
        if (jumps === JUMPS) throw new Error("跳转次数过多。");
        url = URL.parse(reply.location, url!.href);
        continue;
      }
      if (reply.status !== 200) throw new Error("网站拒绝访问，HTTP " + reply.status);
      if (!/^\s*(text\/html|application\/xhtml\+xml)\b/i.test(reply.type ?? "")) throw new Error("不是网页。");
      if (reply.encoding && reply.encoding !== "identity") throw new Error("不支持压缩内容。");
      const head = await readHead(reply.body);
      const charset =
        /charset\s{0,9}=\s{0,9}["']?([\w-]{1,40})/i.exec(reply.type ?? "")?.[1] ??
        /<meta\s[^>]{0,200}charset\s{0,9}=\s{0,9}["']?([\w-]{1,40})/i.exec(head.toString("latin1"))?.[1];
      return summaryOf(new TextDecoder(charset ?? "utf-8").decode(head));
    } finally {
      reply.close();
    }
  }
}

async function readItem(id: number, signal: AbortSignal) {
  const response = await fetch(new URL(`https://hacker-news.firebaseio.com/v0/item/${id}.json`), {
    credentials: "omit",
    redirect: "error",
    signal,
  });
  return JSON.parse(await readBody(response)) as Record<string, unknown> | null;
}

/** 「Gift link: …」这类评论只贴链接，没有看法。 */
const onlyLink = (comment: string) =>
  /https?:\/\//.test(comment) && comment.replace(/https?:\/\/\S+/g, "").trim().length < 40;

/** HN 不公开评论分数，只能按页面显示顺序取最前面的。多取一倍，补上已删除和只贴链接的空缺。 */
async function readComments(id: number, signal: AbortSignal) {
  const kids = (await readItem(id, signal))?.kids;
  if (!Array.isArray(kids)) return [];
  const ids = kids.slice(0, COMMENTS * 2).filter((kid) => Number.isSafeInteger(kid) && kid > 0);
  const replies = await Promise.allSettled(ids.map((kid) => readItem(kid, signal)));
  return replies
    .map((result) => (result.status === "fulfilled" ? result.value : null))
    .filter((item) => item && !item.deleted && !item.dead && typeof item.text === "string")
    .map((item) => text(item!.text as string, 300))
    .filter((comment) => comment && !onlyLink(comment))
    .slice(0, COMMENTS);
}

/** 给热度高的 HN 材料补原文摘要和评论。补不到就保留原样，去重指纹始终不变。 */
export async function enrich(
  items: Source[],
  signal: AbortSignal,
  net: Net = internet,
  limitMs = ITEM_MS,
): Promise<Source[]> {
  signal.throwIfAborted();
  const hottest = (wanted: (item: Source) => boolean) =>
    new Set(
      items
        .filter((item) => item.url.startsWith(HN) && wanted(item))
        .sort((a, b) => heatTotal(b.heat) - heatTotal(a.heat))
        .slice(0, ITEMS),
    );
  // 分开挑，免得只有标题的冷帖占掉热帖读评论的名额。
  const unread = hottest((item) => lacksExcerpt(item) && item.origin !== item.url);
  const discussed = hottest((item) => item.heat?.comments !== 0);
  const limit = AbortSignal.any([signal, AbortSignal.timeout(limitMs)]);
  let stop = () => {};
  const stopped = new Promise<never>((_, reject) => {
    stop = () => reject(limit.reason);
  });
  stopped.catch(() => {});
  limit.addEventListener("abort", stop, { once: true });
  // 域名解析不能中止，所以到时间就不再等它。
  const attempt = <T>(work: Promise<T>) => Promise.race([work, stopped]).catch(() => undefined);
  try {
    // 全部同时补，所以整步的上限也就是单条的上限。
    const result = await Promise.all(
      items.map(async (item) => {
        if (!unread.has(item) && !discussed.has(item)) return item;
        const [summary, comments] = await Promise.all([
          unread.has(item)
            ? attempt(readSummary(item.origin, limit, net))
            : undefined,
          discussed.has(item)
            ? attempt(readComments(Number(item.url.slice(HN.length)), limit))
            : undefined,
        ]);
        const repeated = !summary || normalize(item.title).includes(normalize(summary));
        return {
          ...item,
          ...(!repeated && { excerpt: summary }),
          ...(comments?.length && { comments }),
        };
      }),
    );
    signal.throwIfAborted();
    return result;
  } finally {
    limit.removeEventListener("abort", stop);
  }
}
