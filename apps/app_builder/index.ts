import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { readModel, type AppHost, type AppRuntime } from "../../runtime/app-api.ts";
import { build, modelPath, reports } from "./build.ts";
import { parseRequest, Request } from "./request.ts";

export const tools = { build_app: "把问清的需求交给后台，生成一个新应用。" };
export const tasks = { build: (text: string, signal: AbortSignal) => build(text, signal) };
export const jobLabels = { build: "应用生成器 → 生成应用" };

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

const prompt = `对方想做一个新应用时，由你先问清需求，再调用一次 build_app。后台不能再提问，所以提醒时间、提醒内容、用哪个渠道这类关键信息，缺了就先问。
定时提醒还要问，到点时电脑睡着或青鸟没开，之后要不要补发。
标识和显示名称由你提议，对方同意后才能提交。标识用小写英文，如 meds。
提交后告诉对方任务号，说明生成要几分钟到一小时，结果进 Inbox。工具报错时如实转述。
你不能安装应用。结果里有安装命令，由对方在本机终端运行。不要说已经做好或装好。`;

export function start({ api }: AppHost): AppRuntime {
  return {
    prompt: () => prompt,
    summary() {
      const list = reports();
      return list.length ? `生成过 ${list.length} 次，成功 ${list.filter(({ ok }) => ok).length} 次` : "还没有生成过应用";
    },
    usage: ["list"],
    command(args) {
      if (args !== "list") return;
      const list = reports().slice(0, 10);
      if (!list.length) return "还没有生成过应用";
      return list
        .map(({ id, name, ok, reason, created, dir }) => {
          const result = ok ? "成功" : "失败，" + reason?.split("\n")[0];
          return `${new Date(created).toLocaleString("zh-CN")} · ${name}（${id}）· ${result}\n  ${dir}`;
        })
        .join("\n");
    },
    permissions: () => [
      { label: "生成", text: "在沙箱里运行 Pi，只写 ~/.cache/always-on-agent/app_builder/ 里的副本，另可更新 Pi 的登录文件" },
      { label: "安装", text: "不能安装，只交出 patch 和命令" },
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
    ],
  };
}
