import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync,
  writeFileSync,
} from "node:fs";
import { cp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { appName } from "./installed.ts";
import { parseChange, parseRequest, type Change, type Request } from "./request.ts";
import { run, type Sandbox } from "./sandbox.ts";
import { exceptList, granted, listPath, permit, register } from "./registry.ts";
import { describe, explain, scan } from "./scan.ts";
import { runPi } from "./worker.ts";

const home = import.meta.dirname;
const rounds = 2;
const checkTimeout = 10 * 60_000;

const Manifest = Type.Object({ id: Type.String(), version: Type.Integer(), capabilities: Type.Array(Type.String()), channels: Type.Array(Type.String()), remoteTools: Type.Optional(Type.Array(Type.String())) });

export type Report = {
  id: string;
  name: string;
  /** 旧记录没有，都是新建。 */
  kind?: "new" | "change";
  /** 交给 worker 的需求。旧记录没有。 */
  request?: Request | Change;
  ok: boolean;
  reason?: string;
  /** 生成时正式目录的提交。 */
  base: string;
  files: string[];
  /** 建议准许的能力，即应用清单声明的能力。 */
  allow: string[];
  checks: { name: string; ok: boolean }[];
  /** 通过验证的应用目录的指纹。旧记录没有。 */
  digest?: string;
  /** 装上时要新准许的能力，撤销时收回。 */
  added?: string[];
  /** 应用清单声明的渠道。 */
  channels?: string[];
  /** 在 Telegram 聊天里也能用的工具。 */
  remoteTools?: string[];
  /** 装上后会有的各项修改，含接着往下改的那几份。 */
  includes?: string[];
  /** worker 用大白话写的说明。 */
  summary?: string;
  /** 程序查到的、需要留意的写法。 */
  risks?: string[];
  /** worker 说明的没做到的需求。 */
  unmet: string;
  created: string;
};

export const runsPath = () => join(homedir(), ".cache/always-on-agent/app_builder");

/** 已结束的生成记录，新的在前。 */
export function reports(): (Report & { dir: string })[] {
  if (!existsSync(runsPath())) return [];
  return readdirSync(runsPath())
    .map((name) => join(runsPath(), name))
    .filter((dir) => existsSync(join(dir, "report.json")))
    .map((dir) => ({ ...JSON.parse(readFileSync(join(dir, "report.json"), "utf8")), dir }))
    .sort((a, b) => b.created.localeCompare(a.created));
}

/** 装过的结果留下这个记号。之后即使撤销，也不算还没装，新的修改不会再带上它。 */
export const installedMark = (dir: string) => join(dir, "installed");

/** 不读用户的 git 配置，免得 diff 前缀、钩子等设置影响 patch。 */
async function git(cwd: string, signal: AbortSignal, ...args: string[]) {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  return (await promisify(execFile)("git", args, { cwd, signal, env, maxBuffer: 1 << 26 })).stdout;
}
/** 应用目录里的全部文件，不含被忽略的。 */
export function appFiles(root: string, id: string, which: "-c" | "-co" = "-co"): string[] {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const list = execFileSync("git", ["ls-files", "-z", which, "--exclude-standard", "--", `apps/${id}`], { cwd: root, env, encoding: "utf8" });
  return [...new Set(lines(list))].filter((path) => existsSync(join(root, path))).sort();
}
/** 这些文件的指纹。验证前和装上后各算一次，应当相同。 */
export function digest(root: string, id: string) {
  const hash = createHash("sha256");
  for (const path of appFiles(root, id)) {
    const content = readFileSync(join(root, path));
    hash.update(`${path}\0${content.length}\0`).update(content);
  }
  return hash.digest("hex");
}
const lines = (output: string) => output.split("\0").filter(Boolean);

async function clone(from: string, to: string, modules: string, signal: AbortSignal) {
  await git(from, signal, "clone", "--quiet", "--no-hardlinks", from, to);
  await git(to, signal, "remote", "remove", "origin");
  symlinkSync(modules, join(to, "node_modules"));
  // .gitignore 里的 node_modules/ 只匹配目录，不匹配链接。
  writeFileSync(join(to, ".git/info/exclude"), "/node_modules\n");
}

const mailAuthorizationTest = "tests/mail-authorization-host.test.ts";

async function copyUncommittedBaseline(formal: string, repo: string, signal: AbortSignal) {
  const changed = lines(
    await git(formal, signal, "--no-optional-locks", "status", "--porcelain", "-uall", "-z", "--no-renames", "--",
      "apps", "runtime/*.ts", "channels/telegram/*.ts", "channels/tui/*.ts", "services/mail/*.ts", "tests/host-fixture.ts", mailAuthorizationTest),
  ).map((line) => line.slice(3));
  if (!changed.length) return;
  for (const path of changed) {
    const from = join(formal, path);
    if (!existsSync(from)) rmSync(join(repo, path), { force: true });
    else if (lstatSync(from).isFile()) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      copyFileSync(from, join(repo, path));
    }
  }
  await commit(repo, signal, ".");
}
async function commit(repo: string, signal: AbortSignal, scope = "apps") {
  await git(repo, signal, "add", "-A", "--", scope);
  await git(repo, signal, "-c", "user.name=app_builder", "-c", "user.email=app_builder@localhost", "commit", "-q", "--allow-empty", "-m", "基线");
}

