import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import type { AppChange } from "../../runtime/app-api.ts";
import { appFiles, digest, installedMark, itemsOf, reports, type Report } from "./build.ts";
import { localOnly } from "./gate.ts";
import { exceptList, granted, isListed, listPath, permit, register, unregister } from "./registry.ts";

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

/** 把应用现在的文件复制一份，不含被忽略的。 */
function copyApp(id: string, to: string) {
  mkdirSync(to, { recursive: true });
  for (const path of appFiles(".", id)) {
    const target = join(to, relative(join("apps", id), path));
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(path, target);
  }
}
function withCopy<T>(id: string, run: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "aoa-app-"));
  try {
    copyApp(id, dir);
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const choices = "context/apps.json";
function chosen(id: string): boolean | undefined {
  try {
    return JSON.parse(readFileSync(choices, "utf8"))[id];
  } catch {
    // 没有这个文件，或内容坏了。坏的写不进去，所以也没有要改回的。
    return undefined;
  }
}

/** 动手之前的样子，存在运行目录里。中途退出后，下次启动据此先复原。做成后删掉。 */
const snapshot = ({ dir }: Made) => join(dir, "before");
type Saved = { allow?: string[]; chosen?: boolean };
export const isUnfinished = (target: Made) => existsSync(snapshot(target));

function save(target: Made) {
  const { id } = target;
  const draft = snapshot(target) + ".tmp";
  rmSync(draft, { recursive: true, force: true });
  copyApp(id, join(draft, "app"));
  const saved: Saved = { allow: isListed(listPath, id) ? granted(listPath, id) : undefined, chosen: chosen(id) };
  writeFileSync(join(draft, "saved.json"), JSON.stringify(saved));
  // 写齐了才改名，不会留下半份。
  renameSync(draft, snapshot(target));
}
/** 复原到动手之前。没有动过手就什么都不做，所以可以重复执行。 */
function restore(target: Made) {
  if (!isUnfinished(target)) return;
  const { id } = target;
  const saved: Saved = JSON.parse(readFileSync(join(snapshot(target), "saved.json"), "utf8"));
  for (const path of appFiles(".", id)) rmSync(path);
  // 没登记的目录里也可能有用户手写的代码，一样要放回去。
  cpSync(join(snapshot(target), "app"), join("apps", id), { recursive: true });
  if (saved.allow) {
    register(listPath, id, saved.allow);
    permit(listPath, id, saved.allow, granted(listPath, id).filter((name) => !saved.allow!.includes(name)));
  }
  if (isListed(listPath, id) && (chosen(id) ?? false) !== (saved.chosen ?? false)) choose(saved.chosen ? "add" : "remove", id);
  if (!saved.allow) {
    unregister(listPath, id);
    dropEmpty(join("apps", id));
  }
  rmSync(snapshot(target), { recursive: true });
}
/** 删掉只剩空目录的应用目录。里面还有被忽略的文件时留着。 */
function dropEmpty(dir: string) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) dropEmpty(join(dir, entry.name));
  if (!readdirSync(dir).length) rmdirSync(dir);
}

/** 不能在手机上装的原因，按现在装着的版本来看。没有就能装。 */
export function phoneBlockers(target: Made): string[] {
  if (!target.digest) return ["这一份是旧版应用生成器做的，没有留下核对用的指纹"];
  return withCopy(target.id, (now) => localOnly(join(target.dir, "check/apps", target.id), now));
}

/** 改文件的一次尝试。中途出错或被打断，都能回到动手之前。做成后要调用 `settle`。 */
function attempt(target: Made, run: () => void): Pick<AppChange, "apply" | "undo"> {
  const undo = () => restore(target);
  return {
    undo,
    apply() {
      // 上次可能换到一半就退出了，不管是哪一份，先复原。
      made(target.id).forEach(restore);
      save(target);
      try {
        run();
      } catch (error) {
        undo();
        throw error;
      }
    },
  };
}
/** 做成了，不再需要动手之前的样子。 */
export const settle = (target: Made) => rmSync(snapshot(target), { recursive: true, force: true });

/** 装着的是哪一份，要先退掉才能装 `target`。装着的比它新就报错，不悄悄去掉后来的修改。 */
function replaced(target: Made): Made {
  const previous = made(target.id).find((other) => other.code !== target.code && isInstalled(other));
  if (!previous) throw new Error(`装不上 ${label(target)}。做好之后代码又变了，请让青鸟重做一次。什么都没有改动。`);
  const [had, will] = [itemsOf(previous), itemsOf(target)];
  if (previous.kind !== target.kind || had.some((item, i) => item !== will[i]))
    throw new Error(`装着的 ${label(previous)}，装这一份会丢掉那次的修改。想要这一份，请先退回，或让青鸟重做一次。什么都没有改动。`);
  return previous;
}

/** 装上这一份。`phone` 为真时要过放行检查，动手前查一遍，装上后对实际的文件再查一遍。 */
export function installing(target: Made, phone = false): AppChange {
  const { id } = target;
  const app = join("apps", id);
  const refuse = (reasons: string[]) => {
    if (reasons.length) throw new Error(`这一份要回电脑上装：${reasons.join("；")}。`);
  };
  const steps = attempt(target, () => {
    const stray = git("apply", "--numstat", "-z", target.patch)
      .split("\0").filter(Boolean).map((line) => line.split("\t")[2]).filter((path) => path !== listPath && !path.startsWith(app + "/"));
    if (stray.length) throw new Error(`这一份要改 ${app}/ 以外的文件：${stray.join("、")}。没有装。`);
    // 上次装好了，只是还没记下就退出了。
    if (isInstalled(target)) return;
    if (phone) refuse(phoneBlockers(target));
    // 做这一份时，用户先装了它所包含的前一份。退回前一份，再换成这一份。
    if (!fits(target)) take(replaced(target));
    if (!fits(target)) throw new Error(`装不上 ${label(target)}。做好之后代码又变了，请让青鸟重做一次。什么都没有改动。`);
    put(target);
    if (isNew(target)) choose("add", id);
    if (!phone) return;
    const reasons = withCopy(id, (now) => localOnly(now, join(snapshot(target), "app")));
    if (digest(".", id) !== target.digest) reasons.push("装上的文件和通过验证的不一样");
    refuse(reasons);
  });
  return { ...steps, ...(isNew(target) && { active: true }) };
}

/** 撤销这一份，数据不动。 */
export function removing(target: Made): AppChange {
  const steps = attempt(target, () => {
    const last = undoable(target.id);
    if (!last) throw new Error(`没装着 ${label(target)}，或装好后代码又改过，那要用 git 退回。`);
    if (last.code !== target.code) throw new Error(newer(last));
    if (isNew(target)) choose("remove", target.id);
    take(target);
  });
  return { ...steps, ...(isNew(target) && { active: false }) };
}
export const newer = (last: Made) => `之后又装了更新的一份：${label(last)}。请先退回那一份。`;

/** 记下装过了。之后即使撤销，新的修改也不会再带上它。 */
export function markInstalled(target: Made) {
  writeFileSync(installedMark(target.dir), "");
  settle(target);
}
