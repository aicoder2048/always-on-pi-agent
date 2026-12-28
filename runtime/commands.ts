import { readFileSync } from "node:fs";
import { VERSION } from "@earendil-works/pi-coding-agent";
import type { Row } from "../channels/tui/cards.ts";
import { agentName } from "../core/config.ts";
import type { Display } from "./bridge.ts";

/**
 * 宿主命令表。终端、Telegram 和 help 都从这里生成，见 docs/specs/commands.md。
 * 路径是 `一级` 或 `一级 二级`，终端加 `/aoa:`，Telegram 只加 `/`。
 */
export type HostCommand = {
  path: string;
  about: string;
  /** 后面能写的参数，用来说明用法。 */
  usage?: readonly string[];
  /** Telegram 上能用的参数。不带参数时都能看。 */
  remote?: RegExp;
  /** 只能在本机做的参数。 */
  local?: RegExp;
  /** 仅在 Telegram 上使用，不出现在终端补全中。 */
  telegramOnly?: true;
};

export const groups = [
  { name: "bot", about: `本体 · ${agentName}是谁` },
  { name: "alwayson", about: "常驻 · 心跳与五大机制" },
  { name: "agent", about: "智能体 · 四大基石" },
  { name: "image", about: "发送和查看图片" },
  { name: "help", about: "命令列表与版本" },
] as const;

export const hostCommands: readonly HostCommand[] = [
  { path: "bot identity", about: "身份、使命和原则" },
  {
    path: "bot goal",
    about: "长期目标和授权",
    usage: ["G1", "new 目标", "pause G1", "resume G1", "cancel G1", "grant G1 应用", "revoke G1 应用", "history"],
    remote: /^(?:G\d+|history(?:\s+[GE]\d+)?)$/i,
    local: /^(?!G\d+$|history\b)[a-z]+\s+\S/i,
  },
  {
    path: "bot thread",
    about: "聊天话题",
    usage: ["12", "new 标题", "stop", "resolve 事件号"],
    remote: /^#?[1-9]\d{0,14}$/,
    local: /^(?:new|stop|resolve)\b/i,
  },
  { path: "bot resend", about: "重发可能没送到的回复", telegramOnly: true },
  { path: "alwayson heartbeat", about: "是否在运行、运行多久" },
  { path: "alwayson wake", about: "最近醒睡记录" },
  { path: "alwayson timer", about: "定时计划，时段在应用网页里改" },
  {
    path: "alwayson check",
    about: "每日检查",
    usage: ["on", "off", "08:00", "now"],
    local: /^(?:on|off|now|\d{1,2}:\d{2})$/i,
  },
  {
    path: "alwayson inbox",
    about: "任务清单与审批",
    usage: ["335", "stop 335", "approve 335", "deny 335", "resolve 335 confirm"],
    remote: /^stop\s+#?\d+$/i,
    local: /^(?:approve|deny|resolve)\b/i,
  },
  { path: "alwayson outbox", about: "未读结果", usage: ["335"] },
  {
    path: "alwayson memory",
    about: "长期记忆",
    usage: ["set 名称 内容", "show 路径", "delete 路径 confirm"],
    remote: /^show\s+\S+$/i,
    local: /^(?:set|delete)\b/i,
  },
  { path: "alwayson permission", about: "工具权限规则" },
  {
    path: "agent",
    about: "四大基石与最近调用",
    usage: ["main", "main model|prompt|context|tools|last", "last", "log 335", "log main", "log classifier"],
    remote: /^\S+(?:\s+(?:model|prompt|context|tools))?$/i,
    // 最近调用含本机聊天原文。planner 和 classifier 只有这一种内容。
    local: /^(?:last|log|planner|classifier)(?:\s|$)|\slast$/i,
  },
  { path: "image", about: "发送和查看图片", usage: ["list", "show [编号或共享文件名]", 'add "路径" [问题]', "save [编号或共享文件名]", "hide"] },
  { path: "help", about: "命令列表与版本", usage: ["menu", "version"], remote: /^(?:menu|version)$/i },
];

export const children = (group: string) =>
  hostCommands.filter(({ path }) => path.startsWith(group + " ")).map((command) => ({ ...command, name: command.path.slice(group.length + 1) }));

/** 命令的用法说明。`prefix` 是 `/aoa:` 或 `/`。 */
export function usageOf(target: string, prefix: string) {
  const command = hostCommands.find((item) => item.path === target);
  const lines = command
    ? ["", ...(command.usage ?? [])].map((text) => `${prefix}${target} ${text}`.trim())
    : children(target).map((item) => prefix + item.path);
  return "用法 " + lines.join(" · ");
}

/** 只能在本机做的命令，返回它的路径。 */
export function localOnly(text: string) {
  return hostCommands.find(
    ({ path, local }) => local && text.startsWith(`/${path} `) && local.test(text.slice(path.length + 2).trim()),
  )?.path;
}

/** 一级命令和它的下一级，供 help 列出。 */
export const menu = () =>
  groups.map(({ name, about }) => ({
    name,
    about,
    next: name === "image" ? ["list", "show"] : name === "agent" ? ["main", "last", "log"] : name === "help" ? ["menu", "version"] : children(name).map((item) => item.name),
  }));

export function versionText() {
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  return `${agentName} · 版本 ${version}`;
}

/** 正在运行的 Pi 和 package.json 里测试过的版本不同时的提醒。只提醒，不挡启动。 */
export function piNotice(have = VERSION) {
  const { engines } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { engines: { pi: string } };
  if (have === engines.pi) return;
  return `当前 Pi 是 ${have}，${agentName}在 ${engines.pi} 上测试过。如有异常，请运行 just setup 和 just test。`;
}

/** 把卡片写成文字，给 Telegram 用。命令去掉 `aoa:`，提示行只适用于终端，不带上。 */
export function displayText(view: Display): string {
  if (typeof view === "string") return view.replaceAll("/aoa:", "/");
  if ("app" in view) return "请在本机终端查看。";
  const line = ({ divider, label, text, detail }: Row) =>
    [divider ? `\n${label}` : [label, text].filter(Boolean).join("："), detail].filter(Boolean).join("\n");
  const title = [view.title, view.badge].filter(Boolean).join(" · ");
  return [title, view.subtitle, ...view.rows.map(line)].filter(Boolean).join("\n").replaceAll("/aoa:", "/");
}
