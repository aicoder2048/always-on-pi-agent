import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { reports, runsPath } from "./build.ts";
import { changeable } from "./request.ts";
import { add, load, pending, update, type Suggestion } from "./suggestions.ts";
import { runPi } from "./worker.ts";

const day = 86_400_000;
const Line = (maxLength: number) => Type.String({ pattern: "\\S", maxLength });
const Ideas = Type.Array(Type.Object({ title: Line(80), change: Line(2000), why: Line(500) }), { maxItems: 2 });

function fingerprint(id: string) {
  const hash = createHash("sha256");
  const files = readdirSync(join("apps", id), { recursive: true, withFileTypes: true })
    .filter((file) => file.isFile())
    .map((file) => join(file.parentPath, file.name));
  for (const file of files.sort()) hash.update(file + "\0").update(readFileSync(file));
  return hash.digest("hex");
}

/** 现在该自查哪个应用。只查本应用做过的，同一份代码查一次，一天最多一次，待定的多了就先不查。 */
export function due(now = Date.now()) {
  const { auto, last, reviewed } = load();
  if (!auto || now - last < day || pending().length >= 3) return;
  const made = new Set(reports().filter(({ ok }) => ok).map(({ id }) => id));
  return changeable().find((id) => made.has(id) && reviewed[id] !== fingerprint(id));
}

/** 让青鸟看一遍应用，把值得改的记成建议。它只能读副本和写一个结果文件，不能动手改。 */
export async function review(id: string, signal: AbortSignal): Promise<Suggestion[]> {
  if (!changeable().includes(id)) throw new Error(`没有可以自查的应用 ${id}。`);
  const print = fingerprint(id);
  // 先记下，失败了也等一天再试，不会反复消耗额度。
  update((state) => {
    state.last = Date.now();
  });
  mkdirSync(join(runsPath(), "reviews"), { recursive: true, mode: 0o700 });
  const dir = join(realpathSync(runsPath()), "reviews", `${id}-${new Date().toISOString().replace(/\D/g, "")}`);
  const [work, tmp] = [join(dir, "work"), join(dir, "tmp")];
  for (const path of [work, tmp]) mkdirSync(path, { recursive: true, mode: 0o700 });
  cpSync(join("apps", id), join(work, "app"), { recursive: true });
  for (const file of ["apps/README.md", "runtime/app-api.ts"]) cpSync(file, join(work, file));
  const history = load().suggestions.filter(({ app }) => app === id).map(({ title, state }) => ({ title, state }));
  const made = reports().filter((r) => r.ok && r.id === id).slice(0, 3).map(({ request, unmet }) => ({ request, unmet }));
  const result = join(work, "suggestions.json");
  const { ok, detail } = await runPi(
    {
      system: "reviewer.system.md",
      user: "reviewer.user.md",
      values: { id, made: JSON.stringify(made, null, 2), history: JSON.stringify(history, null, 2) },
      tools: "read,grep,find,ls,write",
    },
    { formal: realpathSync("."), cwd: work, tmp, log: join(dir, "reviewer.jsonl"), signal, timeoutMs: 10 * 60_000 },
  );
  if (!ok || !existsSync(result)) throw new Error(`自查 ${id} 没有结果。${detail}`);
  const ideas: unknown = JSON.parse(readFileSync(result, "utf8"));
  if (!Value.Check(Ideas, ideas)) throw new Error(`自查 ${id} 的结果格式不对，见 ${result}`);
  update((state) => {
    state.reviewed[id] = print;
  });
  return ideas.map((idea) => add({ app: id, ...idea }));
}
