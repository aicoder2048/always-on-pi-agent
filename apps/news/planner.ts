import { Type } from "typebox";
import { Value } from "typebox/value";
import { lacksExcerpt } from "./heat.ts";
import { normalize } from "./research.ts";
import type { Finding, Pick, Research, Source } from "./types.ts";

const sentence = Type.String({
  maxLength: 800,
  pattern: "^(?!.*[\\p{C}\\p{Zl}\\p{Zp}])(?=.*[\\p{L}\\p{N}]).+$",
});
const citations = Type.Array(Type.String(), { minItems: 1, maxItems: 16, uniqueItems: true });
const strict = { additionalProperties: false };
const waiting = { question: sentence, needed: sentence };
const pick = Type.Union([
  Type.Object({ kind: Type.Literal("wait"), reason: sentence }, strict),
  Type.Object({ kind: Type.Literal("new"), ...waiting, why: sentence, leads: citations }, strict),
  Type.Object(
    { kind: Type.Literal("revisit"), questionId: Type.Integer(), why: sentence, leads: citations },
    strict,
  ),
]);
const article = Type.Object(
  {
    title: sentence,
    points: Type.Array(
      Type.Object(
        {
          section: Type.Union([
            Type.Literal("热点"),
            Type.Literal("观点与争议"),
            Type.Literal("新进展"),
            Type.Literal("值得关注"),
          ]),
          lead: sentence,
          text: sentence,
          sources: Type.Array(Type.String({ pattern: "^S[1-9][0-9]*$" }), {
            minItems: 1,
            maxItems: 16,
            uniqueItems: true,
          }),
        },
        strict,
      ),
      { minItems: 1, maxItems: 10 },
    ),
    coverage: sentence,
  },
  strict,
);
const finding = Type.Union([
  Type.Object({ kind: Type.Literal("quiet"), reason: sentence }, strict),
  Type.Object(
    {
      kind: Type.Literal("report"),
      summary: sentence,
      changes: sentence,
      sources: citations,
      article: Type.Optional(article),
      followUp: Type.Optional(Type.Object({ ...waiting, earliest: Type.String({ maxLength: 40 }) }, strict)),
    },
    strict,
  ),
]);

function cited(input: Research, ids: string[]) {
  return ids.map((id) => {
    const source = input.sources.find((s) => s.id === id);
    if (!source) throw new Error("引用的材料编号不属于本轮。");
    return source;
  });
}

export function validatePick(input: Research, raw: unknown): Pick {
  if (input.direct || !Value.Check(pick, raw)) throw new Error("选题格式错误。");
  if (raw.kind === "wait") return raw;
  cited(input, raw.leads);
  if (raw.kind === "revisit") {
    if (raw.questionId !== input.question?.id || input.question.earliest > input.now)
      throw new Error("问题不存在、未到期或不在本轮范围。");
  } else if (input.question || normalize(input.topic) === normalize(raw.question)) {
    throw new Error("已有待跟踪问题，或选题仅重复兴趣名称。");
  }
  return raw;
}

function duplicate(s: Source, previous: Source[]) {
  return previous.some(
    (p) =>
      p.fingerprint === s.fingerprint ||
      normalize(p.excerpt) === normalize(s.excerpt) ||
      (lacksExcerpt(s) &&
        (p.origin === s.origin || p.url === s.url || normalize(p.title) === normalize(s.title))),
  );
}

export function validateFinding(input: Research, raw: unknown): Finding {
  if (!Value.Check(finding, raw)) throw new Error("调查结果格式错误。");
  if (raw.kind === "quiet") return raw;
  if (cited(input, raw.sources).every((s) => duplicate(s, input.previous)))
    throw new Error("报告引用的全部材料都是旧证据。");
  if (raw.article?.points.some((point) => point.sources.some((id) => !raw.sources.includes(id))))
    throw new Error("文章要点必须引用本报告已核实的材料编号。");
  if (raw.followUp) {
    const { earliest } = raw.followUp;
    if (
      !/^\d{4}-\d\d-\d\d(T\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d))?$/.test(earliest) ||
      !(Date.parse(earliest) > input.now)
    )
      throw new Error("后续建议需要有效的未来日期。");
  }
  return raw;
}

function material({ title, url, origin, published, excerpt }: Source) {
  return { title, url, origin, published, excerpt };
}

export function modelInput(input: Research) {
  const prior = input.previous;
  const sources = input.sources.map((s, index) => {
    const seen = [...prior, ...input.sources.slice(0, index)];
    return {
      id: s.id,
      ...material(s),
      repeated: duplicate(s, seen),
      sameTitle: seen.some((p) => normalize(p.title) === normalize(s.title)),
      sameOrigin: seen.some((p) => p.origin === s.origin || p.url === s.url),
    };
  });
  return JSON.stringify({
    now: new Date(input.now).toISOString(),
    topic: input.topic,
    goal: input.goal,
    direct: input.direct,
    question: input.question,
    pick: input.pick,
    previous: prior.slice(0, 8).map(material),
    sources,
  });
}
