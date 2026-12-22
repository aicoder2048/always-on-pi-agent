export type Source = {
  id: string;
  title: string;
  url: string;
  origin: string;
  published: string | null;
  excerpt: string;
  fingerprint: string;
  fetched: number;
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
  now: number;
  next?: Stage;
};
export type Stage = "search" | "pick" | "check" | "write";
export type Provider = {
  name: string;
  model: string;
  blocked?: string;
  search(input: Research, signal: AbortSignal): Promise<Source[]>;
  pick(input: Research, signal: AbortSignal): Promise<Pick>;
  write(input: Research, signal: AbortSignal): Promise<Finding>;
};
