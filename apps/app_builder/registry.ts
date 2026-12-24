import { readFileSync, writeFileSync } from "node:fs";

// 改 apps/installed.json 的一项，其余文字不动。安装时直接改它，不靠 patch，几份结果先后装才不会互相冲突。
export const listPath = "apps/installed.json";
/** `git apply` 不碰登记文件。 */
export const exceptList = "--exclude=" + listPath;

type Entry = { id: string; enabled: boolean; allow: string[] };
const quoted = (names: string[]) => names.map((name) => JSON.stringify(name)).join(", ");
const entryOf = (text: string, id: string): Entry | undefined => JSON.parse(text).find((entry: Entry) => entry.id === id);
export const granted = (path: string, id: string) => entryOf(readFileSync(path, "utf8"), id)?.allow ?? [];

/** 在末尾加一项，默认停用。已有就不动。 */
export function register(path: string, id: string, allow: string[], enabled = false) {
  const text = readFileSync(path, "utf8");
  if (entryOf(text, id)) return;
  // 结尾的换行也照原样留着，撤销后才能一字不差。
  const end = /\s*\]\s*$/.exec(text)![0];
  const rest = text.slice(0, -end.length);
  write(path, `${rest}${rest.trim() === "[" ? "" : ","}\n  { "id": "${id}", "enabled": ${enabled}, "allow": [${quoted(allow)}] }${end}`);
}

export function unregister(path: string, id: string) {
  const text = readFileSync(path, "utf8");
  if (!entryOf(text, id)) return;
  const entry = `\\{\\s*"id":\\s*"${id}"[^}]*\\}`;
  // 前面有逗号就连它一起去掉，是第一项时去掉后面的。
  const next = text.replace(new RegExp(`,\\s*${entry}`), "");
  write(path, next === text ? text.replace(new RegExp(`${entry}\\s*,?`), "") : next);
}

/** 补上缺的能力，去掉要收回的。 */
export function permit(path: string, id: string, needed: string[], revoked: string[] = []) {
  const text = readFileSync(path, "utf8");
  const allow = granted(path, id);
  const next = [...new Set([...allow, ...needed])].filter((name) => !revoked.includes(name));
  if (next.join() === allow.join()) return;
  const entry = new RegExp(`("id":\\s*"${id}"[^}]*?"allow":\\s*)\\[[^\\]]*\\]`);
  if (!entry.test(text)) throw new Error(`${path} 里 ${id} 一项的写法认不出来`);
  write(path, text.replace(entry, (_, head) => `${head}[${quoted(next)}]`));
}

/** 让这一项回到 `old` 里的样子，其他应用的不动。 */
export function relist(path: string, id: string, old: string) {
  const entry = entryOf(old, id);
  if (!entry) return unregister(path, id);
  register(path, id, entry.allow, entry.enabled);
  permit(path, id, entry.allow, granted(path, id).filter((name) => !entry.allow.includes(name)));
}

function write(path: string, text: string) {
  JSON.parse(text);
  writeFileSync(path, text);
}
