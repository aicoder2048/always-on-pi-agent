import { existsSync } from "node:fs";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { AppApi, AppHost, AppRuntime, SessionMail } from "../../../runtime/app-api.ts";

// 用到契约每个成员的示例应用。plugins.test.ts 把它装进副本，并检查没有漏掉的成员。
const id = "atlas";

export const commands = {
  pin: (args: string, api: AppApi) => "任务 #" + api.submit("draw", args),
  route: { description: "规划路线" },
};
export const tasks = {
  async draw(text: string, signal: AbortSignal) {
    if (text === "迷路") await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    return "画好了 " + text;
  },
};
export const queue = { limit: 1, lane: () => "画室" };
export const jobLabels = { draw: "地图册 → 绘图" };
export const followUp = ["draw"];
export const tools = { draw_map: "画一张地图" };
export const render = (view: { maps: number }, _theme: unknown, width: number) => [`${view.maps} 张地图 · 宽 ${width}`];

export function preflight() {
  if (existsSync("context/no-paper")) throw new Error("没有纸了");
}

export function start(host: AppHost): AppRuntime {
  const { api, db, signal, models, sessions, apps, identityVersion, unit, tui, show, report, notify, channelStatus, hasWeb, double } = host;
  const count = (key: string) => api.put(key, String(Number(api.get(key) ?? 0) + 1));
  signal.addEventListener("abort", () => show("地图册收到退出信号"), { once: true });
  api.put("environment", [db.app, identityVersion.length > 0, unit, tui, double ?? "正式"].join(" "));
  const redraw = () => apps.replace("legend", { active: false, apply: () => count("applied"), undo: () => count("undone") });
  let polls = 0;

  const card = ({ body }: SessionMail) => ({ title: "新地图", rows: [{ text: body }] });
  return {
    poll() {
      if (++polls === 1) report(new Error("比例尺不准"));
    },
    async close() {
      show("地图册已收好");
    },
    summary: () => ({ text: "地图 " + (api.get("maps") ?? 0), shortcuts: ["/aoa:atlas pin"], timers: { active: 1, paused: 0 } }),
    stats: () => ({ app: id, view: { maps: Number(api.get("maps") ?? 0) } }),
    run: (command, args) => `${command} ${args} · 模型 ${models.getAvailable().length} · ${channelStatus()} · 网页 ${hasWeb()}`,
    prompt: () => "你会画地图。",
    agents: (mainModel) => [
      {
        id: "cartographer", app: id, role: "Cartographer", title: "制图师", summary: "画地图",
        model: mainModel, modelHint: "", promptPath: "", promptParagraphs: ["按比例"],
        contextSummary: "地形", contextRows: [], contextHint: "",
        toolsSummary: "无", toolsRows: [], toolsHint: "",
      },
    ],
    timers: () => [{ label: "地图册 · 校准", text: "每天 08:00", page: "校准" }],
    checkBrief: () => ["1 条待查看摘要"],
    permissions: () => [{ label: "画笔", text: "只画地图" }],
    tools: (attempt) => [
      defineTool({
        name: "draw_map", label: "画地图", description: "画一张地图",
        parameters: Type.Object({ place: Type.String() }),
        async execute(_, { place }) {
          const job = api.submit("draw", place);
          sessions.sm.bind("map:" + job, attempt.sessionId);
          api.put("event:" + attempt.eventId, String(job));
          count("maps");
          return { content: [{ type: "text", text: "任务 #" + job }], details: {} };
        },
      }),
    ],
    created: (event) => [api.get("event:" + event)].flatMap((job) => (job ? [Number(job)] : [])),
    status: () => (api.get("drawing") ? { text: "正在制图", session: sessions.selected(), detail: "第 1 笔" } : undefined),
    decided: (job, approve) => `地图 #${job} ${approve ? "准画" : "不画"}`,
    notes: { list: () => ({ scale: api.get("scale") ?? "未定" }), set: (key, value) => api.put(key, value) },
    web: { page: "<h1>地图册</h1>", snapshot: () => ({ maps: Number(api.get("maps") ?? 0) }), act: ({ action }) => "已" + action },
    mail: {
      describe: ({ body }) => ({ text: "新地图", detail: body }),
      card,
      push: ({ body }) => ({ text: "📍 " + body }),
      session: ({ job_id }) => sessions.sm.lookup("map:" + job_id),
      open(mail) {
        show(card(mail));
        sessions.consume(mail.id);
      },
      deliver() {
        for (const mail of sessions.unread()) if (mail.body.includes("加急") && !sessions.activity().busy) this.open!(mail);
      },
    },
    usage: ["湖边"],
    command: (args) => args === "重画图例" ? (void redraw(), "在换了") : (args.startsWith("!") ? undefined : `打算画 ${args}`),
    result: (job) => `地图 #${job} 全图`,
    stop: (job) => `地图 #${job} 停笔`,
    resolve(job) {
      count("resolved");
      return `地图 #${job} 按没画成处理。`;
    },
    goals: {
      change: () => count("goal-changes"),
      details: () => "可以为这个目标画图",
      grant: { usage: "次数", run: (goal, args) => `G${goal} 准画 ${args[0]} 张` },
    },
    goalsChanged: () => notify("地图册重新核对目标"),
    telegram: {
      app: id,
      actions: [{ id: "atlas.map", app: id, slash: "/map", scope: "manager", risk: "read", description: "看地图" }],
      accept: ({ text }) => (text === "/map" ? { managed: true, kind: "reply", job: null, body: "地图在这里" } : undefined),
      finished: () => false,
      scheduled: () => [],
      message: ({ body }) => ({ text: body }),
    },
    channelReady: ({ tailscaleReports }) => notify("站点 " + tailscaleReports),
  };
}
