import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { parseTelegram } from "../channels/telegram/config.ts";
import { openTelegram, type Receiver } from "../channels/telegram/index.ts";
import type { App, AppApi } from "./capabilities.ts";
import type { Host } from "./bridge.ts";
import { transaction } from "./db.ts";
import { agentName } from "../core/config.ts";

const reserved = new Set([
  "core",
  "start",
  "help",
  "apps",
  "inbox",
  "approvals",
  "news",
  "interest",
  "timer",
  "reports",
  "status",
  "words",
  "quiz",
]);

export function addonReceiver(db: DatabaseSync, app: App, api: AppApi): Receiver | undefined {
  const handler = app.telegram;
  if (
    !handler ||
    reserved.has(app.id) ||
    !app.channels.includes("telegram") ||
    !app.capabilities.includes("telegram")
  )
    return;
  const name = "/" + app.id;
  return {
    app: app.id,
    help: name,
    accept({ manager, text }) {
      if (!manager || (text !== name && !text.startsWith(name + " "))) return;
      try {
        return transaction(db, () => {
          const body = handler(text.slice(name.length).trim(), api);
          if (typeof body !== "string" || !body.trim()) throw new Error("应用未提供 Telegram 文本回执。");
          return { managed: true, kind: "receipt", job: null, body };
        });
      } catch {
        return { managed: true, kind: "reply", job: null, body: name + " 执行失败，请在本机检查应用。" };
      }
    },
    scheduled: () => [],
    finished: () => false,
    message: ({ kind, body }) => (kind === "reply" || kind === "receipt" ? { text: body } : false),
  };
}

function hostReceiver(
  db: DatabaseSync,
  apps: string[],
  receivers: Receiver[],
  chat?: Host["remote"],
): Receiver {
  function respond(body: string, job: number | null = null) {
    return { managed: true, kind: "reply", body, job };
  }
  return {
    app: "core",
    accept({ manager, text, binding, key }) {
      if (!manager) return;
      if (text === "/start" || text === "/help") {
        return respond(
          [
            agentName + " · /apps · /inbox · /approvals",
            ...receivers.map((r) => r.help),
            chat && "直接发文字与我聊天。",
          ]
            .filter(Boolean)
            .join("\n"),
        );
      }
      if (text === "/apps") return respond(apps.length ? "已启用 · " + apps.join(" · ") : "暂无启用的应用。");
      if (text === "/inbox") {
        const rows = db.prepare("SELECT id,app,kind,status FROM inbox ORDER BY id DESC LIMIT 8").all();
        return respond(
          ["Inbox · 最近任务", ...rows.map((r) => `#${r.id} · ${r.app} · ${r.kind} · ${r.status}`)].join(
            "\n",
          ),
        );
      }
      if (text === "/approvals") {
        const rows = db
          .prepare("SELECT id,app,kind FROM inbox WHERE status='waiting' ORDER BY id LIMIT 10")
          .all();
        return respond(
          rows.length
            ? [
                "请在本机用 /aoa:approvals 核对并审批",
                ...rows.map((r) => `#${r.id} · ${r.app} · ${r.kind}`),
              ].join("\n")
            : "没有待审批任务。",
        );
      }
      if (!chat || !text || text.startsWith("/")) return;
      try {
        const event = chat.submit(binding, key, text);
        return respond("已收到，正在处理。", event);
      } catch {
        return respond("无法接收对话，请在本机检查远程私聊。");
      }
    },
    finished: (event) => !!chat?.finished(event),
    scheduled: () => [],
    message({ kind, body, job }) {
      if (kind === "reply") return job !== null && !chat ? false : { text: body };
      if (!chat || kind !== "done" || job === null) return false;
      const text = chat.result(job);
      if (!text) return false;
      return {
        text:
          text.length > 4000 ? Array.from(text).slice(0, 3900).join("") + "\n…完整回复请到本机查看。" : text,
      };
    },
  };
}

export function connectTelegram(
  db: DatabaseSync,
  options: {
    apps: string[];
    receivers: Receiver[];
    remote?: Host["remote"];
    warn(message: string): void;
    startSite?(domain: string): void;
  },
  env: NodeJS.ProcessEnv = process.env,
) {
  const { receivers, remote, warn } = options;
  const legacy = env.AOA_TELEGRAM === undefined && env.AOA_NEWS_TELEGRAM === "on";
  const routes = legacy ? receivers.filter((r) => r.app === "news") : receivers;
  const disabled = (message: string) => ({
    status: () => message,
    poll() {},
    async close() {},
    async idle() {},
  });
  if (legacy ? !routes.length : env.AOA_TELEGRAM !== "on") return disabled("Telegram 已关闭");
  try {
    const path = env.AOA_CHANNELS || env.AOA_NEWS_CHANNELS || "context/channels.json";
    const config = parseTelegram(JSON.parse(readFileSync(path, "utf8")).telegram);
    const chat = env.AOA_TELEGRAM_CHAT === "on" && !legacy ? remote : undefined;
    const channel = openTelegram(
      db,
      config,
      legacy ? routes : [hostReceiver(db, options.apps, routes, chat), ...routes],
    );
    if (routes.some((r) => r.app === "news") && config.notify && config.tailscaleReports)
      options.startSite?.(config.tailscaleReports);
    const scope = legacy
      ? "仅 News"
      : chat && config.notify && (config.interestChatId || config.chatIds.length === 1)
        ? "管理私聊已开启"
        : "宿主命令";
    return { ...channel, status: () => channel.status() + " · " + scope };
  } catch {
    const error = "Telegram 未启动，请检查渠道配置文件、白名单及凭据。";
    warn(error);
    return disabled(error);
  }
}