const manifestOf = (root: string, id: string): unknown => JSON.parse(readFileSync(join(root, "apps", id, "app.json"), "utf8"));

/** worker 只能动这一个应用。返回应用的清单。 */
async function inspect(repo: string, id: string, signal: AbortSignal) {
  const app = `apps/${id}/`;
  const changed = lines(await git(repo, signal, "status", "--porcelain", "-uall", "-z", "--no-renames"));
  const stray = changed.map((line) => line.slice(3)).filter((path) => path !== "apps/installed.json" && !path.startsWith(app));
  if (stray.length) throw new Error(`改了 ${app} 以外的文件：${stray.join("、")}`);
  for (const file of readdirSync(join(repo, app), { recursive: true, withFileTypes: true }))
    if (file.name === ".git" || (!file.isFile() && !file.isDirectory()))
      throw new Error(`${app} 里只能有普通文件和目录，不能有 ${file.name}`);
  if (!changed.some((line) => line.slice(3).startsWith(app))) throw new Error(`${app} 没有任何改动`);
  const manifest = manifestOf(repo, id);
  if (!Value.Check(Manifest, manifest) || manifest.id !== id)
    throw new Error(`${app}app.json 有误，id 应为 ${id}，version 应为整数，capabilities 和 channels 应为字符串数组`);
  return manifest;
}

/**
 * 把做好、还没装的最近一份修改套进副本，接着往下改。副本此时与正式目录一致。
 * 用户只装了它所包含的前几份时，先退掉再套，结果只含没装的那几项。
 */
async function stack(id: string, repo: string, signal: AbortSignal): Promise<string[]> {
  const made = reports().filter((report) => report.ok && report.id === id && existsSync(join(report.dir, "app.patch")));
  const [last, ...earlier] = made;
  if (last?.kind !== "change" || existsSync(installedMark(last.dir))) return [];
  const apply = (report: { dir: string }, ...args: string[]) =>
    git(repo, signal, "apply", exceptList, ...args, join(report.dir, "app.patch"));
  const fits = async (report: { dir: string }, ...args: string[]) => {
    try {
      await apply(report, "--check", ...args);
      return true;
    } catch {
      signal.throwIfAborted();
      return false;
    }
  };
  let skip = 0;
  if (!(await fits(last))) {
    const all = itemsOf(last);
    let before: (typeof made)[number] | undefined;
    for (const report of earlier) {
      const part = report.kind === "change" ? itemsOf(report) : [];
      if (part.length && part.length < all.length && part.every((item, i) => item === all[i]) && (await fits(report, "-R"))) {
        before = report;
        break;
      }
    }
    // 已经装上，或装着的代码又变过，都从装着的版本改起。
    if (!before) return [];
    await apply(before, "-R");
    if (!(await fits(last))) {
      await apply(before);
      return [];
    }
    skip = itemsOf(before).length;
  }
  await apply(last);
  permit(join(repo, listPath), id, last.allow);
  await commit(repo, signal);
  return itemsOf(last).slice(skip);
}

type Options = { timeoutMs?: number };
/** 一份修改包含的各项要求。 */
export const itemsOf = (report: Report) => report.includes ?? (report.kind === "change" ? [(report.request as Change).change] : []);
export const build = (text: string, signal: AbortSignal, options?: Options) => {
  const request = parseRequest(text);
  return produce("new", request, request.name, signal, options);
};
export const change = (text: string, signal: AbortSignal, options?: Options) => {
  const request = parseChange(text);
  return produce("change", request, appName(request.id), signal, options);
};

