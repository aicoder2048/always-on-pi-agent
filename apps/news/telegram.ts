import { notices } from "./database/access.ts";
import type { NewsStore } from "./database/access.ts";
import type { Receiver, TelegramActionSpec } from "../../runtime/app-api.ts";
import { accept, type Hooks } from "./telegram/commands.ts";
import { overview } from "./overview.ts";
import { completion } from "./telegram/completion.ts";

const RESERVED_TOPIC_WORDS =
  /^(?:状态|心跳|进度|统计|审批|待审批|目标|应用|任务|未读|输出|兴趣|定时|定时器|定时计划|定时任务|简报|报告|单词|复习|出题|身份|帮助|status|inbox|outbox|approvals|goals|apps|words|quiz|reports|help)$/i;

const newsActions: readonly TelegramActionSpec[] = [
  {
    id: "news.research",
    app: "news",
    slash: "/news",
    menuCommand: { command: "news", description: "最近简报和兴趣，后面写主题就出简报或调研" },
    tasks: true,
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
          // 明说调研就是要深度，即使它是已关注的兴趣。
          return { args: "调研 " + raw, confidence: 0.93 };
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
    toSlash: (args) => (args ? `/news 兴趣 ${args}` : "/news 简报"),
  },
  {
    id: "news.interests",
    app: "news",
    slash: "/news interests",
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
    toSlash: (args) => (args ? `/news interests ${args}` : "/news interests list"),
  },
  {
    id: "news.timers",
    app: "news",
    slash: "/news timers",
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
    toSlash: (args) => (args ? `/news timers ${args}` : "/news timers list"),
  },
  {
    id: "news.latest",
    app: "news",
    slash: "/news latest",
    aliases: ["/news reports"],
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

function shortTopic(text: unknown, max = 14) {
  const clean = String(text)
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu, " ")
    .trim();
  const chars = Array.from(clean);
  return chars.length > max ? chars.slice(0, max - 1).join("") + "…" : clean;
}

export function telegramReceiver(db: NewsStore, hooks: Hooks): Receiver {
  const store = notices(db);
  return {
    app: "news",
    help: "News · /news · /news 机器人 · /news 335 · /news add 机器人 · /news remove 机器人",
    actions: newsActions,
    origin: hooks.origin,
    accept: (input) => accept(store, hooks, input),
    acceptCallback(input) {
      if (!input.manager) return;
      if (input.data === "nav:news:home")
        return { managed: true, job: null, kind: "latest", body: "", editMessageId: input.messageId };
      if (input.data === "nav:news:latest")
        return { managed: true, job: null, kind: "nav_latest", body: "", editMessageId: input.messageId };
      if (input.data === "nav:news:interests")
        return { managed: true, job: null, kind: "nav_interests", body: "", editMessageId: input.messageId };
      const open = /^nav:news:open:([1-9]\d*)$/.exec(input.data);
      if (open)
        return {
          managed: true,
          job: Number(open[1]),
          kind: "nav_open",
          body: "",
          editMessageId: input.messageId,
        };
    },
    finished: store.finished,
    scheduled: store.scheduled,
    message({ kind, job, manager, site, body }) {
      // 用户点名查看的任务可能很早，不受「只通知本次启动后的任务」限制。
      if (kind === "open" && job !== null) return completion(store, job, hooks, site, manager, false);
      if (kind === "nav_open" && job !== null) {
        const view = completion(store, job, hooks, site, manager, false);
        if (!view) {
          return {
            text: `找不到简报 #${job}。`,
            reply_markup: { inline_keyboard: [[{ text: "← 返回", callback_data: "nav:news:latest" }]] },
          };
        }
        const existing = view.reply_markup?.inline_keyboard ?? [];
        return {
          ...view,
          reply_markup: {
            inline_keyboard: [...existing, [{ text: "← 返回", callback_data: "nav:news:latest" }]],
          },
        };
      }
      if (kind === "nav_latest") {
        const items = store.latestReports(8);
        const lines = items.length
          ? [
              "📰 最近简报",
              ...items.map(
                (item) =>
                  `• #${item.job_id} · ${shortTopic(item.topic, 32)}（${new Date(item.updated).toLocaleString("zh-CN")}）`,
              ),
            ]
          : ["📰 暂无简报"];
        const keyboard = [
          ...items.map((item) => [
            {
              text: `📄 #${item.job_id} · ${shortTopic(item.topic)}`,
              callback_data: `nav:news:open:${item.job_id}`,
            },
          ]),
          ...(site ? [[{ text: "📚 查看全部历史报告", url: `${site}/index.html` }]] : []),
          [{ text: "← 返回", callback_data: "nav:news:home" }],
        ];
        return {
          text: lines.join("\n"),
          reply_markup: { inline_keyboard: keyboard },
        };
      }
      if (kind === "nav_interests") {
        const interests = store.interests();
        const text = interests.length
          ? ["⭐ 兴趣清单", ...interests.map((name, i) => `${i + 1}. ${name}`)].join("\n")
          : "⭐ 暂无兴趣，用 /news add 机器人 添加。";
        return {
          text,
          reply_markup: { inline_keyboard: [[{ text: "← 返回", callback_data: "nav:news:home" }]] },
        };
      }
      if (job !== null && !hooks.canNotify(job)) return false;
      if (kind === "done" && job !== null) return completion(store, job, hooks, site, manager);
      // index 是升级前排队的旧消息。
      if (kind === "latest" || kind === "index") {
        const items = store.latestReports();
        const lines = [overview(store, items)];
        if (body) lines.push(body);
        const menuRow = [
          { text: "📰 最近简报", callback_data: "nav:news:latest" },
          { text: "⭐ 兴趣清单", callback_data: "nav:news:interests" },
        ];
        if (site)
          return {
            text: [...lines, `📚 历史简报：${site}/index.html`].join("\n"),
            reply_markup: {
              inline_keyboard: [
                menuRow,
                ...items.map((item) => [{ text: `📖 阅读 #${item.job_id}`, url: `${site}/${item.id}.html` }]),
                [{ text: "📚 查看全部历史报告", url: `${site}/index.html` }],
              ],
            },
          };
        lines.push("📁 全文请在 Pi 中用 /aoa:news open 查看。");
        if (hooks.siteError?.())
          lines.push("⚠️ 私有网页暂未连接（请检查本机 Tailscale 状态及 443 端口）。");
        return {
          text: lines.join("\n"),
          reply_markup: { inline_keyboard: [menuRow] },
        };
      }
      if (kind === "reply") return { text: body };
      return false;
    },
  };
}
