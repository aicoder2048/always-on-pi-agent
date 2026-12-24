import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import type { AppChange } from "../../runtime/app-api.ts";
import { appFiles, digest, installedMark, itemsOf, reports, type Report } from "./build.ts";
import { localOnly } from "./gate.ts";
import { exceptList, listPath, permit, register, relist, unregister } from "./registry.ts";

// 装上和撤销应用生成器交出的结果，在正式目录里运行。热安装和 just install-app 共用。

/** 一份能装的结果。`code` 认准这一份，内容变了就不是它了。 */
export type Made = Report & { dir: string; patch: string; code: string };

function git(...args: string[]) {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  return execFileSync("git", args, { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}
function fits({ patch }: Made, ...args: string[]) {
  try {
    git("apply", "--check", exceptList, ...args, patch);
    return true;
  } catch {
    return false;
  }
}
const choose = (action: "add" | "remove", id: string) =>
  execFileSync(process.execPath, ["just/apps.ts", action, id], { stdio: ["ignore", "ignore", "pipe"] });

function put(made: Made) {
  git("apply", exceptList, made.patch);
  (made.kind === "change" ? permit : register)(listPath, made.id, made.allow);
}
function take(made: Made) {
  git("apply", "-R", exceptList, made.patch);
  if (made.kind === "change") permit(listPath, made.id, [], made.added);
  else unregister(listPath, made.id);
}

export const codeOf = (dir: string) =>
  createHash("sha256").update(basename(dir) + "\0").update(readFileSync(join(dir, "app.patch"))).digest("hex").slice(0, 12);

/** 做好的结果，新的在前。 */
export const made = (id?: string): Made[] =>
  reports()
    .filter((report) => report.ok && (!id || report.id === id) && existsSync(join(report.dir, "app.patch")))
    .map((report) => ({ ...report, patch: join(report.dir, "app.patch"), code: codeOf(report.dir) }));
export const isNew = ({ kind }: Pick<Made, "kind">) => kind !== "change";
/** 这一份装着，而且装好后没再改过。 */
export const isInstalled = (target: Made) => fits(target, "-R");
/** 能退回的最近一份。 */
export const undoable = (id: string) => made(id).find(isInstalled);
export const label = ({ name, id, kind, created }: Made) =>
  `${name}（${id}），${new Date(created).toLocaleString("zh-CN")} ${kind === "change" ? "修改" : "新建"}的`;

/** 把应用的文件复制一份，不含被忽略的。 */
function copyApp(id: string, to: string, root: string, files: string[]) {
  mkdirSync(to, { recursive: true });
  for (const path of files) {
    const target = join(to, relative(join("apps", id), path));
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(root, path), target);
  }
}
function withCopy<T>(id: string, run: (dir: string) => T, root = ".", files = appFiles(root, id)): T {
  const dir = mkdtempSync(join(tmpdir(), "aoa-app-"));
  try {
    copyApp(id, dir, root, files);
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const choices = "context/apps.json";
const readChoices = (): Record<string, boolean> => (existsSync(choices) ? JSON.parse(readFileSync(choices, "utf8")) : {});
/** 本机的选择。没写过时为空，内容坏了也当作没写过，因为坏的写不进去，没有要改回的。 */
function chosen(id: string): boolean | undefined {
  try {
    return readChoices()[id];
  } catch {
    return undefined;
  }
}
function setChoice(id: string, on: boolean | undefined) {
  if (chosen(id) === on) return;
  const all = readChoices();
  if (on === undefined) delete all[id];
  else all[id] = on;
  writeFileSync(choices + ".tmp", JSON.stringify(all, null, 2) + "\n", { mode: 0o600 });
  renameSync(choices + ".tmp", choices);
}

/** 这份补丁碰过的文件。 */
const touchedBy = ({ patch }: Made) =>
  git("apply", "--numstat", "-z", patch).split("\0").filter(Boolean).map((line) => line.split("\t")[2]).filter((path) => path !== listPath);
/** 这些文件现在的样子，没有的也算。 */
function stateOf(paths: readonly string[]) {
  const hash = createHash("sha256");
  for (const path of paths) hash.update(path + "\0" + (existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : "") + "\0");
  return hash.digest("hex");
}

/**
 * 动手之前的样子，存在运行目录里，做成后删掉。只管补丁会碰的那几个文件，应用目录里的其他文件不看也不动。
 * `after` 是改完时的样子。现在的文件和它一样，才能放心复原。
 */
const snapshot = ({ dir }: Made) => join(dir, "before");
type Saved = { paths: string[]; before: string; after?: string; list: string; listAfter?: string; chosen?: boolean };
const read = (target: Made): Saved => JSON.parse(readFileSync(join(snapshot(target), "saved.json"), "utf8"));
export const isUnfinished = (target: Made) => existsSync(snapshot(target));

function save({ id, ...target }: Made, paths: string[]) {
  const draft = snapshot({ id, ...target }) + ".tmp";
  rmSync(draft, { recursive: true, force: true });
  mkdirSync(draft, { recursive: true });
  for (const path of paths.filter((path) => existsSync(path))) {
    mkdirSync(dirname(join(draft, path)), { recursive: true });
    copyFileSync(path, join(draft, path));
  }
  const saved: Saved = { paths, before: stateOf(paths), list: readFileSync(listPath, "utf8"), chosen: chosen(id) };
  writeFileSync(join(draft, "saved.json"), JSON.stringify(saved));
  // 写齐了才改名，不会留下半份。
  renameSync(draft, snapshot({ id, ...target }));
}
/** 记下改完的样子。 */
function mark(target: Made) {
  const path = join(snapshot(target), "saved.json");
  const saved = read(target);
  writeFileSync(path + ".tmp", JSON.stringify({ ...saved, after: stateOf(saved.paths), listAfter: readFileSync(listPath, "utf8") }));
  renameSync(path + ".tmp", path);
}
/**
 * 复原到动手之前。没有动过手就什么都不做，所以可以重复执行。
 * 文件后来又被改过就停下，不去盖掉。`sure` 表示刚刚改到一半出错，是自己改的。
 * 返回有没有真的退回文件。
 */
function restore(target: Made, sure = false): boolean {
  if (!isUnfinished(target)) return false;
  const { id } = target;
  const { paths, before, after, list, listAfter, chosen: choice } = read(target);
  const now = stateOf(paths);
  if (!sure && now !== before && now !== after)
    throw new Error(`apps/${id} 上次更换到一半，之后代码又变过，不敢自动复原。原来的文件在 ${snapshot(target)}。请在电脑上核对好，再删掉这个目录。`);
  if (now !== before)
    for (const path of paths) {
      const old = join(snapshot(target), path);
      if (existsSync(old)) {
        mkdirSync(dirname(path), { recursive: true });
        copyFileSync(old, path);
      } else {
        rmSync(path, { force: true });
        dropEmpty(dirname(path));
      }
    }
  const listed = readFileSync(listPath, "utf8");
  // 登记文件里有别的应用。后来又变过时，只改这一项。
  if (sure || listed === listAfter) writeFileSync(listPath, list);
  else if (listed !== list) relist(listPath, id, list);
  setChoice(id, choice);
  settle(target);
  return now !== before;
}
/** 从这里往上，去掉空的目录，到应用目录为止。 */
function dropEmpty(dir: string) {
  while (dir.startsWith("apps/") && existsSync(dir) && !readdirSync(dir).length) {
    rmdirSync(dir);
    dir = dirname(dir);
  }
}
/** 做成了，不再需要动手之前的样子。先改名再删，删到一半退出也不会被当成一份完整的。 */
export function settle(target: Made) {
  if (!isUnfinished(target)) return;
  const old = snapshot(target) + ".old";
  rmSync(old, { recursive: true, force: true });
  renameSync(snapshot(target), old);
  rmSync(old, { recursive: true, force: true });
}

/** 没有指纹的，核对不了装上的是不是验证过的那一份。 */
export const outdated = (target: Made) => !target.digest;
export const redo = "这一份是旧版应用生成器做的，手机上核对不了。请让青鸟重做一次，或回电脑上装。";
/** 有风险的写法，按现在装着的版本来看。没有就能直接在手机上装，有就要先授权。 */
export function phoneRisks({ id, dir }: Made): string[] {
  const check = join(dir, "check");
  // 验证时可能多出缓存之类的文件，它们不会装上。做好的文件当时都已 git add。
  const files = appFiles(check, id, "-c");
  return withCopy(id, (now) => withCopy(id, (next) => localOnly(next, now), check, files));
}

/** 改文件的一次尝试。中途出错或被打断，都能回到动手之前。做成后要调用 `settle`。`plan` 先查能不能做，返回要动哪几份和怎么做。 */
function attempt(target: Made, plan: () => { uses: Made[]; act: () => void } | undefined): Pick<AppChange, "apply" | "undo"> {
  return {
    undo: () => void restore(target),
    apply() {
      // 上次可能换到一半就退出了，不管是哪一份，先复原。
      const undone = made(target.id).filter((other) => restore(other) && other.code !== target.code);
      try {
        const planned = plan();
        if (!planned) return;
        save(target, [...new Set(planned.uses.flatMap(touchedBy))].sort());
        planned.act();
        mark(target);
      } catch (error) {
        restore(target, true);
        const state = undone.length ? `上次没换完的 ${undone.map(label).join("、")}已经退回，想用请重新装。` : "什么都没有改动。";
        throw new Error(`${(error as Error).message}\n${state}`, { cause: error });
      }
    },
  };
}

/** 装着的是哪一份，要先退掉才能装 `target`。装着的比它新就报错，不悄悄去掉后来的修改。 */
function replaced(target: Made): Made {
  const previous = made(target.id).find((other) => other.code !== target.code && isInstalled(other));
  if (!previous) throw new Error(`装不上 ${label(target)}。做好之后代码又变了，请让青鸟重做一次。`);
  const [had, will] = [itemsOf(previous), itemsOf(target)];
  if (previous.created > target.created || previous.kind !== target.kind || had.some((item, i) => item !== will[i]))
    throw new Error(`装着的 ${label(previous)}，装这一份会丢掉那次的修改。想要这一份，请先退回，或让青鸟重做一次。`);
  return previous;
}

/** 装上这一份。给了 `approved` 就是在手机上装，只许有这几条用户授权过的风险。动手前查一遍，装上后对实际的文件再查一遍。 */
export function installing(target: Made, approved?: readonly string[]): AppChange {
  const { id } = target;
  const app = join("apps", id);
  const refuse = (risks: string[]) => {
    const more = risks.filter((risk) => !approved!.includes(risk));
    if (more.length) throw new Error(`有风险的写法还没授权：${more.join("；")}。请重新点一次卡片上的按钮。`);
  };
  const act = (previous?: Made) => {
    if (previous) {
      take(previous);
      mark(target);
    }
    if (!fits(target)) throw new Error(`装不上 ${label(target)}。做好之后代码又变了，请让青鸟重做一次。`);
    put(target);
    // 换好文件马上记下，之后不管停在哪一步，下次都认得出来。
    mark(target);
    if (isNew(target)) choose("add", id);
  };
  const steps = attempt(target, () => {
    const stray = touchedBy(target).filter((path) => !path.startsWith(app + "/"));
    if (stray.length) throw new Error(`这一份要改 ${app}/ 以外的文件：${stray.join("、")}。没有装。`);
    // 上次装好了，只是还没记下就退出了。
    if (isInstalled(target)) return;
    if (approved && outdated(target)) throw new Error(redo);
    if (approved) refuse(phoneRisks(target));
    // 做这一份时，用户先装了它所包含的前一份。退回前一份，再换成这一份。
    const previous = fits(target) ? undefined : replaced(target);
    return {
      uses: previous ? [previous, target] : [target],
      act: () =>
        approved
          ? withCopy(id, (old) => {
              act(previous);
              if (digest(".", id) !== target.digest) throw new Error("装上的文件和通过验证的不一样。");
              refuse(withCopy(id, (now) => localOnly(now, old)));
            })
          : act(previous),
    };
  });
  return { ...steps, ...(isNew(target) && { active: true }) };
}

/** 撤销这一份，数据不动。 */
export function removing(target: Made): AppChange {
  const steps = attempt(target, () => {
    const last = undoable(target.id);
    if (!last) throw new Error(`没装着 ${label(target)}，或装好后代码又改过，那要用 git 退回。`);
    if (last.code !== target.code) throw new Error(newer(last));
    return {
      uses: [target],
      act() {
        if (isNew(target)) choose("remove", target.id);
        take(target);
      },
    };
  });
  return { ...steps, ...(isNew(target) && { active: false }) };
}
export const newer = (last: Made) => `之后又装了更新的一份：${label(last)}。请先退回那一份。`;

/** 记下装过了。之后即使撤销，新的修改也不会再带上它。 */
export function markInstalled(target: Made) {
  writeFileSync(installedMark(target.dir), "");
  settle(target);
}
