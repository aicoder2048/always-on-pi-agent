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

/** 库里存 JSON 文本，空值表示未知。 */
export function withHeat<T extends { heat?: unknown }>(row: T) {
  return { ...row, heat: typeof row.heat === "string" ? parseHeat(JSON.parse(row.heat)) : null };
}

export function heatTotal(heat: Heat | null | undefined) {
  return heat ? Object.values(heat).reduce((sum, n) => sum + n, 0) : -1;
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
