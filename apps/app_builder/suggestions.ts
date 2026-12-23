import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import { appPath } from "../../runtime/app-api.ts";

export type Suggestion = {
  number: number;
  app: string;
  /** 一句话说清改什么。 */
  title: string;
  /** 交给 worker 的改动要求。 */
  change: string;
  why: string;
  state: "待定" | "已采纳" | "不做";
  created: string;
};
type State = {
  /** 是否自动自查。 */
  auto: boolean;
  /** 上次自查的时间。 */
  last: number;
  /** 每个应用自查过的代码指纹。 */
  reviewed: Record<string, string>;
  suggestions: Suggestion[];
};

const path = () => appPath("app_builder", "suggestions.json");

export function load(): State {
  if (!existsSync(path())) return { auto: true, last: 0, reviewed: {}, suggestions: [] };
  return JSON.parse(readFileSync(path(), "utf8"));
}

/** 读出、修改、写回，中间没有异步，不会互相覆盖。 */
export function update<T>(change: (state: State) => T): T {
  const state = load();
  const result = change(state);
  mkdirSync(dirname(path()), { recursive: true, mode: 0o700 });
  writeFileSync(path() + ".tmp", JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  renameSync(path() + ".tmp", path());
  return result;
}

export const add = (idea: Pick<Suggestion, "app" | "title" | "change" | "why">) =>
  update(({ suggestions }) => {
    const number = Math.max(0, ...suggestions.map((s) => s.number)) + 1;
    const { app, title, change, why } = idea;
    const suggestion: Suggestion = { number, app, title, change, why, state: "待定", created: new Date().toISOString() };
    suggestions.push(suggestion);
    return suggestion;
  });

export function find(number: number) {
  const found = load().suggestions.find((s) => s.number === number);
  if (!found) throw new Error(`没有建议 ${number}。用 /aoa:app_builder suggestions 查看。`);
  return found;
}

export const settle = (number: number, state: Suggestion["state"]) => {
  find(number);
  return update(({ suggestions }) => Object.assign(suggestions.find((s) => s.number === number)!, { state }));
};

export const pending = () => load().suggestions.filter(({ state }) => state === "待定");

export const show = ({ number, app, title, why }: Suggestion) => `建议 ${number} · ${app} · ${title}\n  理由　${why}`;