/** 生成或修改一个应用，返回交付说明。没做成时抛错，运行目录都保留。`timeoutMs` 是每轮 worker 的时限。 */
async function produce(
  kind: "new" | "change",
  request: Request | Change,
  name: string,
  signal: AbortSignal,
  { timeoutMs = 30 * 60_000 }: Options = {},
): Promise<string> {
  const { id } = request;
  const formal = realpathSync(".");
  const created = new Date().toISOString();
  mkdirSync(runsPath(), { recursive: true, mode: 0o700 });
  const dir = join(realpathSync(runsPath()), `${id}-${created.replace(/\D/g, "")}`);
  mkdirSync(dir, { mode: 0o700 });
  const [repo, check, tmp, decisions, unmet, summary] = [
    "repo", "check", "tmp", "decisions.tsv", "unmet.md", "summary.md",
  ].map((file) => join(dir, file));
  // 验证通过后才移到运行目录，那里的 app.patch 一定可以装。
  const patch = join(tmp, "app.patch");
  mkdirSync(tmp);
  writeFileSync(join(dir, "request.json"), JSON.stringify(request, null, 2) + "\n");
  const report: Report = { id, name, kind, request, ok: false, base: "", files: [], allow: [], checks: [], unmet: "", created };
  const modules = join(formal, "node_modules");
  // 路径里不能带应用标识。守门测试会把工作目录写进提示词，再检查提示词里没有应用名。
  const temporary = realpathSync(mkdtempSync(join(tmpdir(), "aoa-build-")));
  const sandbox = { formal, tmp: temporary, signal } satisfies Partial<Sandbox>;
  const formalStatus = () => git(formal, signal, "--no-optional-locks", "status", "--porcelain");

  /** 副本里与正式目录一致的那个提交。 */
  let installedAt = "";
  /** 用户已经准许的能力。 */
  let allowed: string[] = [];
  /** 装着的版本的样子，新建时没有。 */
  let old: (Static<typeof Manifest> & { risks: ReturnType<typeof scan> }) | undefined;

  const work = (round: number, previous: string) =>
    runPi(
      {
        system: "worker-subagent.system.md",
        // 需求放在用户消息里，因为 Pi 只展开用户消息开头的 /skill:。
        user: kind === "new" ? "worker-subagent.build.user.md" : "worker-subagent.change.user.md",
        values: { id, request: JSON.stringify(request, null, 2), summary, decisions, unmet, tmp: temporary, previous },
        tools: "read,grep,find,ls,bash,edit,write",
        skills: true,
      },
      { ...sandbox, cwd: repo, writable: [summary, decisions, unmet], log: join(dir, `worker-${round}.jsonl`), timeoutMs },
    );

  /** 把应用装进干净副本，写出 patch。 */
  async function assemble() {
    await rm(check, { recursive: true, force: true });
    await clone(repo, check, modules, signal);
    // 先删掉旧的，worker 删除的文件才不会留下。
    await rm(join(check, "apps", id), { recursive: true, force: true });
    await cp(join(repo, "apps", id), join(check, "apps", id), { recursive: true });
    (kind === "new" ? register : permit)(join(check, "apps/installed.json"), id, report.allow);
    await git(check, signal, "add", "apps");
    // 被忽略的文件不在 patch 里，也不能留下来参与验证。
    await git(check, signal, "clean", "-fdXq", "--", `apps/${id}`);
    // 相对装着的版本，所以也含接着往下改的那几份。
    await git(check, signal, "diff", "--cached", "--binary", "--no-renames", "--output=" + patch, installedAt);
    report.files = lines(await git(check, signal, "diff", "--cached", "--name-only", "--no-renames", "-z", installedAt));
    // 要在验证之前算。验证会运行应用的测试，它们写得到这个副本。
    report.digest = digest(check, id);
  }

  async function verify() {
    const root = `apps/${id}/tests`;
    const tests = existsSync(join(check, root))
      ? (readdirSync(join(check, root), { recursive: true }) as string[]).filter((path) => path.endsWith(".test.ts")).map((path) => join(root, path))
      : [];
    if (!tests.length) throw new Error(`没有测试，请写在 apps/${id}/tests/*.test.ts`);
    if (id === "mail") tests.push(mailAuthorizationTest);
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
    for (const file of [unmet, summary]) await rm(file, { force: true });
    const worker = await work(round, previous);
    if (!worker.ok) throw new Error(worker.detail);
    // json 模式下模型报错，Pi 也返回 0，原因只在输出末尾。
    if (!existsSync(join(repo, "apps", id, "app.json")))
      throw new Error(`没有生成 apps/${id}/app.json\n${worker.detail}`);
    const manifest = await inspect(repo, id, signal);
    report.allow = manifest.capabilities;
    report.added = report.allow.filter((name) => !allowed.includes(name));
    report.channels = manifest.channels;
    report.remoteTools = manifest.remoteTools ?? [];
    report.summary = existsSync(summary) ? readFileSync(summary, "utf8").trim().slice(0, 1500) : "";
    if (!report.summary) throw new Error(`没有写大白话说明 ${summary}`);
    if (old && manifest.version !== old.version) throw new Error(`app.json 的 version 应保持 ${old.version}，改了就不能退回旧版`);
    await assemble();
    report.risks = describe(scan(join(check, "apps", id)), old?.risks);
    await verify();
    if (existsSync(unmet)) report.unmet = readFileSync(unmet, "utf8").trim();
    renameSync(patch, join(dir, "app.patch"));
  }

  try {
    const before = await formalStatus();
    await clone(formal, repo, modules, signal);
    report.base = (await git(repo, signal, "rev-parse", "HEAD")).trim();
    await copyUncommittedBaseline(formal, repo, signal);
    allowed = granted(join(repo, listPath), id);
    installedAt = (await git(repo, signal, "rev-parse", "HEAD")).trim();
    if (kind === "change") {
      const manifest = manifestOf(repo, id);
      if (!Value.Check(Manifest, manifest)) throw new Error(`apps/${id}/app.json 有误`);
      old = { ...manifest, risks: scan(join(repo, "apps", id)) };
      const { change, fresh } = request as Change;
      report.includes = [...(fresh ? [] : await stack(id, repo, signal)), change];
    }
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
    return delivery(report, dir, formal, touched, old);
  } catch (error) {
    report.reason = signal.aborted ? "已中止" : (error as Error).message;
    throw new Error(`没有做成 ${name}（${id}）。${report.reason}\n运行目录 ${dir}`, { cause: error });
  } finally {
    // 先写完再改名，中途退出不会留下读不出的半份报告。
    writeFileSync(join(tmp, "report.json"), JSON.stringify(report, null, 2) + "\n");
    renameSync(join(tmp, "report.json"), join(dir, "report.json"));
    await rm(temporary, { recursive: true, force: true });
  }
}

