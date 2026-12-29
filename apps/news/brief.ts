import { Type } from "typebox";
import { Value } from "typebox/value";
import { heatLevels, heatTotal, hottest, titleOnly } from "./heat.ts";
import { normalize } from "./research.ts";
import type { Brief, Research, Source, Terms } from "./types.ts";

const line = (maxLength: number) =>
  Type.String({ maxLength, pattern: "^(?!.*[\\p{C}\\p{Zl}\\p{Zp}])(?=.*[\\p{L}\\p{N}]).+$" });
const expansion = Type.Object(
  { kind: Type.Literal("terms"), terms: Type.Array(line(64), { minItems: 3, maxItems: 4 }), why: line(400) },
  { additionalProperties: false },
);

const english = Type.Object(
  { kind: Type.Literal("query"), query: Type.String({ minLength: 2, maxLength: 80, pattern: "^[A-Za-z0-9][A-Za-z0-9 .&+'-]*$" }) },
  { additionalProperties: false },
);

/** 只收普通英文词，引号和运算符都不要。 */
export function validateQuery(raw: unknown): string {
  if (!Value.Check(english, raw) || !/[A-Za-z]{2}/.test(raw.query)) throw new Error("英文搜索词格式错误。");
  return raw.query.trim();
}

export function validateTerms(raw: unknown): Terms {
  if (!Value.Check(expansion, raw)) throw new Error("搜索词格式错误。");
  if (new Set(raw.terms.map(normalize)).size !== raw.terms.length) throw new Error("搜索词重复。");
  return raw;
}

/** 搜索词会发往公开来源，因此这里不带目标。 */
export function expandInput({ now, topic, history }: Research) {
  return JSON.stringify({
    now: new Date(now).toISOString(),
    interest: topic,
    recentTopics: history?.topics ?? [],
    recentTerms: history?.terms ?? [],
    otherInterests: history?.interests ?? [],
  });
}

const strict = { additionalProperties: false };
const quiet = Type.Object(
  { kind: Type.Literal("quiet"), cause: Type.Union([Type.Literal("unrelated"), Type.Literal("repeated")]) },
  strict,
);
const report = Type.Object(
  {
    kind: Type.Literal("brief"),
    title: line(80),
    summary: line(400),
    topics: Type.Array(
      Type.Object(
        {
          title: line(60),
          what: line(600),
          views: Type.Optional(line(600)),
          why: Type.Optional(line(400)),
          sources: Type.Array(Type.String(), { minItems: 1, maxItems: 8, uniqueItems: true }),
        },
        strict,
      ),
      { minItems: 1, maxItems: 5 },
    ),
    coverage: line(400),
  },
  strict,
);

const reactions =
  /(\d[\d,.]*)\s*[万千k]?\s*多?\s*[个条次人]?\s*(?:点赞|赞|评论|回复|points?\b|upvotes?\b|likes?\b|comments?\b|replies\b)/giu;

/** 读者反应的数量由页面按来源数据显示。正文只能提到材料里本来就写着的数字。 */
function inventsHeat(text: string, sources: Source[]) {
  const known = sources.flatMap((s) => [s.title, s.excerpt, ...(s.comments ?? [])]).join(" ").replaceAll(",", "");
  return [...text.matchAll(reactions)].some(([, n]) => !known.includes(n.replaceAll(",", "")));
}

/** 主题按材料的热度排，不由模型决定。先比来源内的相对热度，再比互动总数，都一样时保持原顺序。 */
function hottestFirst(input: Research, topics: Extract<Brief, { kind: "brief" }>["topics"]) {
  const levels = heatLevels(input.sources);
  const rank = ({ sources }: { sources: string[] }) => {
    const cited = input.sources.flatMap((s, i) => (sources.includes(s.id) ? [{ s, level: levels[i] }] : []));
    return [
      Math.max(...cited.map(({ level }) => ["未知", "低", "中", "高"].indexOf(level))),
      Math.max(...cited.map(({ s }) => heatTotal(s.heat))),
    ];
  };
  return topics
    .map((topic) => ({ topic, rank: rank(topic) }))
    .sort((a, b) => b.rank[0] - a.rank[0] || b.rank[1] - a.rank[1])
    .map(({ topic }) => topic);
}

export function validateBrief(input: Research, raw: unknown): Brief {
  if (Value.Check(quiet, raw))
    return {
      kind: "quiet",
      reason:
        raw.cause === "repeated" ? "最近 7 天的内容以前都写过了。" : "最近 7 天的材料都与这个兴趣无关。",
    };
  if (!Value.Check(report, raw)) {
    const [problem] = Value.Errors(report, raw);
    throw new Error(`简报格式错误（${problem?.instancePath || "整体"}）。`);
  }
  const names = new Set<string>();
  const groups = new Set<string>();
  const past = new Set(input.history?.topics.map(compact));
  for (const { title, what, views = "", why = "", sources } of raw.topics) {
    const cited = sources.map((id) => {
      const found = input.sources.find((s) => s.id === id);
      if (!found) throw new Error("引用的材料编号不属于本轮。");
      return found;
    });
    const name = compact(title);
    const group = sources.toSorted().join();
    if (past.has(name)) throw new Error("主题以前写过。");
    if (names.has(name) || groups.has(group)) throw new Error("本期主题重复。");
    names.add(name);
    groups.add(group);
    if (inventsHeat([title, what, views, why].join(" "), cited)) throw new Error("正文写了材料里没有的热度数字。");
  }
  if (inventsHeat([raw.title, raw.summary, raw.coverage].join(" "), input.sources))
    throw new Error("正文写了材料里没有的热度数字。");
  return { ...raw, topics: hottestFirst(input, raw.topics) };
}

const compact = (text: string) => normalize(text).replaceAll(" ", "");

export function briefInput({ now, topic, history, sources }: Research) {
  const levels = heatLevels(sources);
  return JSON.stringify({
    now: new Date(now).toISOString(),
    interest: topic,
    otherInterests: history?.interests ?? [],
    recentTopics: history?.topics ?? [],
    mustCover: hottest(sources)?.id,
    sources: sources.map((s, i) => ({
      id: s.id,
      title: s.title,
      site: URL.parse(s.url)?.host,
      published: s.published,
      recent: !!s.published && now - Date.parse(s.published) <= 3 * 86_400_000,
      heat: levels[i],
      titleOnly: titleOnly(s),
      excerpt: s.excerpt,
      comments: s.comments,
    })),
  });
}
