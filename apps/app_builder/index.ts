import { accessSync, constants, existsSync } from "node:fs";
import { basename, delimiter, join } from "node:path";
import { defineTool } from "@earendil-works/pi-coding-agent";
import {
  readModel, type AppApi, type AppHost, type AppInstaller, type AppQueue, type AppRuntime, type AppTelegramAction, type AppTelegramReply,
} from "../../runtime/app-api.ts";
import { Type } from "typebox";
import { build, change, installedMark, reports } from "./build.ts";
import { doneCard, offerCard, undoCard } from "./card.ts";
import { installing, isInstalled, isNew, isUnfinished, label, made, markInstalled, newer, outdated, phoneRisks, redo, removing, settle, undoable, type Made } from "./install.ts";
import { appName } from "./installed.ts";
import { Change, changeable, parseChange, parseRequest, Request } from "./request.ts";
import { due, review } from "./review.ts";
import * as suggestions from "./suggestions.ts";
import { modelPath } from "./worker.ts";

type Submit = Pick<AppApi, "submit">;
/** 用户点名要看的应用，下次轮询时去看。 */
let asked: string | undefined;
/** 没做成的原因，下次轮询时告诉用户。任务失败不会自己产生消息。 */
let failures: string[] = [];
/** 宿主更换应用的接口，启动后才有。 */
let installer: AppInstaller | undefined;

async function track(signal: AbortSignal, run: () => Promise<string>) {
  try {
    return await run();
  } catch (error) {
    if (!signal.aborted) failures.push((error as Error).message);
    throw error;
  }
}

/** 做应用的任务，说清在做什么、谁在等。没有时返回 undefined。 */
function progress(api: Pick<AppApi, "queue">) {
  const jobs = api.queue().filter(({ kind }) => kind === "build" || kind === "change");
  if (!jobs.length) return;
  const title = (kind: string, text: string) => {
    try {
      const { id, name } = JSON.parse(text);
      return kind === "build" ? "新应用" + name : appName(id);
    } catch {
      return "读不出的任务";
    }
  };
  // 控制台一行放不下太多字，所以写短。
  const doing = jobs.filter(({ running }) => running)
    .map(({ kind, text, since }) => `${title(kind, text)} ${Math.floor((Date.now() - since) / 60_000)} 分钟`);
  const waiting = jobs.filter(({ running }) => !running).map(({ kind, text }) => title(kind, text));
  return [doing.length && "在做 " + doing.join("、"), waiting.length && "等待 " + waiting.join("、")].filter(Boolean).join("；");
}

/** 一条建议和答复办法。`entries` 是各渠道的命令入口。 */
const offer = (s: suggestions.Suggestion, entries: string[]) =>
  [
    suggestions.show(s),
    `  同意　${entries.map((entry) => `${entry} yes ${s.number}`).join("　或　")}`,
    `  不做　${entries.map((entry) => `${entry} no ${s.number}`).join("　或　")}`,
  ].join("\n");

export const tools = {
  build_app: "把问清的需求交给后台，生成一个新应用。",
  change_app: "把用户同意的改动交给后台，修改一个已有的应用。",
  suggest_change: "记下一条应用改进建议，等用户决定。",
  drop_suggestion: "用户说不做时，划掉一条建议。",
};

/** 装上或撤销哪一份。`approved` 表示在手机上点的，列出用户用验证码授权过的风险，没有风险就是空的。 */
type Swap = { undo: boolean; code: string; digest?: string; approved?: string[] };
const numbered = (text: string, target: Made) => `${text}\n\n编号　${basename(target.dir)}`;
/** 正文里写的是哪一份结果。制作者的说明里也可能有这几个字，所以取最后一处。 */
function madeIn(body: string) {
  const name = [...body.matchAll(/^编号　(\S+)$/gm)].at(-1)?.[1];
  return name ? made().find(({ dir }) => basename(dir) === name) : undefined;
}

