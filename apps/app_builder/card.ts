import type { AppTelegramReply } from "../../runtime/app-api.ts";
import { hasCode } from "./otp.ts";
import { explain } from "./scan.ts";
import { isInstalled, isNew, label, outdated, phoneRisks, redo, type Made } from "./install.ts";

const cut = (text: string, limit: number) => (text.length > limit ? text.slice(0, limit) + "…" : text);
const list = (items: readonly string[]) => items.map((item) => "· " + item);

/** 手机上决定装不装的卡片。权限和检查结果写在说明前面，太长时先截说明。 */
export function offerCard(target: Made): AppTelegramReply {
  const { name, id, allow, added = allow, risks = [], summary = "", unmet, includes = [], remoteTools = [] } = target;
  const fresh = isNew(target);
  const old = outdated(target);
  const dangers = old ? [] : phoneRisks(target);
  const text = [
    `${name}（${id}）${fresh ? "做好了" : "改好了"}，验证通过，还没有安装。`,
    "",
    fresh ? "要给它的权限" : "要多给它的权限",
    ...list(added.length ? added.map(explain) : ["没有"]),
    ...(remoteTools.length ? ["在手机聊天里也能用的工具　" + remoteTools.join("、")] : []),
    "",
    "代码检查（只看写法，不保证安全）",
    ...list(risks.map((risk) => cut(risk, 200))),
    ...(includes.length > 1 ? ["", "包含这几项修改", ...includes.map((item, i) => `${i + 1}. ${cut(item, 120)}`)] : []),
    ...(unmet ? ["", "没做到的需求", cut(unmet, 400)] : []),
    "",
    "制作者的说明",
    cut(summary, 900),
    "",
    ...(dangers.length ? ["🔐 有风险的写法", ...list(dangers.map((danger) => cut(danger, 200))), "点按钮后要发动态验证码。", ...(hasCode() ? [] : [setup]), ""] : []),
    old ? redo : "装上后马上能用。它会直接在青鸟里运行，没有沙箱。",
  ].join("\n");
  if (old) return { text };
  return {
    text,
    buttons: [
      { text: (dangers.length ? "🔐 " : "✅ ") + (fresh ? "安装" : "更新"), action: "install", args: "@" + target.code },
      { text: "先不装", action: "install", args: "later" },
    ],
  };
}

export const setup = "还没设置验证码。先在电脑的仓库目录里运行一次 just app-code，以后就能一直在手机上装。";
/** 等对方发验证码。`note` 说明上一次为什么不行。 */
export const codeCard = (target: Made, dangers: readonly string[], note = ""): AppTelegramReply => ({
  text: [
    ...(note ? [note, ""] : []),
    `要装 ${label(target)}，它有这些有风险的写法`,
    ...list(dangers.map((danger) => cut(danger, 200))),
    "",
    "同意就把验证器里的 6 位数字发给我，5 分钟内有效。不想装就不用理。",
  ].join("\n"),
  ask: { action: "install", args: "@" + target.code },
});

/** 退回之前再给看一眼。 */
export const undoCard = (target: Made): AppTelegramReply => ({
  text: isNew(target)
    ? `要卸载 ${label(target)}吗？数据会留着，以后还能再装。`
    : `要撤销 ${label(target)}吗？会退回改之前的版本，数据不动。`,
  buttons: [undoButton(target)],
});
export const undoButton = (target: Made) => ({ text: isNew(target) ? "↩️ 卸载" : "↩️ 退回上一版", action: "undo", args: "@" + target.code });

/** 装好后的消息带上退回按钮。已经退回的不带。 */
export const doneCard = (target: Made, text: string): AppTelegramReply => ({ text, buttons: isInstalled(target) ? [undoButton(target)] : [] });
