import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { readModel, type AppHost, type AppRuntime } from "../../runtime/app-api.ts";
import { Type } from "typebox";
import { build, change, reports } from "./build.ts";
import { appName } from "./installed.ts";
import { Change, changeable, parseChange, parseRequest, Request } from "./request.ts";
import { due, review } from "./review.ts";
import * as suggestions from "./suggestions.ts";
import { modelPath } from "./worker.ts";

export const tools = {
  build_app: "把问清的需求交给后台，生成一个新应用。",
  change_app: "把用户同意的改动交给后台，修改一个已有的应用。",
  suggest_change: "记下一条应用改进建议，等用户决定。",
  drop_suggestion: "用户说不做时，划掉一条建议。",
};
export const tasks = {
  build: (text: string, signal: AbortSignal) => build(text, signal),
  async change(text: string, signal: AbortSignal) {
    try {
      return await change(text, signal);
    } catch (error) {
      // 没改成，建议退回待定，用户可以再同意一次。
      const { suggestion } = JSON.parse(text);
      if (suggestion) suggestions.settle(suggestion, "待定");
      throw error;
    }
  },
  suggest: (text: string) => text,
};
export const jobLabels = {
  build: "应用生成器 → 生成应用",
  change: "应用生成器 → 修改应用",
  suggest: "应用生成器 → 青鸟的建议",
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
对方想改已有的应用时，问清改完后的样子，用 change_app。

应用好不好用，你也要操心，不要只等吩咐。聊天中发现应用有不顺手、出错或缺了什么，就主动说出你的改进建议和理由。
对方当场同意，直接用 change_app。没有当场决定，用 suggest_change 记下。对方说不做，用 drop_suggestion 划掉，以后不再提。
之前做好、还没装的修改会自动带进下一份，对方不用一份份装。对方说不要之前那份时，把 fresh 填 true。
没得到对方同意，不能调用 build_app 或 change_app。

提交后告诉对方任务号，说明要几分钟到一小时，做好后结果会显示在终端，也能用 /aoa:app_builder 任务号 再看。工具报错时如实转述。
你不能安装应用。结果里有安装命令，由对方在本机终端运行。不要说已经做好或装好。`;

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

/** 隔一阵才看要不要自查，免得每秒读一遍应用代码。 */
const interval = 10 * 60_000;

export function start({ api, signal }: AppHost): AppRuntime {
  let next = Date.now() + interval;
  let asked: string | undefined;

  function submitChange(request: Change) {
    const { suggestion } = request;
    if (suggestion && suggestions.find(suggestion).app !== request.id) throw new Error(`建议 ${suggestion} 不是关于 ${request.id} 的。`);
    const text = JSON.stringify(request);
    parseChange(text);
    const job = api.submit("change", text);
    if (suggestion) suggestions.settle(suggestion, "已采纳");
    return "任务 #" + job;
  }

  return {
    prompt,
    async poll() {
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
            ...found.map((s) => `\n${suggestions.show(s)}\n  同意　/aoa:app_builder yes ${s.number}\n  不做　/aoa:app_builder no ${s.number}`),
            "\n也可以直接跟我聊。",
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
      const list = reports();
      const waiting = suggestions.pending().length;
      const made = list.length ? `做过 ${list.length} 次，成功 ${list.filter(({ ok }) => ok).length} 次` : "还没有生成过应用";
      return made + (waiting ? ` · ${waiting} 条建议等你决定` : "");
    },
    usage: ["list", "suggestions", "yes 建议编号", "no 建议编号", "review 应用标识", "review on|off"],
    command(args) {
      const [action, value, ...rest] = args.trim().split(/\s+/);
      if (rest.length) return;
      if (args === "suggestions") {
        const list = suggestions.pending();
        return list.length ? list.map(suggestions.show).join("\n") : "没有等你决定的建议。";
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
            return `好，${submitChange({ id: app, change, details: ["起因　" + why], constraints: [], suggestion: number })}。做好后会告诉你，装不装由你决定。`;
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
    },
    permissions: () => [
      { label: "生成", text: "在沙箱里运行 Pi，只写 ~/.cache/always-on-agent/app_builder/ 里的副本，另可更新 Pi 的登录文件" },
      { label: "安装", text: "不能安装，只交出结果和安装命令" },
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
          return { content: [{ type: "text", text: submitChange(request) }], details: {} };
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
