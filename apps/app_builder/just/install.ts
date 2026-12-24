import { installing, isInstalled, label, made, markInstalled, removing, settle, undoable } from "../install.ts";

// 用法 just install-app <标识> [--undo]。装上或撤销应用生成器交出的最近一份结果。青鸟没开时用，开着时在青鸟里装，不用重启。
// 改文件时按 Ctrl-C 或关掉终端窗口，等这一步做完或复原好再说，不留下半份。
for (const signal of ["SIGINT", "SIGHUP", "SIGTERM"]) process.on(signal, () => {});
try {
  const [id, flag, ...rest] = process.argv.slice(2);
  if (!id || rest.length || (flag && flag !== "--undo")) throw new Error("用法 just install-app <应用标识> [--undo]");
  // 只装最新的一份，不悄悄换成旧的。
  const [target] = made(id);
  if (!target) throw new Error(`没有做好的 ${id}。在青鸟里用 /aoa:app_builder list 查看。`);
  const restart = "在青鸟里输入 /quit，再运行 just aoa 生效。";
  if (flag) {
    const installed = undoable(id);
    if (!installed) throw new Error(`${id} 没有能撤销的。可能没装，或装好后代码又改过，那要用 git 退回。`);
    removing(installed).apply();
    settle(installed);
    console.log(`已撤销 ${label(installed)}。你的数据还在。${restart}`);
  } else {
    if (isInstalled(target)) throw new Error(`已经装过了：${label(target)}。${restart}`);
    installing(target).apply();
    markInstalled(target);
    const items = target.includes ?? [];
    console.log([`已装上 ${label(target)}。`, ...items.map((item, i) => `  ${i + 1}. ${item}`), restart].join("\n"));
  }
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
