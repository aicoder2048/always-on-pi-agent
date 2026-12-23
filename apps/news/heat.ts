import type { Source } from "./types.ts";

/** 读者的反应。各来源单位不同，只能在同一来源内比较。没有数据是 null，与零不同。 */
const units = { points: "分", reactions: "赞", likes: "赞", replies: "回复", comments: "评论" } as const;
type Unit = keyof typeof units;
export type Heat = Partial<Record<Unit, number>>;

export function parseHeat(value: unknown): Heat | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const known = Object.entries(value).filter(
    ([key, n]) => Object.hasOwn(units, key) && Number.isSafeInteger(n) && n >= 0,
  );
  return known.length ? Object.fromEntries(known) : null;
}

/** 库里的热度和评论存 JSON 文本。热度空值表示未知，评论只有补过才有。 */
export function sourceRow({ comments, heat, ...row }: Record<string, unknown>) {
  return {
    ...row,
    heat: typeof heat === "string" ? parseHeat(JSON.parse(heat)) : null,
    ...(typeof comments === "string" && { comments: JSON.parse(comments) }),
  } as Source;
}

export const TITLE_ONLY = "仅标题 ";
export const lacksExcerpt = ({ excerpt }: Pick<Source, "excerpt">) => excerpt.startsWith(TITLE_ONLY);
/** 没有正文，也没有评论，只能照标题说。 */
export const titleOnly = (s: Source) => lacksExcerpt(s) && !s.comments?.length;

export function heatTotal(heat: Heat | null | undefined) {
  return heat ? Object.values(heat).reduce((sum, n) => sum + n, 0) : -1;
}

const HOT = 20;
/** 本期互动最多的一条，简报必须提到。互动不到 20 次的算不上热点。 */
export function hottest(sources: Source[]) {
  const top = sources.toSorted((a, b) => heatTotal(b.heat) - heatTotal(a.heat))[0];
  return top && heatTotal(top.heat) >= HOT ? top : undefined;
}

export function heatLabel(heat: Heat | null | undefined) {
  if (!heat) return "热度未知";
  return (Object.keys(units) as Unit[])
    .filter((key) => heat[key] !== undefined)
    .map((key) => heat[key] + " " + units[key])
    .join(" · ");
}

export function heatLevels(items: { url: string; heat?: Heat | null }[]) {
  const host = (item: { url: string }) => URL.parse(item.url)?.host;
  return items.map((item) => {
    if (!item.heat) return "未知";
    const peers = items.filter((other) => other.heat && host(other) === host(item));
    if (heatTotal(item.heat) === 0) return "低";
    const above = peers.filter((other) => heatTotal(other.heat) > heatTotal(item.heat)).length;
    if (above * 3 < peers.length) return "高";
    return above * 3 < peers.length * 2 && peers.length > 2 ? "中" : "低";
  });
}
