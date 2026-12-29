import type { Provider } from "./types.ts";
import { outboxCard } from "./ui.ts";
import { startNews } from "./database/start.ts";
import { agentStats, notices, reportBody, timerSummary, type NewsStore } from "./database/access.ts";
import { overview, unreadPreview } from "./overview.ts";
import { parseRequest } from "./request.ts";
import { loadRetrieval } from "./retrieval.ts";
import {
  agentName,
  fillTemplate,
  readModel,
  readText,
  type AppHost,
  type AppRuntime,
  type SubAgentSpec,
} from "../../runtime/app-api.ts";

export const id = "news";

export const jobLabels = { news: "News · 调研" };

const toolRows: SubAgentSpec["toolsRows"] = [
  { label: "模型工具", text: "无 · 不向模型开放外部工具，只返回受限 JSON 对象。", tone: "muted" },
  { label: "检索边界", text: "联网检索由 News 引擎按白名单源和授权额度代为执行。" },
];

export function agents(store: NewsStore, mainModel: string): SubAgentSpec[] {
  let model = mainModel;
  try {
    model = readModel();
  } catch {
    model = mainModel;
  }
  const paragraphs: string[] = [];
  for (const [stage, label] of [
    ["translate", "译题 (Researcher · translate)"],
    ["expand", "拓展 (Researcher · expand)"],
    ["brief", "简报 (Writer · brief)"],
    ["write", "调研 (Writer · write)"],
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
      summary: "拓展搜索词（expand）、写简报（brief）与指定主题调研（write）",
      model,
      modelHint: "core/models/main-agent.md",
      promptPath: "apps/news/prompts/translate.md · apps/news/prompts/expand.md · apps/news/prompts/brief.md · apps/news/prompts/write.md",
      promptParagraphs: paragraphs.length ? paragraphs : ["News 拓展、简报与调研系统提示词"],
      contextSummary: `活跃兴趣 ${stats.interests} · 简报 ${stats.reports} · ${sourceSummary}`,
      contextRows: [
        {
          label: "调研状态",
          text: `${stats.interests} 个活跃兴趣 · ${stats.active} 项调研中 · ${stats.reports} 份历史简报`,
          tone: "accent",
        },
        { label: "检索来源", text: sourceSummary },
        { label: "拓展阶段", text: "输入当前兴趣、写过的主题和近期用过的搜索词（expand）。" },
        { label: "简报阶段", text: "输入最近 7 天的材料、相对热度与写过的主题（brief）。" },
        { label: "调研阶段", text: "指定主题时，输入本轮核实材料 S1..Sn、去重标记与上一期简报变化（write）。" },
      ],
      contextHint: "联网检索由宿主代码执行；模型仅基于传入材料做受限 JSON 拓展与撰写。",
      toolsSummary: "无（受限 JSON）",
      toolsRows: toolRows,
      toolsHint: "/aoa:bot goal 查看 News 授权额度    /aoa:news open 查看调研详情",
    },
  ];
}

export function start({
  db: store,
  signal,
  models,
  identityVersion,
  notify,
  report,
  channelStatus,
  hasWeb,
  double,
}: AppHost<"news">): AppRuntime {
  const runtime = startNews(store, identityVersion, double as Provider | undefined, models);
  const { news } = runtime;
  // 宿主一喊停就中止检索，不等轮到自己收尾。
  signal.addEventListener("abort", () => void news.close().catch(report), { once: true });
  const delivery = runtime.connect(channelStatus, (message) => notify(message, "warning"));
  if (delivery.error()) notify(delivery.error(), "warning");
  return {
    agents: (mainModel) => agents(store, mainModel),
    timers: () => [{ label: "News · 调研", text: timerSummary(store), page: "定时计划" }],
    permissions: () => [...toolRows],
    stats() {
      const { active, unread, reports, interests, timers } = runtime.panel();
      const reportsStore = notices(store);
      return [
          overview(reportsStore),
          `News · ${active} 项调研中 · ${unread} 份未读 · ${reports} 份简报`,
          unreadPreview(reportsStore, unread),
          `${interests} 个活跃兴趣 · ${timers.active} 个时段运行中 · ${timers.paused} 个暂停`,
          news.adapter.blocked,
        ]
          .filter(Boolean)
          .join("\n");
    },
    summary() {
      const { active, unread, timers } = runtime.panel();
      return {
        text: [
          `${active} 项调研中 · ${unread} 份未读${news.adapter.blocked ? " · 配置待核对" : ""}`,
          unreadPreview(notices(store), unread),
        ].filter(Boolean).join("\n"),
        timers,
      };
    },
    usage: ["机器人", "add 机器人", "remove 机器人"],
    command(args) {
      const request = parseRequest(args);
      if (request !== undefined) return news.command("news", request);
    },
    result: (job) => reportBody(store, job),
    stop: (job) => news.command("news", `stop ${job}`),
    web: runtime.web(delivery.archive, delivery.status),
    mail: {
      describe: ({ job_id }) => ({ text: `News · 简报通知 · 任务 #${job_id}`, tone: "accent" }),
      card: ({ job_id, body }) => outboxCard(`News · 简报 · 任务 #${job_id} · /aoa:news open`, body, hasWeb()),
    },
    telegram: delivery.telegram,
    channelReady({ tailscaleReports }) {
      if (tailscaleReports) delivery.startSite(tailscaleReports);
    },
    resolve: (job) => news.command("news", `resolve ${job} confirm`),
    goalsChanged: news.interrupt,
    poll() {
      try {
        news.poll();
      } finally {
        delivery.poll();
      }
    },
    close: () => Promise.all([news.close(), delivery.close()]),
  };
}