async function swap(text: string): Promise<string> {
  const { undo, code, digest, approved }: Swap = JSON.parse(text);
  const target = made().find((item) => item.code === code);
  if (approved?.length && (!digest || target?.digest !== digest)) throw new Error("安装授权已失效，请重新查看卡片。");
  if (!target) throw new Error("没有找到要装的那一份，可能已经删掉了。什么都没有改动。");
  const { id, name, channels = [] } = target;
  // 撤销做完时正好被重启打断，会再来一次。
  if (undo && !isInstalled(target) && !isUnfinished(target)) return `${label(target)}已经不在了，不用再退。`;
  const change = undo ? removing(target) : installing(target, approved);
  let on: boolean;
  try {
    on = await installer!.replace(id, change);
  } catch (error) {
    // 宿主没来得及动手就放弃时，上次换到一半的也要复原。
    change.undo();
    throw new Error(`没有${undo ? "退回" : "装上"} ${name}（${id}）。${(error as Error).message}`, { cause: error });
  }
  if (undo) settle(target);
  if (undo) return isNew(target) ? `已卸载 ${name}（${id}），数据还在。` : `${name}（${id}）已退回改之前的版本，现在就能用，数据没动。`;
  markInstalled(target);
  const entries = [channels.includes("telegram") && `Telegram 里 /${id}`, channels.includes("tui") && `终端里 /aoa:${id}`].filter(Boolean);
  return numbered(
    on
      ? `${name}（${id}）${isNew(target) ? "装好了" : "更新好了"}，现在就能用。${entries.length ? "试试" + entries.join("，或") + "。" : ""}`
      : `${name}（${id}）更新好了，但它现在停用着。在终端运行 just apps add ${id}，再重启青鸟就能用。`,
    target,
  );
}

export const tasks = {
  build: (text: string, signal: AbortSignal) => track(signal, () => build(text, signal)),
  async change(text: string, signal: AbortSignal) {
    try {
      return await track(signal, () => change(text, signal));
    } catch (error) {
      // 退出时被打断的，重启后会接着做。
      if (signal.aborted) throw error;
      // 没改成，建议退回待定，用户可以再同意一次。
      const { suggestion } = JSON.parse(text);
      if (suggestion) suggestions.settle(suggestion, "待定");
      throw error;
    }
  },
  install: (text: string, signal: AbortSignal) => track(signal, () => swap(text)),
  suggest: (text: string) => text,
  failure: (text: string) => text,
};
/** 同一个应用的修改要接着上一份往下改，所以排一队。不同应用互不相干，可以同时做。通知和安装不用等，安装由宿主逐个做。 */
export const queue: AppQueue = {
  resume: ["build", "change", "install"],
  limit: 2,
  lane: (kind, text) => (kind === "build" || kind === "change" ? JSON.parse(text).id : undefined),
};
export const jobLabels = {
  build: "应用生成器 → 生成应用",
  change: "应用生成器 → 修改应用",
  install: "应用生成器 → 安装或退回",
  suggest: "应用生成器 → 青鸟的建议",
  failure: "应用生成器 → 没做成的通知",
};

