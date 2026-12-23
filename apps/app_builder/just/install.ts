import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installedMark, reports } from "../build.ts";

// 用法 just install-app <标识> [--undo]。装上或撤销应用生成器交出的最近一份结果。
function git(...args: string[]) {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  execFileSync("git", args, { env, stdio: ["ignore", "ignore", "pipe"] });
}
function fits(...args: string[]) {
  try {
    git("apply", "--check", ...args);
    return true;
  } catch {
    return false;
  }
}
const apps = (action: string, id: string) =>
  execFileSync(process.execPath, ["just/apps.ts", action, id], { stdio: ["ignore", "ignore", "inherit"] });

try {
  const [id, flag, ...rest] = process.argv.slice(2);
  if (!id || rest.length || (flag && flag !== "--undo")) throw new Error("用法 just install-app <应用标识> [--undo]");
  const made = reports()
    .filter((report) => report.ok && report.id === id)
    .map((report) => ({ ...report, patch: join(report.dir, "app.patch") }))
    .filter(({ patch }) => existsSync(patch));
  if (!made.length) throw new Error(`没有做好的 ${id}。在青鸟里用 /aoa:app_builder list 查看。`);
  const label = ({ name, kind, created }: (typeof made)[number]) =>
    `${name}（${id}），${new Date(created).toLocaleString("zh-CN")} ${kind === "change" ? "修改" : "新建"}的`;
  const restart = "在青鸟里输入 /quit，再运行 just aoa 生效。";
  if (flag) {
    const target = made.find(({ patch }) => fits("-R", patch));
    if (!target) throw new Error(`${id} 没有能撤销的。可能没装，或装好后代码又改过，那要用 git 退回。`);
    if (target.kind !== "change") apps("remove", id);
    git("apply", "-R", target.patch);
    console.log(`已撤销 ${label(target)}。你的数据还在。${restart}`);
  } else {
    // 只装最新的一份，不悄悄换成旧的。
    const target = made[0];
    if (fits("-R", target.patch)) throw new Error(`已经装过了：${label(target)}。${restart}`);
    // 做这一份时，用户先装了它所包含的前一份。退回前一份，再换成这一份。
    const previous = fits(target.patch) ? undefined : made.slice(1).find(({ patch }) => fits("-R", patch));
    if (previous) git("apply", "-R", previous.patch);
    if (!fits(target.patch)) {
      if (previous) git("apply", previous.patch);
      throw new Error(`装不上 ${label(target)}。做好之后代码又变了，请让青鸟重做一次。什么都没有改动。`);
    }
    git("apply", target.patch);
    if (target.kind !== "change") apps("add", id);
    writeFileSync(installedMark(target.dir), "");
    const items = target.includes ?? [];
    console.log([`已装上 ${label(target)}。`, ...items.map((item, i) => `  ${i + 1}. ${item}`), restart].join("\n"));
  }
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
