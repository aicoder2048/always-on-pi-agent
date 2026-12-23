import { execFile } from "node:child_process";
import {
  existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync,
} from "node:fs";
import { cp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { fillTemplate, readModel, readText } from "../../runtime/app-api.ts";
import { parseRequest } from "./request.ts";
import { run, type Sandbox } from "./sandbox.ts";

const home = import.meta.dirname;
export const modelPath = join(home, "models/worker-subagent.md");
const systemPath = join(home, "prompts/worker-subagent.system.md");
// 需求放在用户消息里，因为 Pi 只展开用户消息开头的 /skill:。
const promptPath = join(home, "prompts/worker-subagent.build.user.md");
const rounds = 2;
const checkTimeout = 10 * 60_000;

const Manifest = Type.Object({ id: Type.String(), capabilities: Type.Array(Type.String()) });

export type Report = {
  id: string;
  name: string;
  ok: boolean;
  reason?: string;
  /** 生成时正式目录的提交。 */
  base: string;
  files: string[];
  /** 建议准许的能力，即应用清单声明的能力。 */
  allow: string[];
  checks: { name: string; ok: boolean }[];
  /** worker 说明的没做到的需求。 */
  unmet: string;
  created: string;
};

const runsPath = () => join(homedir(), ".cache/always-on-agent/app_builder");

/** 已结束的生成记录，新的在前。 */
export function reports(): (Report & { dir: string })[] {
  if (!existsSync(runsPath())) return [];
  return readdirSync(runsPath())
    .map((name) => join(runsPath(), name))
    .filter((dir) => existsSync(join(dir, "report.json")))
    .map((dir) => ({ ...JSON.parse(readFileSync(join(dir, "report.json"), "utf8")), dir }))
    .sort((a, b) => b.created.localeCompare(a.created));
}

/** 不读用户的 git 配置，免得 diff 前缀、钩子等设置影响 patch。 */
async function git(cwd: string, signal: AbortSignal, ...args: string[]) {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  return (await promisify(execFile)("git", args, { cwd, signal, env, maxBuffer: 1 << 26 })).stdout;
}
const lines = (output: string) => output.split("\0").filter(Boolean);

async function clone(from: string, to: string, modules: string, signal: AbortSignal) {
  await git(from, signal, "clone", "--quiet", "--no-hardlinks", from, to);
  await git(to, signal, "remote", "remove", "origin");
  symlinkSync(modules, join(to, "node_modules"));
  // .gitignore 里的 node_modules/ 只匹配目录，不匹配链接。
  writeFileSync(join(to, ".git/info/exclude"), "/node_modules\n");
}

/** worker 只能新增自己的应用。返回应用声明的能力。 */
async function inspect(repo: string, id: string, signal: AbortSignal) {
  const app = `apps/${id}/`;
  const changed = lines(await git(repo, signal, "status", "--porcelain", "-uall", "-z", "--no-renames"));
  const stray = changed.map((line) => line.slice(3)).filter((path) => path !== "apps/installed.json" && !path.startsWith(app));
  if (stray.length) throw new Error(`改了 ${app} 以外的文件：${stray.join("、")}`);
  for (const file of readdirSync(join(repo, app), { recursive: true, withFileTypes: true }))
    if (file.name === ".git" || (!file.isFile() && !file.isDirectory()))
      throw new Error(`${app} 里只能有普通文件和目录，不能有 ${file.name}`);
  const manifest: unknown = JSON.parse(readFileSync(join(repo, app, "app.json"), "utf8"));
  if (!Value.Check(Manifest, manifest) || manifest.id !== id)
    throw new Error(`${app}app.json 有误，id 应为 ${id}，capabilities 应为字符串数组`);
  return manifest.capabilities;
}

/** 在末尾加一项，其余文字不动。 */
function register(path: string, id: string, allow: string[]) {
  const entry = `{ "id": "${id}", "enabled": false, "allow": [${allow.map((name) => JSON.stringify(name)).join(", ")}] }`;
  const text = readFileSync(path, "utf8").replace(/\s*\]\s*$/, "");
  writeFileSync(path, `${text}${text.trim() === "[" ? "" : ","}\n  ${entry}\n]\n`);
}

