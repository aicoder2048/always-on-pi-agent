import type { Receiver, TelegramActionSpec } from "../../runtime/app-api.ts";
import type { jobs } from "./database/jobs.ts";
import { load } from "./state.ts";

type Button = { text: string; callback_data: string };
type Reply = { body: string; job?: number };
export type Desk = {
  jobs: ReturnType<typeof jobs>;
  overview(): string;
  /** 不认识的参数返回 undefined。 */
  command(args: string, prefix: string): Reply | undefined;
};

const entry = "/wildgoose";
const back: Button = { text: "🪿 自选股", callback_data: "wildgoose:home" };
/** 点名双均线或归雁时，任何大写代码都认。只说「看看 X」「X 趋势怎么样」时，X 要在自选股里，其余交给聊天。 */
const code = String.raw`([A-Z]{1,5}(?:[.-][A-Z]{1,2})?)`;
const explicit = [
  new RegExp(String.raw`^(?:帮我|请)?用?(?:双均线|归雁)(?:看看|看一下|分析一下|分析)\s*${code}[。！!？?]*$`, "u"),
  new RegExp(String.raw`^(?:帮我|请)?(?:看看|看一下|分析一下|分析|查一下)?\s*${code}\s*(?:现在)?(?:是什么|的)?(?:双均线|均线)(?:怎么样|如何)?[。！!？?]*$`, "u"),
];
const casual = new RegExp(String.raw`^(?:帮我|请)?(?:看看|看一下|分析一下|分析)?\s*${code}\s*(?:现在)?(?:是什么|的)?(?:趋势|走势)?(?:怎么样|如何)?(?:了)?[。！!？?]*$`, "u");

const actions: readonly TelegramActionSpec[] = [
  {
    id: "wildgoose.look", app: "wildgoose", slash: entry, tasks: true, scope: "manager", risk: "read",
    menuCommand: { command: "wildgoose", description: "归雁双均线：自选股，后面写代码就看趋势" },
    description: "归雁看自选股，或用双均线看一只股票的趋势和打法。args 只写股票代码，看自选股时留空",
    examples: ["看看自选股", "NVDA 趋势怎么样", "用双均线看看 TSLA"],
    nlRules: [{
      match(text) {
        if (/^(?:看看|打开|查看)?(?:我的)?(?:自选股?|归雁)(?:列表)?[。！!？?]*$/.test(text)) return { args: "", confidence: 0.95 };
        for (const rule of explicit) {
          const ticker = rule.exec(text)?.[1];
          if (ticker) return { args: ticker, confidence: 0.95 };
        }
        const ticker = casual.exec(text)?.[1];
        if (ticker && load().watchlist.includes(ticker)) return { args: ticker, confidence: 0.93 };
      },
    }],
  },
  {
    id: "wildgoose.all", app: "wildgoose", slash: entry + " all", scope: "manager", risk: "read",
    description: "归雁把自选股全部看一遍", examples: ["自选股全部看一遍"],
    nlRules: [{ match: (text) => (/^(?:把)?自选股?(?:全部|都)(?:看|分析|扫)一遍[。！!]*$/.test(text) ? { args: "", confidence: 0.95 } : undefined) }],
  },
  { id: "wildgoose.add", app: "wildgoose", slash: entry + " add", scope: "manager", risk: "write", confirmOnNL: true, description: "归雁加一只自选股，args 写代码" },
  { id: "wildgoose.remove", app: "wildgoose", slash: entry + " remove", scope: "manager", risk: "write", confirmOnNL: true, description: "归雁移出一只自选股，args 写代码" },
  { id: "wildgoose.daily", app: "wildgoose", slash: entry + " daily", scope: "manager", risk: "write", confirmOnNL: true, description: "归雁每日收盘播报，args 写 on 或 off" },
];

function rows(buttons: Button[], size: number) {
  return Array.from({ length: Math.ceil(buttons.length / size) }, (_, i) => buttons.slice(i * size, (i + 1) * size));
}

function homeKeyboard() {
  const { watchlist, daily } = load();
  return [
    ...rows(watchlist.map((ticker) => ({ text: ticker, callback_data: "wildgoose:look:" + ticker })), 4),
    [
      { text: "🔄 全部看一遍", callback_data: "wildgoose:all" },
      daily
        ? { text: "🔕 关闭收盘播报", callback_data: "wildgoose:daily:off" }
        : { text: "⏰ 开启收盘播报", callback_data: "wildgoose:daily:on" },
    ],
  ];
}

function tickerKeyboard(ticker: string) {
  return [
    [
      { text: "🔄 再看一次", callback_data: "wildgoose:look:" + ticker },
      load().watchlist.includes(ticker)
        ? { text: "➖ 移出自选", callback_data: "wildgoose:remove:" + ticker }
        : { text: "➕ 加入自选", callback_data: "wildgoose:add:" + ticker },
    ],
    [back],
  ];
}

export function receiver({ jobs, overview, command }: Desk): Receiver {
  const reply = ({ body, job }: Reply) => ({ managed: true, kind: "reply", job: job ?? null, body });
  const home = (editMessageId?: number) => ({ managed: true, kind: "home", job: null, body: overview(), editMessageId });
  return {
    app: "wildgoose",
    help: `归雁 · ${entry} · ${entry} NVDA · ${entry} NVDA 2024-04-19 · ${entry} add NVDA · ${entry} all · ${entry} daily on`,
    actions,
    accept({ manager, text }) {
      if (!manager || (text !== entry && !text.startsWith(entry + " "))) return;
      const args = text.slice(entry.length).trim();
      if (!args) return home();
      return reply(command(args, entry) ?? { body: `没看懂。看一只股票写 ${entry} NVDA，回放某天写 ${entry} NVDA 2024-04-19。` });
    },
    acceptCallback({ manager, data, messageId }) {
      if (!manager) return;
      if (data === "wildgoose:home") return home(messageId);
      const daily = /^wildgoose:daily:(on|off)$/.exec(data);
      if (daily) {
        const toast = command("daily " + daily[1], entry)?.body;
        return { ...home(messageId), toast };
      }
      const pressed = /^wildgoose:(look|add|remove):(\S{1,15})$/.exec(data);
      const args = data === "wildgoose:all" ? "all" : pressed && (pressed[1] === "look" ? pressed[2] : `${pressed[1]} ${pressed[2]}`);
      const result = args && command(args, entry);
      return result ? reply(result) : undefined;
    },
    finished(job) {
      const found = jobs.find(job);
      return !!found && !["pending", "running"].includes(found.status);
    },
    scheduled: () => (load().daily ? jobs.daily(Date.now()) : []),
    message({ kind, job, body, manager }) {
      if (!manager) return false;
      if (kind === "home") return { text: body, reply_markup: { inline_keyboard: homeKeyboard() } };
      if (kind === "reply") return { text: body };
      const found = job !== null && jobs.find(job);
      if (!found || (kind !== "done" && kind !== "open")) return false;
      const ticker = found.kind === "analyze" ? String(JSON.parse(found.text).ticker) : undefined;
      const what = ticker ?? "自选股";
      const text = found.body
        ?? (found.status === "failed" ? `❌ ${what} 没看成\n${(found.error ?? "").replace(/^Error: /, "")}`
          : ["pending", "running"].includes(found.status) ? `⏳ ${what} 还在看……` : `⚠️ ${what} 的分析中断了，请再看一次。`);
      return { text, reply_markup: { inline_keyboard: ticker ? tickerKeyboard(ticker) : homeKeyboard() } };
    },
  };
}
