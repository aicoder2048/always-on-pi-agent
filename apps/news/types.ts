import type { Heat } from "./heat.ts";

export type Source = {
  id: string;
  title: string;
  url: string;
  origin: string;
  published: string | null;
  excerpt: string;
  fingerprint: string;
  fetched: number;
  heat?: Heat | null;
  /** 页面上最前面的几条评论，只有简报会补。 */
  comments?: string[];
};
/** 简报先把兴趣拓展成几组搜索词。 */
export type Terms = { kind: "terms"; terms: string[]; why: string };
export type Brief =
  | { kind: "quiet"; reason: string }
  | {
      kind: "brief";
      title: string;
      summary: string;
      topics: { title: string; what: string; views?: string; why?: string; sources: string[] }[];
      coverage: string;
    };
export type Pick =
  | { kind: "wait"; reason: string }
  | { kind: "new"; question: string; why: string; leads: string[]; needed: string }
  | { kind: "revisit"; questionId: number; why: string; leads: string[] };
export type Finding =
  | { kind: "quiet"; reason: string }
  | {
      kind: "report";
      summary: string;
      changes: string;
      sources: string[];
      article?: {
        title: string;
        points: {
          section: "热点" | "观点与争议" | "新进展" | "值得关注";
          lead: string;
          text: string;
          sources: string[];
        }[];
        coverage: string;
      };
      followUp?: { question: string; needed: string; earliest: string };
    };
export type Question = { id: number; question: string; needed: string; conclusion: string; earliest: number };
export type Research = {
  job: number;
  attempt: number;
  topic: string;
  direct: boolean;
  goal?: string;
  interest?: number;
  grant?: number;
  question?: Question;
  previous: Source[];
  sources: Source[];
  pick?: Pick;
  /** 有值表示这是一份简报。 */
  terms?: string[];
  history?: { topics: string[]; terms: string[]; interests: string[] };
  now: number;
  next?: Stage;
};
export type Stage = "expand" | "search" | "pick" | "check" | "write";
export type Provider = {
  name: string;
  model: string;
  blocked?: string;
  /** 有它才按简报处理兴趣，没有时沿用已停用的问题追踪流程。 */
  expand?(input: Research, signal: AbortSignal): Promise<Terms>;
  brief?(input: Research, signal: AbortSignal): Promise<Brief>;
  search(input: Research, signal: AbortSignal): Promise<Source[]>;
  pick(input: Research, signal: AbortSignal): Promise<Pick>;
  write(input: Research, signal: AbortSignal): Promise<Finding>;
};