/** 生成一个应用，返回交付说明。没做成时抛错，运行目录都保留。`timeoutMs` 是每轮 worker 的时限。 */
export async function build(text: string, signal: AbortSignal, { timeoutMs = 30 * 60_000 } = {}): Promise<string> {
  const request = parseRequest(text);
  const { id, name } = request;
  const formal = realpathSync(".");
  const created = new Date().toISOString();
  mkdirSync(runsPath(), { recursive: true, mode: 0o700 });
  const dir = join(realpathSync(runsPath()), `${id}-${created.replace(/\D/g, "")}`);
  mkdirSync(dir, { mode: 0o700 });
  const [repo, check, tmp, decisions, unmet] = ["repo", "check", "tmp", "decisions.tsv", "unmet.md"].map((file) =>
    join(dir, file),
  );
  // 验证通过后才移到运行目录，那里的 app.patch 一定可以装。
  const patch = join(tmp, "app.patch");
  mkdirSync(tmp);
  writeFileSync(join(dir, "request.json"), JSON.stringify(request, null, 2) + "\n");
  const report: Report = { id, name, ok: false, base: "", files: [], allow: [], checks: [], unmet: "", created };
  const modules = join(formal, "node_modules");
  const sandbox = { formal, tmp, signal } satisfies Partial<Sandbox>;
  const formalStatus = () => git(formal, signal, "--no-optional-locks", "status", "--porcelain");

  async function work(round: number, previous: string) {
    const prompt = fillTemplate(
      readText(promptPath),
      /\{\{([^{}]+)\}\}/g,
      { id, request: JSON.stringify(request, null, 2), decisions, unmet, tmp, previous },
      promptPath,
    );
    const agent = realpathSync(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent"));
    return run(
      [
        "pi", "--mode", "json", "--no-session",
        "--no-extensions", "--no-skills", "--skill", join(home, "skills/pstack"),
        "--no-context-files", "--no-prompt-templates", "--no-mcp", "--offline", "--no-approve",
        "--models", "", "--model", readModel(modelPath),
        "--system-prompt", readText(systemPath).trim(),
        "--tools", "read,grep,find,ls,bash,edit,write",
        "--", prompt.trim(),
      ],
      {
        ...sandbox,
        cwd: repo,
        // Pi 刷新登录要写 auth.json。两个 .lock 是它读写登录和设置时建的目录。
        writable: [decisions, unmet, ...["auth.json", "auth.json.lock", "settings.json.lock"].map((file) => join(agent, file))],
        log: join(dir, `worker-${round}.jsonl`),
        timeoutMs,
      },
    );
  }

  /** 把应用装进干净副本，写出 patch。 */
  async function assemble() {
    await rm(check, { recursive: true, force: true });
    await clone(repo, check, modules, signal);
    await cp(join(repo, "apps", id), join(check, "apps", id), { recursive: true });
    register(join(check, "apps/installed.json"), id, report.allow);
    await git(check, signal, "add", "apps");
    // 被忽略的文件不在 patch 里，也不能留下来参与验证。
    await git(check, signal, "clean", "-fdXq", "--", `apps/${id}`);
    await git(check, signal, "diff", "--cached", "--binary", "--output=" + patch);
    report.files = lines(await git(check, signal, "diff", "--cached", "--name-only", "-z"));
  }

  async function verify() {
    const tests = report.files.filter((path) => path.startsWith(`apps/${id}/tests/`) && path.endsWith(".test.ts"));
    if (!tests.length) throw new Error(`没有测试，请写在 apps/${id}/tests/*.test.ts`);
    const table: Record<string, string[]> = {
      check: ["just", "check"],
      "verify-plugins": ["just", "verify-plugins"],
      tests: ["node", "--test", ...tests],
      smoke: ["env", "SMOKE_APP=" + id, "node", "--test", join(home, "just/smoke.ts")],
    };
    const results = await Promise.all(
      Object.entries(table).map(async ([name, command]) => ({
        name,
        ...(await run(command, { ...sandbox, cwd: check, log: join(dir, `check-${name}.log`), timeoutMs: checkTimeout })),
      })),
    );
    report.checks = results.map(({ name, ok }) => ({ name, ok }));
    const failed = results.filter(({ ok }) => !ok);
    if (failed.length)
      throw new Error("验证没通过\n" + failed.map(({ name, detail }) => `[${name}] ${detail}`).join("\n\n"));
  }

  async function attempt(round: number, previous: string) {
    Object.assign(report, { files: [], allow: [], checks: [] });
    await rm(unmet, { force: true });
    const worker = await work(round, previous);
    if (!worker.ok) throw new Error(worker.detail);
    // json 模式下模型报错，Pi 也返回 0，原因只在输出末尾。
    if (!existsSync(join(repo, "apps", id, "app.json")))
      throw new Error(`没有生成 apps/${id}/app.json\n${worker.detail}`);
    report.allow = await inspect(repo, id, signal);
    await assemble();
    await verify();
    if (existsSync(unmet)) report.unmet = readFileSync(unmet, "utf8").trim();
    renameSync(patch, join(dir, "app.patch"));
  }

  try {
    const before = await formalStatus();
    await clone(formal, repo, modules, signal);
    report.base = (await git(repo, signal, "rev-parse", "HEAD")).trim();
    let previous = "这是第一轮。";
    for (let round = 1; ; round++) {
      try {
        await attempt(round, previous);
        break;
      } catch (error) {
        signal.throwIfAborted();
        if (round === rounds) throw error;
        previous = (error as Error).message;
      }
    }
    const touched = (await formalStatus()) !== before;
    report.ok = true;
    return delivery(report, dir, touched);
  } catch (error) {
    report.reason = signal.aborted ? "已中止" : (error as Error).message;
    throw new Error(`没有做成 ${name}（${id}）。${report.reason}\n运行目录 ${dir}`, { cause: error });
  } finally {
    // 先写完再改名，中途退出不会留下读不出的半份报告。
    writeFileSync(join(tmp, "report.json"), JSON.stringify(report, null, 2) + "\n");
    renameSync(join(tmp, "report.json"), join(dir, "report.json"));
  }
}

function delivery({ id, name, base, files, allow, checks, unmet }: Report, dir: string, touched: boolean) {
  const patch = `'${join(dir, "app.patch").replaceAll("'", `'\\''`)}'`;
  return [
    `${name}（${id}）已生成并通过验证，还没有安装。`,
    ...(unmet ? ["", "没做到的需求", unmet] : []),
    "",
    "文件",
    ...files.map((path) => "  " + path),
    `建议准许的能力　${allow.join("、") || "无"}`,
    `验证　${checks.map(({ name }) => name + " 通过").join("、")}`,
    `基线　${base.slice(0, 7)}`,
    `运行目录　${dir}`,
    "",
    "看过 patch 后，在仓库目录安装",
    `  git apply --check ${patch} && git apply ${patch}`,
    `  just apps add ${id}`,
    "  用 /quit 退出，再运行 just aoa",
    "撤销",
    `  just apps remove ${id}`,
    `  git apply -R ${patch}`,
    ...(touched ? ["", "生成期间正式目录有改动。worker 写不到那里，多半是你自己改的，可用 git status 核对。"] : []),
  ].join("\n");
}
