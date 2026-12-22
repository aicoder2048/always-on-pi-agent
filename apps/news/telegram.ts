import { notices } from "./database/access.ts";
import type { NewsStore } from "./database/access.ts";
import type { Receiver, TelegramActionSpec } from "../../channels/telegram/index.ts";
import { accept, type Hooks } from "./telegram/commands.ts";
import { completion } from "./telegram/completion.ts";

const RESERVED_TOPIC_WORDS =
  /^(?:状态|心跳|进度|统计|审批|待审批|目标|应用|任务|未读|输出|兴趣|定时|定时器|定时计划|定时任务|简报|报告|单词|复习|出题|身份|帮助|status|inbox|outbox|approvals|goals|apps|words|quiz|reports|help)$/i;

const newsActions: readonly TelegramActionSpec[] = [
  {
    id: "news.research",
    app: "news",
    slash: "/news",
    menuCommand: { command: "news", description: "调研指定主题或按兴趣出简报" },
    scope: "whitelist",
    risk: "costly",
    description: "News 发起主题调研",
    examples: ["帮我调研人形机器人最新进展", "研究一下固态电池"],
    nlRules: [
      {
        match(text) {
          const explicit =
            /^(?:帮我|请|麻烦)?(?:调研|研究|追踪|检索|做(?:一次|个)?调研)(?:一下)?(?:关于)?\s*(.+?)(?:的最新进展|最新进展|最新动态|的近况|的新闻|吧|吗)?[。！!？?]*$/u.exec(
              text,
            );
          const newsQuery =
            /^(?:帮我|请|麻烦)?(?:查一下|搜一下|了解一下)(?:关于)?\s*(.+?)(?:的最新进展|最新进展|最新动态|的近况|的新闻|新闻)[。！!？?]*$/u.exec(
              text,
            );
          const en = /^(?:research|investigate|news about|search news for)\s+(.+?)[.!?]*$/i.exec(text);
          const raw = (explicit?.[1] ?? newsQuery?.[1] ?? en?.[1] ?? "").trim();
          if (!raw || raw.length > 256 || raw.startsWith("/") || RESERVED_TOPIC_WORDS.test(raw)) return;
          if (!/[\p{L}\p{N}]/u.test(raw)) return;
          return { args: raw, confidence: 0.93 };
        },
      },
    ],
  },
  {
    id: "news.brief",
    app: "news",
    slash: "/news",
    scope: "manager",
    risk: "costly",
    description: "News 按兴趣运行一次简报",
    examples: ["按兴趣 1 调研", "跑一次新闻简报"],
    nlRules: [
      {
        match(text) {
          const byId = /^(?:按|用)?兴趣\s*#?([1-9]\d*)(?:调研|出简报|跑一次)(?:一下)?[。！!]*$/.exec(text);
          if (byId) return { args: byId[1], confidence: 0.94 };
          if (/^(?:跑一次|来一份|生成一份|做一次)(?:每日|轮换兴趣)?(?:新闻)?简报[。！!]*$/.test(text))
            return { args: "", confidence: 0.93 };
        },
      },
    ],
    toSlash: (args) => (args ? `/news ${args}` : "/news"),
  },
  {
    id: "news.interests",
    app: "news",
    slash: "/news interests",
    aliases: ["/interest"],
    menuCommand: { command: "interest", description: "查看或管理新闻兴趣列表" },
    scope: "manager",
    risk: "write",
    description: "News 兴趣管理",
    examples: ["看看新闻兴趣", "添加兴趣 固态电池", "删除兴趣 2"],
    nlRules: [
      {
        match(text) {
          if (
            /^(?:(?:看看|查一下|查看|列出)?(?:我的?)?(?:新闻)?(?:兴趣|关注(?:话题|主题))(?:列表)?|我关注了什么)[?？!！。]*$/i.test(
              text,
            )
          )
            return { args: "list", confidence: 0.95 };
          const add = /^(?:帮我|请)?(?:添加|新增|加上|关注)(?:一个)?(?:新闻)?(?:兴趣|话题|主题)[：:\s]*(.+?)[。！!]*$/u.exec(
            text,
          );
          if (add?.[1]?.trim()) return { args: "add " + add[1].trim(), confidence: 0.93 };
          const pause = /^(?:帮我|请)?暂停(?:新闻)?兴趣\s*#?([1-9]\d*)[。！!]*$/.exec(text);
          if (pause) return { args: "pause " + pause[1], confidence: 0.93 };
          const resume = /^(?:帮我|请)?恢复(?:新闻)?兴趣\s*#?([1-9]\d*)[。！!]*$/.exec(text);
          if (resume) return { args: "resume " + resume[1], confidence: 0.93 };
          const remove = /^(?:帮我|请)?(?:删除|移除|去掉|取消关注)(?:新闻)?兴趣\s*#?([1-9]\d*)[。！!]*$/.exec(text);
          if (remove) return { args: "remove " + remove[1], confidence: 0.93, confirm: true };
        },
      },
    ],
    toSlash: (args) => (args ? `/interest ${args}` : "/interest list"),
  },
  {
    id: "news.timers",
    app: "news",
    slash: "/news timers",
    aliases: ["/timer"],
    menuCommand: { command: "timer", description: "查看或调整新闻定时调研" },
    scope: "manager",
    risk: "write",
    description: "News 调研时段管理",
    examples: ["查看新闻调研时段", "暂停新闻定时调研"],
    nlRules: [
      {
        match(text) {
          if (
            /^(?:(?:看看|查一下|查看|列出)?(?:新闻|调研)(?:定时(?:任务|计划|调研)?|时段))(?:列表)?[?？!！。]*$/i.test(
              text,
            )
          )
            return { args: "list", confidence: 0.95 };
          const pause = /^(?:帮我|请)?暂停(?:新闻)?(?:定时调研|调研定时|调研时段)(?:\s*#?([1-9]\d*))?[。！!]*$/.exec(
            text,
          );
          if (pause) return { args: pause[1] ? "pause " + pause[1] : "pause", confidence: 0.92 };
          const resume =
            /^(?:帮我|请)?恢复(?:新闻)?(?:定时调研|调研定时|调研时段)(?:\s*#?([1-9]\d*))?[。！!]*$/.exec(text);
          if (resume) return { args: resume[1] ? "resume " + resume[1] : "resume", confidence: 0.92 };
          const remove =
            /^(?:帮我|请)?(?:删除|移除|取消)(?:新闻)?(?:定时调研|调研时段|定时任务)(?:\s*#?([1-9]\d*))?[。！!]*$/.exec(
              text,
            );
          if (remove)
            return { args: remove[1] ? "remove " + remove[1] : "remove", confidence: 0.92, confirm: true };
          const every = /^(?:帮我|请)?每\s*([1-9]\d*)\s*小时(?:调研|出简报)(?:一次)?[。！!]*$/.exec(text);
          if (every) return { args: `every ${every[1]}h`, confidence: 0.91, confirm: true };
          const daily = /^(?:帮我|请)?每天\s*(\d{1,2})[:：](\d{2})\s*(?:调研|出简报)(?:一次)?[。！!]*$/.exec(
            text,
          );
          if (daily) {
            const hh = daily[1].padStart(2, "0");
            const mm = daily[2];
            return { args: `daily ${hh}:${mm}`, confidence: 0.91, confirm: true };
          }
        },
      },
    ],
    toSlash: (args) => (args ? `/timer ${args}` : "/timer list"),
  },
  {
    id: "news.latest",
    app: "news",
    slash: "/news latest",
    scope: "manager",
    risk: "read",
    description: "News 最新简报摘要与入口",
    examples: ["查看最新简报", "发一下新闻报告链接"],
    nlRules: [
      {
        match(text) {
          if (
            /^(?:(?:看看|查一下|查看|发一下|给我看)?(?:最新|最近|历史)?(?:新闻)?(?:简报|报告)(?:摘要|列表|链接|入口)?|latest\s+reports?)[?？!！。]*$/i.test(
              text,
            )
          )
            return { args: "", confidence: 0.94 };
        },
      },
    ],
  },
  {
    id: "news.reports",
    app: "news",
    slash: "/reports",
    aliases: ["/news reports"],
    menuCommand: { command: "reports", description: "查看历史新闻简报链接" },
    scope: "manager",
    risk: "read",
    description: "News 历史简报入口",
    examples: ["历史简报链接"],
  },
  {
    id: "news.status",
    progress: true,
    app: "news",
    slash: "/news status",
    scope: "manager",
    risk: "read",
    description: "News 调研状态与统计",
    examples: ["News 状态怎么样", "新闻调研状态"],
    nlRules: [
      {
        match(text) {
          if (/^(?:(?:看看|查一下|查看)?(?:news|新闻)(?:调研)?状态(?:怎么样)?)[?？!！。]*$/i.test(text))
            return { args: "", confidence: 0.95 };
        },
      },
    ],
  },
];

export function telegramReceiver(db: NewsStore, hooks: Hooks): Receiver {
  const store = notices(db);
  return {
    app: "news",
    help: "News · /news 主题 · /news interests (/interest) · /news timers (/timer) · /news latest · /reports",
    actions: newsActions,
    origin: hooks.origin,
    accept: (input) => accept(store, hooks, input),
    finished: store.finished,
    scheduled: store.scheduled,
    message({ kind, job, manager, site, body }) {
      if (job !== null && !hooks.canNotify(job)) return false;
      if (kind === "done" && job !== null) return completion(store, job, hooks, site, manager);
      if (kind === "index") {
        if (site) return { text: `📚 查看历史报告\n${site}/index.html` };
        const siteHint = hooks.siteError?.()
          ? "\n⚠️ 私有网页暂未连接（请检查本机 Tailscale 状态及 443 端口）。"
          : "";
        return { text: `私有网页暂不可用，请在 Pi 中用 /aoa:news open 查看简报。${siteHint}` };
      }
      if (kind === "latest") {
        const items = store.latestReports(3);
        if (!items.length) {
          return {
            text: site
              ? `📰 暂无已生成简报\n📚 查看历史报告：${site}/index.html`
              : "📰 暂无已生成简报。可用 /news <主题> 发起一次调研。",
          };
        }
        const lines = ["📰 最新简报"];
        for (const item of items) {
          const cleanTopic = String(item.topic)
            .replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu, " ")
            .trim();
          const at = new Date(Number(item.updated)).toLocaleString("zh-CN");
          lines.push(`• #${item.id} · ${cleanTopic}（${at}）`);
        }
        if (site) {
          lines.push(`📚 历史简报：${site}/index.html`);
          return {
            text: lines.join("\n"),
            reply_markup: {
              inline_keyboard: [
                ...items.map((item) => [{ text: `📖 阅读 #${item.id}`, url: `${site}/${item.id}.html` }]),
                [{ text: "📚 查看全部历史报告", url: `${site}/index.html` }],
              ],
            },
          };
        }
        lines.push("📁 请在 Pi 中用 /aoa:news open → 简报 查看全文。");
        if (hooks.siteError?.())
          lines.push("⚠️ 私有网页暂未连接（请检查本机 Tailscale 状态及 443 端口）。");
        return { text: lines.join("\n") };
      }
      if (kind === "reply") return { text: body };
      return false;
    },
  };
}
