import { Type } from "typebox";
import { Value } from "typebox/value";
import { normalize } from "./research.ts";
import type { Research, Terms } from "./types.ts";

const line = (maxLength: number) =>
  Type.String({ maxLength, pattern: "^(?!.*[\\p{C}\\p{Zl}\\p{Zp}])(?=.*[\\p{L}\\p{N}]).+$" });
const expansion = Type.Object(
  { kind: Type.Literal("terms"), terms: Type.Array(line(64), { minItems: 3, maxItems: 4 }), why: line(400) },
  { additionalProperties: false },
);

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