const quote = (path: string) => `'${path.replaceAll("'", `'\\''`)}'`;

function delivery(report: Report, dir: string, formal: string, touched: boolean, before?: Static<typeof Manifest>) {
  const { id, name, allow, summary, risks, unmet, checks, files } = report;
  const added = allow.filter((capability) => !before?.capabilities.includes(capability));
  const sign = (from: string[], to: string[], mark: string) => from.filter((c) => !to.includes(c)).map((c) => mark + c);
  const channels = before
    ? [...sign(report.channels!, before.channels, "增加 "), ...sign(before.channels, report.channels!, "去掉 ")]
    : report.channels!;
  const list = (items: string[]) => items.map((item) => "  " + item);
  return [
    `${name}（${id}）${before ? "改好了" : "做好了"}，验证通过，还没有安装。`,
    "",
    ...((report.includes?.length ?? 0) > 1
      ? ["之前做好、还没装的修改也在这一份里，装这一份就够了", ...list(report.includes!.map((item, i) => `${i + 1}. ${item}`)), ""]
      : []),
    "制作者的说明",
    ...list(summary!.split("\n")),
    ...(unmet ? ["", "没做到的需求", ...list(unmet.split("\n"))] : []),
    "",
    before ? "要多给它的权限" : "要给它的权限",
    ...list(added.length ? added.map(explain) : ["没有"]),
    ...(channels.length ? [`${before ? "声明的渠道有变化" : "声明的渠道"}　${channels.join("、")}`] : []),
    ...(report.remoteTools?.length ? [`在 Telegram 聊天里也能用的工具　${report.remoteTools.join("、")}`] : []),
    "",
    "程序自动检查代码（只看写法，不保证安全）",
    ...list(risks!),
    "",
    "想装就在青鸟里输入，马上能用，不用重启",
    `  /aoa:app_builder install ${id}`,
    "装了又不想要",
    `  /aoa:app_builder undo ${id}`,
    "青鸟没开时，在终端运行",
    `  cd ${quote(formal)}`,
    `  just install-app ${id}`,
    `  just install-app ${id} --undo`,
    "",
    `验证　${checks.map(({ name }) => name + " 通过").join("、")}`,
    `想看代码　${files.length} 个文件，在 ${join(dir, "check")}`,
    `编号　${basename(dir)}`,
    ...(touched ? ["", "制作期间正式目录有改动。worker 写不到那里，多半是你自己改的，可用 git status 核对。"] : []),
  ].join("\n");
}
