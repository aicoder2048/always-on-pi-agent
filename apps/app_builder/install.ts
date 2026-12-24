import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { AppChange } from "../../runtime/app-api.ts";
import { digest, installedMark, reports, type Report } from "./build.ts";
import { localOnly } from "./gate.ts";
import { exceptList, listPath, permit, register, unregister } from "./registry.ts";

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

/** 不能在手机上装的原因，按现在装着的版本来看。没有就能装。 */
export function phoneBlockers(target: Made): string[] {
  if (!target.digest) return ["这一份是旧版应用生成器做的，没有留下核对用的指纹"];
  return localOnly(join(target.dir, "check/apps", target.id), join("apps", target.id));
}

/** 装上这一份。`phone` 为真时，对实际装上的文件再把一次关，不过就退回。 */
export function installing(target: Made, phone = false): AppChange {
  const { id } = target;
  const app = join("apps", id);
  let previous: Made | undefined;
  let done = false;
  function undo() {
    if (!done) return;
    if (isNew(target)) choose("remove", id);
    take(target);
    if (previous) put(previous);
    done = false;
  }
  function apply() {
    const stray = git("apply", "--numstat", "-z", target.patch)
      .split("\0").filter(Boolean).map((line) => line.split("\t")[2]).filter((path) => path !== listPath && !path.startsWith(app + "/"));
    if (stray.length) throw new Error(`这一份要改 ${app}/ 以外的文件：${stray.join("、")}。没有装。`);
    // 装到一半被重启打断的，先退掉再从头来，检查一项不少。
    if (isInstalled(target)) take(target);
    // 做这一份时，用户先装了它所包含的前一份。退回前一份，再换成这一份。
    if (!fits(target)) previous = made(id).find((other) => other.code !== target.code && isInstalled(other));
    const before = mkdtempSync(join(tmpdir(), "aoa-before-"));
    try {
      if (existsSync(app)) cpSync(app, before, { recursive: true });
      if (previous) take(previous);
      if (!fits(target)) {
        if (previous) put(previous);
        throw new Error(`装不上 ${label(target)}。做好之后代码又变了，请让青鸟重做一次。什么都没有改动。`);
      }
      put(target);
      if (isNew(target)) choose("add", id);
      done = true;
      if (!phone) return;
      const reasons = localOnly(app, before);
      if (digest(".", id) !== target.digest) reasons.push("装上的文件和通过验证的不一样");
      if (reasons.length) throw new Error(`这一份要回电脑上装：${reasons.join("；")}。`);
    } catch (error) {
      undo();
      throw error;
    } finally {
      rmSync(before, { recursive: true, force: true });
    }
  }
  return { apply, undo, ...(isNew(target) && { active: true }) };
}

/** 撤销这一份，数据不动。 */
export function removing(target: Made): AppChange {
  let done = false;
  return {
    apply() {
      if (!isInstalled(target)) throw new Error(`没装着 ${label(target)}，或装好后代码又改过，那要用 git 退回。`);
      if (isNew(target)) choose("remove", target.id);
      take(target);
      done = true;
    },
    undo() {
      if (!done) return;
      put(target);
      if (isNew(target)) choose("add", target.id);
      done = false;
    },
    ...(isNew(target) && { active: false }),
  };
}

/** 记下装过了。之后即使撤销，新的修改也不会再带上它。 */
export const markInstalled = ({ dir }: Made) => writeFileSync(installedMark(dir), "");