function executable(path: string) {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function preflight() {
  if (process.platform !== "darwin") throw new Error("应用生成器依赖 macOS 的 sandbox-exec，其他系统不能用。");
  const dirs = (process.env.PATH ?? "").split(delimiter);
  const missing = ["git", "just", "node", "pi"].filter((name) => !dirs.some((dir) => executable(join(dir, name))));
  if (!executable("/usr/bin/sandbox-exec")) missing.push("sandbox-exec");
  if (missing.length) throw new Error("缺少命令 " + missing.join("、"));
  readModel(modelPath);
}

const guide = `对方想做一个新应用时，由你先问清需求，再调用一次 build_app。后台不能再提问，所以提醒时间、提醒内容、用哪个渠道这类关键信息，缺了就先问。
定时提醒还要问，到点时电脑睡着或青鸟没开，之后要不要补发。
标识和显示名称由你提议，对方同意后才能提交。标识用小写英文，如 meds。
应用用到 Telegram 时问清：只收提醒，还是也要能在 Telegram 里用命令查看或操作。要命令就写明是哪几个功能。
每个应用在 Telegram 命令菜单里只有一个入口，就是 /标识，如 /meds。其他功能写成它后面的参数，如 /meds summary，常用的做成回复里的按钮。不要提出 /meds_summary 这样的命令，也不要要求把它们加进菜单。
对方想改已有的应用时，问清改完后的样子，用 change_app。

应用好不好用，你也要操心，不要只等吩咐。聊天中发现应用有不顺手、出错或缺了什么，就主动说出你的改进建议和理由。
对方当场同意，直接用 change_app。没有当场决定，用 suggest_change 记下。对方说不做，用 drop_suggestion 划掉，以后不再提。
之前做好、还没装的修改会自动带进下一份，对方不用一份份装。对方说不要之前那份时，把 fresh 填 true。
没得到对方同意，不能调用 build_app 或 change_app。

提交后告诉对方任务号，说明要几分钟到一小时，做好或没做成都会显示在终端，也会推送到 Telegram（已开通知时），也能用 /aoa:app_builder 任务号 再看。工具报错时如实转述。
你不能安装、更新或退回应用，每次都由对方自己来。做好后 Telegram 会收到带「安装」或「更新」按钮的卡片，点了马上能用，不用重启。
找不到卡片时，在 Telegram 发 /app_builder install 应用标识，在终端输入 /aoa:app_builder install 应用标识。想退回就把 install 换成 undo。
代码里有风险写法的，对方在手机上点按钮后还要发验证器里的动态验证码。这个码只发给卡片，你不要问，也不要代收。不要说已经做好或装好。`;

function prompt() {
  const list = suggestions.pending();
  return [
    guide,
    `能改的应用：${changeable().map((id) => `${appName(id)}（${id}）`).join("、") || "无"}`,
    list.length
      ? `你提过、对方还没决定的建议如下。话题合适时提一次，问要不要做，不要反复催。同意后在 change_app 里填建议编号。\n${list
          .map((s) => `${suggestions.show(s)}\n  改法　${s.change}`)
          .join("\n")}`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

const Idea = Type.Object(
  {
    app: Type.String({ description: "应用标识" }),
    title: Type.String({ pattern: "\\S", maxLength: 80, description: "一句大白话说清改什么" }),
    change: Type.String({ pattern: "\\S", description: "改完后的行为" }),
    why: Type.String({ pattern: "\\S", description: "现在有什么不好" }),
  },
  { additionalProperties: false },
);

function submitChange(api: Submit, request: Change) {
  const { suggestion } = request;
  if (suggestion && suggestions.find(suggestion).app !== request.id) throw new Error(`建议 ${suggestion} 不是关于 ${request.id} 的。`);
  const text = JSON.stringify(request);
  parseChange(text);
  const job = api.submit("change", text);
  if (suggestion) suggestions.settle(suggestion, "已采纳");
  return "任务 #" + job;
}

/** 写显示名称也认得，如「随手提醒」。认不出或有重名时原样返回。 */
function idOf(name: string) {
  const same = changeable().filter((id) => appName(id) === name);
  return same.length === 1 ? same[0] : name;
}

/** 终端和 Telegram 共用。不认识时返回 undefined。 */
function command(args: string, api: Submit, entry: string): string | undefined {
  const wish = /^change\s+(\S+)\s+(\S[^]*)$/.exec(args.trim());
  if (wish) {
    const [, app, change] = wish;
    const id = idOf(app);
    if (!/^[a-z][a-z0-9_]*$/.test(id))
      return `没认出要改哪个应用。写成 ${entry} change ${changeable()[0] ?? "应用标识"} 要改什么，能改的有 ${changeable().join("、") || "无"}。也可以直接跟我说要改什么。`;
    try {
      return `好，${submitChange(api, { id, change, details: [], constraints: [] })}，照你的原话修改${appName(id)}。做好后会告诉你，装不装由你决定。`;
    } catch (error) {
      return (error as Error).message;
    }
  }
  const [action, word, ...rest] = args.trim().split(/\s+/);
  const value = action === "review" && word ? idOf(word) : word;
  if (rest.length) return;
  if (args === "suggestions") {
    const list = suggestions.pending();
    return list.length ? list.map((s) => offer(s, [entry])).join("\n\n") : "没有等你决定的建议。";
  }
  if (action === "review" && value) {
    if (value === "on" || value === "off") {
      suggestions.update((state) => void (state.auto = value === "on"));
      return value === "on" ? "已开启自查。" : "已关闭自查。仍可用 review 应用标识 让我看一次。";
    }
    if (!changeable().includes(value)) return `没有应用 ${value}，能查的有 ${changeable().join("、") || "无"}。`;
    asked = value;
    return `我去看看${appName(value)}，几分钟后告诉你。`;
  }
  if ((action === "yes" || action === "no") && /^[1-9]\d*$/.test(value ?? "")) {
    try {
      const { number, app, change, why } = suggestions.find(Number(value));
      if (action === "yes")
        return `好，${submitChange(api, { id: app, change, details: ["起因　" + why], constraints: [], suggestion: number })}。做好后会告诉你，装不装由你决定。`;
      suggestions.settle(number, "不做");
      return `好，建议 ${number} 不做，以后不再提。`;
    } catch (error) {
      return (error as Error).message;
    }
  }
  if (args !== "list") return;
  const list = reports().slice(0, 10);
  if (!list.length) return "还没有生成过应用";
  return list
    .map(({ id, name, kind, request, ok, reason, created, dir }) => {
      const result = ok ? "成功" : "失败，" + reason?.split("\n")[0];
      return `${new Date(created).toLocaleString("zh-CN")} · ${kind === "change" ? "修改 " : ""}${name}（${id}）· ${result}${
        request && "suggestion" in request ? ` · 来自建议 ${request.suggestion}` : ""
      }\n  ${dir}`;
    })
    .join("\n");
}

/** 每个应用最近做好、还没装过的那一份。 */
function uninstalled() {
  const seen = new Set<string>();
  return made().filter((item) => !seen.has(item.id) && seen.add(item.id) && !existsSync(installedMark(item.dir)) && !isInstalled(item));
}

/** Telegram 里不带参数时看到的概况。手机上看不了目录。 */
function overview(api: AppApi) {
  const waiting = suggestions.pending().length;
  const ready = uninstalled();
  const list = reports().slice(0, 5).map(({ id, name, kind, ok, reason, created }) =>
    `${ok ? "✅" : reason === "已中止" ? "⏸ 被重启打断" : "❌"} ${new Date(created).toLocaleString("zh-CN")} ${kind === "change" ? "修改" : "新建"} ${name}（${id}）`);
  return [
    progress(api) ?? "现在没有在做的应用",
    `等你决定的建议　${waiting} 条${waiting ? "，用 /app_builder suggestions 查看" : ""}`,
    ...ready.map(({ id, name }) => `做好了还没装　${name}，用 /app_builder install ${id} 查看`),
    ...(list.length ? ["", "最近的结果", ...list] : []),
    "",
    "想改应用，发 /app_builder change 应用标识 要改什么。",
    `能改的　${changeable().join("、") || "无"}`,
    "也可以直接跟我聊，做新应用、改应用都行。做好后点卡片上的按钮就能装。",
  ].join("\n");
}

const remote = (action: string) => (args: string, api: AppApi) =>
  command(`${action} ${args}`.trim(), api, "/app_builder") ?? "用法　/app_builder、change 应用标识 要改什么、suggestions、yes 编号、no 编号、review 应用标识、install 应用标识、undo 应用标识";
const remoteSwap = (action: "install" | "undo") => (args: string, api: AppApi) =>
  /^\S+$/.test(args) ? swapCommand(action, args, api, true) : remote("")("?", api);
/** 第一项是命令菜单里的入口。 */
export const telegramActions: AppTelegramAction[] = [
  {
    id: "overview", description: "做应用的进度和结果，suggestions 看建议", risk: "read",
    keywords: ["应用进度", "看看应用进度"], examples: ["应用进度"],
    run: (args, api) => (args ? remote("")(args, api) : overview(api)),
  },
  {
    id: "suggestions", subcommand: "suggestions", description: "等你决定的改进建议", risk: "read",
    keywords: ["应用建议", "看看应用建议"], examples: ["应用建议"], run: remote("suggestions"),
  },
  { id: "change", subcommand: "change", description: "照你的原话修改一个应用", risk: "costly", typed: true, run: remote("change") },
  { id: "yes", subcommand: "yes", description: "同意一条建议，开始修改", risk: "costly", confirm: true, run: remote("yes") },
  { id: "no", subcommand: "no", description: "不做这条建议", risk: "write", confirm: true, run: remote("no") },
  { id: "install", subcommand: "install", description: "看做好的应用，决定装不装", risk: "write", confirm: true, run: remoteSwap("install") },
  { id: "undo", subcommand: "undo", description: "把一个应用退回上一版", risk: "write", confirm: true, run: remoteSwap("undo") },
  { id: "review", subcommand: "review", description: "检查一个应用，看有没有要改进的", risk: "costly", confirm: true, run: remote("review") },
];

type Host = Pick<AppApi, "submit" | "queue" | "authorization">;
function submitSwap(api: Host, target: Made, undo: boolean, approved?: string[]) {
  const text = JSON.stringify({ undo, code: target.code, ...(approved && { approved }) } satisfies Swap);
  if (api.queue().some((job) => job.kind === "install" && job.text === text)) return "已经在办了，好了告诉你。";
  const job = api.submit("install", text);
  return `好，任务 #${job}，${undo ? "正在退回" : "正在装"} ${target.name}。它手上有事的话，会等做完再换。好了告诉你。`;
}
/** 装上或撤销。终端里直接办，手机上先给看卡片，点了按钮才办。按钮带着 `@编号`，认准卡片上那一份。 */
function swapCommand(action: "install" | "undo", value: string, api: Host, phone: false): string;
function swapCommand(action: "install" | "undo", value: string, api: Host, phone: boolean): string | AppTelegramReply;
function swapCommand(action: "install" | "undo", value: string, api: Host, phone: boolean): string | AppTelegramReply {
  const undo = action === "undo";
  if (value === "later") {
    const text = `好，先放着。想装时${phone ? "发 /app_builder" : "输入 /aoa:app_builder"} install 应用标识。`;
    return phone ? { text, ask: null } : text;
  }
  if (value.startsWith("@")) {
    const which = value;
    const target = made().find(({ code }) => "@" + code === which);
    if (!target) return "找不到这一份了，可能已经删掉。";
    if (undo !== isInstalled(target)) return undo ? "这一份没装着，不用退。" : "这一份已经装着了。";
    const last = undo && undoable(target.id);
    if (last && last.code !== target.code) return newer(last);
    if (undo || !phone) return submitSwap(api, target, undo);
    if (outdated(target)) return redo;
    const dangers = phoneRisks(target);
    if (!dangers.length) return submitSwap(api, target, undo, []);
    if (!api.authorization || !target.digest) return "平台授权服务不可用，未安装。";
    return {
      text: "请使用安装卡片上的按钮申请授权。",
      authorization: api.authorization.request({
        action: "apps.install", code: target.code, digest: target.digest, name: label(target), risks: dangers,
      }),
    };
  }
  const id = idOf(value);
  const target = undo ? undoable(id) : made(id)[0];
  if (!target) return undo ? `${value} 没有能退回的。可能没装，或装好后代码又改过，那要用 git 退回。` : `没有做好的 ${value}。`;
  if (!undo && isInstalled(target)) return `已经装着最新的一份：${label(target)}。`;
  if (phone) return undo ? undoCard(target) : offerCard(target);
  return submitSwap(api, target, undo);
}

/** 隔一阵才看要不要自查，免得每秒读一遍应用代码。 */
const interval = 10 * 60_000;

export function start({ api, signal, apps }: AppHost): AppRuntime {
  let next = Date.now() + interval;
  asked = undefined;
  failures = [];
  installer = apps;

  return {
    prompt,
    mail: {
      push({ kind, body }) {
        const target = kind === "failure" ? undefined : madeIn(body);
        if (!target) return;
        if (kind === "install") return doneCard(target, body.replace(/\n\n编号　\S+$/, ""));
        if (kind === "build" || kind === "change") return offerCard(target);
      },
    },
    async poll() {
      for (const text of failures.splice(0)) api.submit("failure", text);
      const manual = asked;
      asked = undefined;
      if (!manual && Date.now() < next) return;
      if (!manual) next = Date.now() + interval;
      const id = manual ?? due();
      if (!id) return;
      let found: suggestions.Suggestion[];
      try {
        found = await review(id, signal);
      } catch (error) {
        if (signal.aborted) return;
        throw error;
      }
      if (found.length)
        api.submit(
          "suggest",
          [
            `我看了看${appName(id)}，有 ${found.length} 条改进建议。你同意我才会做。`,
            ...found.map((s) => "\n" + offer(s, ["/aoa:app_builder", "Telegram 里 /app_builder"])),
            "\n在电脑上也可以直接跟我聊。",
          ].join("\n"),
        );
      else if (manual) api.submit("suggest", `我看了看${appName(id)}，没有值得改的。`);
    },
    timers: () => [
      {
        label: "应用生成器 · 自查",
        text: suggestions.load().auto ? "做过的应用每个版本查一次，每天最多一次" : "已关闭",
      },
    ],
    summary() {
      const doing = progress(api);
      if (doing) return doing;
      const list = reports();
      const waiting = suggestions.pending().length;
      const made = list.length ? `做过 ${list.length} 次，成功 ${list.filter(({ ok }) => ok).length} 次` : "还没有生成过应用";
      return made + (waiting ? ` · ${waiting} 条建议等你决定` : "");
    },
    usage: ["list", "change 应用标识 要改什么", "suggestions", "yes 建议编号", "no 建议编号", "review 应用标识", "review on|off", "install 应用标识", "undo 应用标识"],
    command(args) {
      const [action, value, ...rest] = args.trim().split(/\s+/);
      if ((action === "install" || action === "undo") && value && !rest.length) return swapCommand(action, value, api, false);
      return command(args, api, "/aoa:app_builder");
    },
    permissions: () => [
      { label: "生成", text: "在沙箱里运行 Pi，只写 ~/.cache/always-on-agent/app_builder/ 里的副本，另可更新 Pi 的登录文件" },
      { label: "安装", text: "你点了按钮或输入命令才安装、更新和退回。青鸟没有安装工具" },
      { label: "自查", text: "只读应用代码的副本，只能提建议，你同意后才修改" },
    ],
    tools: () => [
      defineTool({
        name: "build_app",
        label: "生成应用",
        description: "提交一份已和用户确认的应用需求，返回任务号。生成在后台进行，不会安装。",
        parameters: Request,
        async execute(_, request, signal) {
          signal?.throwIfAborted();
          const text = JSON.stringify(request);
          parseRequest(text);
          return { content: [{ type: "text", text: "任务 #" + api.submit("build", text) }], details: {} };
        },
      }),
      defineTool({
        name: "change_app",
        label: "修改应用",
        description: "提交一项用户已同意的应用改动，返回任务号。修改在后台进行，不会安装。",
        parameters: Change,
        async execute(_, request, signal) {
          signal?.throwIfAborted();
          return { content: [{ type: "text", text: submitChange(api, request) }], details: {} };
        },
      }),
      defineTool({
        name: "suggest_change",
        label: "记下建议",
        description: "记下一条应用改进建议，返回编号。只记录，不修改应用。",
        parameters: Idea,
        async execute(_, idea, signal) {
          signal?.throwIfAborted();
          if (!changeable().includes(idea.app)) throw new Error(`没有应用 ${idea.app}，能改的有 ${changeable().join("、") || "无"}。`);
          return { content: [{ type: "text", text: "已记为建议 " + suggestions.add(idea).number }], details: {} };
        },
      }),
      defineTool({
        name: "drop_suggestion",
        label: "划掉建议",
        description: "用户说不做时，划掉这条建议。",
        parameters: Type.Object({ number: Type.Integer({ minimum: 1, description: "建议编号" }) }, { additionalProperties: false }),
        async execute(_, { number }, signal) {
          signal?.throwIfAborted();
          suggestions.settle(number, "不做");
          return { content: [{ type: "text", text: `建议 ${number} 不做` }], details: {} };
        },
      }),
    ],
  };
}
