import { createDelivery } from "./delivery.ts";
import type { createNews } from "./engine.ts";
import type { Provider } from "./types.ts";
import { briefPanel } from "./brief-panel.ts";
import { startNews, type NewsRuntime } from "./database/start.ts";
import { agentStats, timerSummary, type NewsStore } from "./database/access.ts";
import { loadRetrieval } from "./retrieval.ts";
import { agentName, fillTemplate, readModel, readText } from "../../core/config.ts";
import type { AppRuntime, SubAgentSpec } from "../../runtime/app-api.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export const id = "news";
export const version = 2;
export const capabilities = ["jobs", "mail", "files", "tts", "model", "telegram", "web"];
export const channels = ["tui", "telegram", "web"];
export const jobKinds = ["news"];
export { briefPanel };

export const jobLabels = { news: "News · 调研" };

const toolRows: SubAgentSpec["toolsRows"] = [
  { label: "模型工具", text: "无 · 不向模型开放外部工具，只返回受限 JSON 对象。", tone: "muted" },
  { label: "检索边界", text: "联网检索由 News 引擎按白名单源和授权额度代为执行。" },
];

function agents(store: NewsStore, mainModel: string): SubAgentSpec[] {
  let model = mainModel;
  try {
    model = readModel();
  } catch {
    model = mainModel;
  }
  const paragraphs: string[] = [];
  for (const [stage, label] of [
    ["pick", "选题 (Researcher · pick)"],
    ["write", "撰写 (Writer · write)"],
  ] as const) {
    try {
      const path = `apps/news/prompts/${stage}.md`;
      const rendered = fillTemplate(
        readText(path).trim(),
        /\{(智能体名字)\}/gu,
        { 智能体名字: agentName },
        path,
      );
      paragraphs.push(`[${label}] ${rendered}`);
    } catch {
      // Optional in minimal fixture workspaces
    }
  }
  let sourceSummary = "本地检索配置";
  try {
    const cfg = loadRetrieval();
    sourceSummary = `${cfg.engine} · ${cfg.sources.join(", ")}${cfg.agentReach ? " + agent-reach" : ""}`;
  } catch {
    sourceSummary = "检索配置待核对";
  }
  const stats = agentStats(store);
  return [
    {
      id: "researcher",
      app: id,
      role: "Researcher / Writer",
      title: "调研与撰写助手",
      summary: "选题筛选（pick）与事实调研撰写（write）",
      model,
      modelHint: "core/models/main-agent.md",
      promptPath: "apps/news/prompts/pick.md · apps/news/prompts/write.md",
      promptParagraphs: paragraphs.length ? paragraphs : ["News 选题与撰写系统提示词"],
      contextSummary: `活跃兴趣 ${stats.interests} · 简报 ${stats.reports} · ${sourceSummary}`,
      contextRows: [
        {
          label: "调研状态",
          text: `${stats.interests} 个活跃兴趣 · ${stats.active} 项调研中 · ${stats.reports} 份历史简报`,
          tone: "accent",
        },
        { label: "检索来源", text: sourceSummary },
        { label: "选题阶段", text: "输入当前兴趣、授权范围、本轮线索标题摘要与既往问题（pick）。" },
        { label: "撰写阶段", text: "输入本轮核实材料 S1..Sn、去重标记与上一期简报变化（write）。" },
      ],
      contextHint: "联网检索由宿主代码执行；模型仅基于传入材料做受限 JSON 选题与撰写。",
      toolsSummary: "无（受限 JSON）",
      toolsRows: toolRows,
      toolsHint: "/aoa:goals 查看 News 授权额度    /aoa:news open 查看调研详情",
    },
  ];
}
/** 提供给宿主的只读信息。数据库在启动后才有，所以用时再取。 */
export function parts(store: () => NewsStore) {
  return {
    agents: (mainModel: string) => agents(store(), mainModel),
    timers: () => [{ label: "News · 调研", text: timerSummary(store()), page: "定时计划" }],
    permissions: () => [...toolRows],
  } satisfies AppRuntime;
}

export function mount() {
  let store: NewsRuntime;
  let runtime: ReturnType<typeof startNews>;
  let delivery: ReturnType<typeof createDelivery> | undefined;
  let news: ReturnType<typeof createNews> | undefined;
  function stats() {
    const { active, unread, reports, interests, timers } = runtime.panel();
    return [
      `News · ${active} 项调研中 · ${unread} 份未读 · ${reports} 份简报`,
      `${interests} 个活跃兴趣 · ${timers.active} 个时段运行中 · ${timers.paused} 个暂停`,
      news!.adapter.blocked,
    ]
      .filter(Boolean)
      .join("\n");
  }

  return {
    ...parts(() => store),
    stats,
    start(database: NewsRuntime, ctx: ExtensionContext, version: string, provider?: Provider) {
      store = database;
      runtime = startNews(database, version, provider, ctx.modelRegistry);
      news = runtime.news;
    },
    connect(ctx: ExtensionContext, offline: boolean, channelStatus?: () => string) {
      delivery = runtime.connect(offline, channelStatus, (message) => ctx.ui.notify(message, "warning"));
      if (delivery.error()) ctx.ui.notify(delivery.error(), "warning");
    },
    telegram: () => delivery!.telegram,
    startSite: (domain: string) => delivery!.startSite(domain),
    poll() {
      news?.poll();
      delivery?.poll();
    },
    resolve: (job: string) => news!.command("news", `resolve ${job} confirm`),
    interrupt: () => news?.interrupt(),
    close: () => Promise.all([news?.close(), delivery?.close()]),
    web: () => runtime.web(delivery!.archive, delivery!.status),
    summary() {
      const { active, unread, timers } = runtime.panel();
      const blocked = news!.adapter.blocked;
      return {
        text: `${active} 项调研中 · ${unread} 份未读${blocked ? " · 配置待核对" : ""}`,
        timers,
      };
    },
  };
}
