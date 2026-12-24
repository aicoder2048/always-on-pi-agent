import type { DatabaseSync as DB } from "node:sqlite";
import type { IncomingCallback } from "../channels/telegram/config.ts";
import type {
  AcceptReply,
  TelegramActionSpec,
  TelegramInlineButton,
  TelegramMessagePayload,
} from "../channels/telegram/index.ts";
import { listMemory } from "../core/memory.ts";
import { children, hostCommands } from "./commands.ts";
import { isTransientDbError } from "./db.ts";
import { jobStatus } from "../channels/tui/views.ts";
import { inboxItem, inboxItems } from "./inbox.ts";
import { appName } from "./registry.ts";
import {
  createConfirmation,
  createNavToken,
  encodeRichMessage,
  parseBotFromBinding,
  resolveNavToken,
} from "./telegram-actions.ts";
import { REMOTE_CHAT_OFF, type RemoteChatBridge } from "./telegram-router.ts";

export const NAV_PAGE_SIZE = 8;

const COMMAND_LABELS: Record<string, string> = {
  "alwayson inbox": "📋 任务",
  "alwayson outbox": "📬 未读",
  "alwayson timer": "⏰ 定时",
  "alwayson check": "☀️ 每日检查",
  "alwayson wake": "🌙 醒睡记录",
  "alwayson heartbeat": "💓 心跳",
  "alwayson memory": "🧠 长期记忆",
  "alwayson permission": "🔒 权限",
  "bot identity": "🪪 身份",
  "bot goal": "🎯 目标",
  "bot thread": "💬 话题",
};

const STOPPABLE_STATUSES = new Set(["pending", "running", "waiting"]);

function buttonRows(buttons: readonly TelegramInlineButton[], perRow = 2): TelegramInlineButton[][] {
  const rows: TelegramInlineButton[][] = [];
  for (let i = 0; i < buttons.length; i += perRow) rows.push(buttons.slice(i, i + perRow));
  return rows;
}

function shortLabel(text: string, max = 18): string {
  const clean = text.replace(/\s+/g, " ").trim();
  const chars = Array.from(clean);
  return chars.length > max ? chars.slice(0, Math.max(0, max - 1)).join("") + "…" : clean;
}

function tableExists(db: DB, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
}

/** Generic fallback buttons for apps that don't supply their own reply_markup. */
export function fallbackAppButtons(actions: readonly TelegramActionSpec[]): TelegramInlineButton[][] {
  const btns = actions
    .filter((a) => a.app !== "core" && a.risk === "read" && a.scope === "manager")
    .slice(0, NAV_PAGE_SIZE)
    .map((a) => ({ text: shortLabel(a.description, 16), callback_data: `cb:run:${a.id}` }))
    .filter((b) => Buffer.byteLength(b.callback_data, "utf8") <= 64);
  return buttonRows(btns, 2);
}

function paginationRow(key: string, page: number, total: number, backData: string): TelegramInlineButton[] {
  const row: TelegramInlineButton[] = [];
  const totalPages = Math.max(1, Math.ceil(total / NAV_PAGE_SIZE));
  if (page > 0) row.push({ text: "‹ 上一页", callback_data: `nav:p:${key}:${page - 1}` });
  if (page + 1 < totalPages) row.push({ text: "下一页 ›", callback_data: `nav:p:${key}:${page + 1}` });
  row.push({ text: "← 返回", callback_data: backData });
  return row;
}

export type TelegramNavOptions = {
  db: DB;
  chat?: RemoteChatBridge;
  view?: (path: string, args: string) => string;
  openTask(job: number): AcceptReply;
  now?: () => number;
};

export function createTelegramNav(options: TelegramNavOptions) {
  const { db, chat } = options;
  const now = options.now ?? (() => Date.now());

  function viewText(path: string, args = ""): string {
    return options.view?.(path, args) ?? "请在本机终端查看。";
  }

  function richReply(
    payload: TelegramMessagePayload,
    editMessageId?: number,
    toast?: string,
  ): AcceptReply {
    return {
      app: "core",
      managed: true,
      kind: "rich",
      job: null,
      body: encodeRichMessage(payload),
      ...(editMessageId !== undefined ? { editMessageId } : {}),
      ...(toast ? { toast } : {}),
    };
  }

  function groupMenu(group: "alwayson" | "bot" | "agent"): TelegramMessagePayload {
    const text = viewText(group, "");
    if (group === "alwayson") {
      const items = children("alwayson")
        .filter((c) => !c.telegramOnly)
        .slice(0, NAV_PAGE_SIZE)
        .map((c) => ({
          text: COMMAND_LABELS[c.path] ?? shortLabel(c.name, 14),
          callback_data: `nav:c:alwayson:${c.name}`,
        }));
      return { text, reply_markup: { inline_keyboard: buttonRows(items, 2) } };
    }
    if (group === "bot") {
      const items: TelegramInlineButton[] = children("bot")
        .filter((c) => !c.telegramOnly)
        .map((c) => ({
          text: COMMAND_LABELS[c.path] ?? shortLabel(c.name, 14),
          callback_data: `nav:c:bot:${c.name}`,
        }));
      if (chat?.newTopic && items.length < NAV_PAGE_SIZE) {
        items.push({ text: "✨ 新话题", callback_data: "nav:new" });
      }
      return { text, reply_markup: { inline_keyboard: buttonRows(items.slice(0, NAV_PAGE_SIZE), 2) } };
    }
    // /agent: parse agent IDs dynamically from the host's own overview lines
    const ids = parseAgentIds(text);
    const items = ids.slice(0, NAV_PAGE_SIZE).map((id) => ({
      text: id === "main" ? "🕊️ 主智能体 (main)" : `🤖 ${shortLabel(id, 14)}`,
      callback_data: `nav:ag:${id}`,
    }));
    return {
      text,
      reply_markup: { inline_keyboard: buttonRows(items, 2) },
    };
  }

  function parseAgentIds(overviewText: string): string[] {
    const ids: string[] = [];
    for (const line of overviewText.split(/\r?\n/)) {
      const m = /^([a-z][a-z0-9_.-]*)：/i.exec(line.trim());
      if (m && !ids.includes(m[1])) ids.push(m[1]);
    }
    if (!ids.includes("main")) ids.unshift("main");
    return ids;
  }

  function clampPage(page: number, total: number): { safePage: number; totalPages: number } {
    const totalPages = Math.max(1, Math.ceil(total / NAV_PAGE_SIZE));
    const safePage = Math.max(0, Math.min(page, totalPages - 1));
    return { safePage, totalPages };
  }

  function renderInboxPage(page: number): TelegramMessagePayload {
    const all = tableExists(db, "inbox") ? inboxItems(db) : [];
    const { safePage, totalPages } = clampPage(page, all.length);
    const slice = all.slice(safePage * NAV_PAGE_SIZE, (safePage + 1) * NAV_PAGE_SIZE);
    const header = all.length
      ? `Inbox · 任务清单（第 ${safePage + 1}/${totalPages} 页，共 ${all.length} 项）`
      : "Inbox · 暂无任务。";
    const lines = slice.map((j) => `#${j.id} · ${appName(j.app)} · ${j.kind} · ${jobStatus(j.status)}`);
    const btns = slice.map((j) => ({
      text: shortLabel(`#${j.id} ${appName(j.app)}`, 18),
      callback_data: `nav:job:${j.id}`,
    }));
    const kb = [...buttonRows(btns, 2), paginationRow("inbox", safePage, all.length, "nav:g:alwayson")];
    return { text: [header, ...lines].join("\n"), reply_markup: { inline_keyboard: kb } };
  }

  function renderOutboxPage(page: number): TelegramMessagePayload {
    const all = tableExists(db, "outbox")
      ? (db
          .prepare("SELECT app, kind, job_id FROM outbox WHERE status='unread' AND app!='core' ORDER BY id DESC")
          .all() as { app: string; kind: string; job_id: number | null }[])
      : [];
    const { safePage, totalPages } = clampPage(page, all.length);
    const slice = all.slice(safePage * NAV_PAGE_SIZE, (safePage + 1) * NAV_PAGE_SIZE);
    const header = all.length
      ? `Outbox · ${all.length} 项未读（第 ${safePage + 1}/${totalPages} 页，查看不改变本机未读）`
      : "Outbox 暂无未读输出。";
    const btns = slice
      .filter((r) => r.job_id !== null)
      .map((r) => ({
        text: shortLabel(`#${r.job_id} ${appName(r.app)}`, 18),
        callback_data: `nav:out:${r.job_id}`,
      }));
    const kb = [...buttonRows(btns, 2), paginationRow("outbox", safePage, all.length, "nav:g:alwayson")];
    return { text: header, reply_markup: { inline_keyboard: kb } };
  }

  function renderMemoryPage(bot: string, chatId: string, page: number): TelegramMessagePayload {
    const entries = listMemory(db);
    const { safePage, totalPages } = clampPage(page, entries.length);
    const slice = entries.slice(safePage * NAV_PAGE_SIZE, (safePage + 1) * NAV_PAGE_SIZE);
    const text = entries.length
      ? [
          `长期记忆（第 ${safePage + 1}/${totalPages} 页，共 ${entries.length} 条，点击查看全文）`,
          ...slice.map((e) => `- ${e.path}${e.summary ? `：${shortLabel(e.summary, 28)}` : ""}`),
        ].join("\n")
      : viewText("alwayson memory", "");
    const btns = slice.map((e) => {
      const tok = createNavToken(db, {
        bot,
        chat: chatId,
        kind: "mem",
        target: e.path,
        now: now(),
      });
      return { text: shortLabel(e.path, 20), callback_data: `nav:mem:${tok}` };
    });
    const kb = [...buttonRows(btns, 2), paginationRow("memory", safePage, entries.length, "nav:g:alwayson")];
    return { text, reply_markup: { inline_keyboard: kb } };
  }

  function renderThreadPage(binding: string, page: number): TelegramMessagePayload {
    const topics = chat?.listTopics?.(binding) ?? [];
    const { safePage, totalPages } = clampPage(page, topics.length);
    const slice = topics.slice(safePage * NAV_PAGE_SIZE, (safePage + 1) * NAV_PAGE_SIZE);
    const header = topics.length
      ? `📱 你的话题（第 ${safePage + 1}/${totalPages} 页，点击切换）`
      : !chat?.listTopics
        ? REMOTE_CHAT_OFF
        : "还没有远程话题。点击下方「新话题」或直接发文字开始聊天。";
    const lines = slice.map((t) => `${t.active ? "▶ " : ""}#${t.id} · ${t.title}${t.interrupted ? "（已暂停）" : ""}`);
    const btns = slice.map((t) => ({
      text: shortLabel(`${t.active ? "▶ " : ""}#${t.id} ${t.title}`, 20),
      callback_data: `nav:thr:${t.id}`,
    }));
    const navRow = paginationRow("thread", safePage, topics.length, "nav:g:bot");
    if (chat?.newTopic) navRow.unshift({ text: "✨ 新话题", callback_data: "nav:new" });
    const kb = [...buttonRows(btns, 2), navRow];
    return { text: [header, ...lines].join("\n"), reply_markup: { inline_keyboard: kb } };
  }

  function renderJobDetail(jobId: number): TelegramMessagePayload {
    const job = tableExists(db, "inbox") ? inboxItem(db, jobId) : undefined;
    if (!job) {
      return {
        text: `找不到任务 #${jobId}。`,
        reply_markup: { inline_keyboard: [[{ text: "← 返回", callback_data: "nav:c:alwayson:inbox" }]] },
      };
    }
    const opened = options.openTask(jobId);
    let baseText = opened.body;
    let extraRows: TelegramInlineButton[][] = [];
    if (opened.kind === "rich") {
      try {
        const parsed = JSON.parse(opened.body) as TelegramMessagePayload;
        baseText = parsed.text;
        extraRows = parsed.reply_markup?.inline_keyboard ?? [];
      } catch {
        // use raw body
      }
    }
    const actionRow: TelegramInlineButton[] = [];
    if (STOPPABLE_STATUSES.has(job.status)) {
      actionRow.push({ text: "⏹ 停止", callback_data: `nav:stopask:${job.id}` });
    }
    actionRow.push({ text: "← 返回", callback_data: "nav:c:alwayson:inbox" });
    return { text: baseText, reply_markup: { inline_keyboard: [...extraRows, actionRow] } };
  }

  function handleCallback(input: IncomingCallback): AcceptReply | undefined {
    const data = input.data;
    if (!data.startsWith("nav:")) return undefined;
    // All nav callbacks are strictly manager-only.
    if (!input.manager) return undefined;

    const bot = parseBotFromBinding(input.binding);
    const editId = input.messageId;

    // Group level-1 menus: nav:g:<group>
    if (data === "nav:g:alwayson" || data === "nav:g:bot" || data === "nav:g:agent") {
      return richReply(groupMenu(data.slice(6) as "alwayson" | "bot" | "agent"), editId);
    }

    // Dynamic host command level-2 views: nav:c:<group>:<name>
    const cmdMatch = /^nav:c:(alwayson|bot):([a-z][a-z0-9_-]*)$/.exec(data);
    if (cmdMatch) {
      const [, group, name] = cmdMatch;
      const spec = hostCommands.find((c) => c.path === `${group} ${name}` && !c.telegramOnly);
      if (!spec) return undefined;
      if (spec.path === "alwayson inbox") return richReply(renderInboxPage(0), editId);
      if (spec.path === "alwayson outbox") return richReply(renderOutboxPage(0), editId);
      if (spec.path === "alwayson memory") return richReply(renderMemoryPage(bot, input.chat, 0), editId);
      if (spec.path === "bot thread") return richReply(renderThreadPage(input.binding, 0), editId);
      return richReply(
        {
          text: viewText(spec.path, ""),
          reply_markup: { inline_keyboard: [[{ text: "← 返回", callback_data: `nav:g:${group}` }]] },
        },
        editId,
      );
    }

    // Pagination: nav:p:<key>:<page>
    const pageMatch = /^nav:p:(inbox|outbox|memory|thread):(\d+)$/.exec(data);
    if (pageMatch) {
      const [, key, rawPage] = pageMatch;
      const page = Number(rawPage);
      if (key === "inbox") return richReply(renderInboxPage(page), editId);
      if (key === "outbox") return richReply(renderOutboxPage(page), editId);
      if (key === "memory") return richReply(renderMemoryPage(bot, input.chat, page), editId);
      if (key === "thread") return richReply(renderThreadPage(input.binding, page), editId);
    }

    // Job detail: nav:job:<id>
    const jobMatch = /^nav:job:([1-9]\d{0,14})$/.exec(data);
    if (jobMatch) return richReply(renderJobDetail(Number(jobMatch[1])), editId);

    // Confirm stop job (uses telegram_confirmations, never stops directly!): nav:stopask:<id>
    const stopAskMatch = /^nav:stopask:([1-9]\d{0,14})$/.exec(data);
    if (stopAskMatch) {
      const id = Number(stopAskMatch[1]);
      const job = tableExists(db, "inbox") ? inboxItem(db, id) : undefined;
      if (!job || !STOPPABLE_STATUSES.has(job.status)) {
        return richReply(
          {
            text: `任务 #${id} 当前无法停止。`,
            reply_markup: { inline_keyboard: [[{ text: "← 返回", callback_data: "nav:c:alwayson:inbox" }]] },
          },
          editId,
        );
      }
      const token = createConfirmation(db, {
        bot,
        chat: input.chat,
        kind: "confirm",
        payload: {
          actionId: "core.inbox",
          args: `stop ${id}`,
          canonicalSlash: `/alwayson inbox stop ${id}`,
          label: `停止任务 #${id}`,
          source: "nl-rule",
        },
        now: now(),
      });
      return richReply(
        {
          text: `⚠️ 确定要停止任务 #${id}（${appName(job.app)} · ${job.kind}）吗？`,
          reply_markup: {
            inline_keyboard: [
              [
                { text: "✅ 确认停止", callback_data: `cb:confirm:${token}` },
                { text: "← 返回", callback_data: `nav:job:${id}` },
              ],
            ],
          },
        },
        editId,
      );
    }

    // Outbox item view (never marks terminal unread as read): nav:out:<jobId>
    const outMatch = /^nav:out:([1-9]\d{0,14})$/.exec(data);
    if (outMatch) {
      const opened = options.openTask(Number(outMatch[1]));
      if (opened.kind === "rich") {
        try {
          const parsed = JSON.parse(opened.body) as TelegramMessagePayload;
          const kb = [...(parsed.reply_markup?.inline_keyboard ?? []), [{ text: "← 返回", callback_data: "nav:c:alwayson:outbox" }]];
          return richReply({ ...parsed, reply_markup: { inline_keyboard: kb } }, editId);
        } catch {
          // fall through
        }
      }
      return richReply(
        {
          text: opened.body,
          reply_markup: { inline_keyboard: [[{ text: "← 返回", callback_data: "nav:c:alwayson:outbox" }]] },
        },
        editId,
      );
    }

    // Memory entry full view via opaque token: nav:mem:<token>
    const memMatch = /^nav:mem:([a-f0-9]{6,20})$/.exec(data);
    if (memMatch) {
      const resolved = resolveNavToken(db, { token: memMatch[1], bot, chat: input.chat, now: now() });
      if (!resolved || resolved.kind !== "mem") {
        return richReply(
          {
            text: "链接已过期或不存在，请重新打开长期记忆列表。",
            reply_markup: { inline_keyboard: [[{ text: "← 返回", callback_data: "nav:c:alwayson:memory" }]] },
          },
          editId,
        );
      }
      return richReply(
        {
          text: viewText("alwayson memory", `show ${resolved.target}`),
          reply_markup: { inline_keyboard: [[{ text: "← 返回", callback_data: "nav:c:alwayson:memory" }]] },
        },
        editId,
      );
    }

    // Switch topic immediately (own session only): nav:thr:<sessionId>
    const thrMatch = /^nav:thr:([1-9]\d{0,14})$/.exec(data);
    if (thrMatch && chat?.switchTopic) {
      const res = chat.switchTopic(input.binding, Number(thrMatch[1]));
      if (!res.ok) {
        return richReply(
          {
            text: res.message,
            reply_markup: { inline_keyboard: [[{ text: "← 返回", callback_data: "nav:c:bot:thread" }]] },
          },
          editId,
        );
      }
      const when = new Date(res.updatedAt).toLocaleString("zh-CN");
      const pauseLine = res.interrupted
        ? `\n⚠️ 该会话已暂停（事件 ${res.interrupted}），请回本机处理或发 /bot new 开新话题。`
        : "";
      return richReply(
        {
          text: `已切换到会话 #${res.sessionId}「${res.title}」（最近活动 ${when}）。${pauseLine}`,
          reply_markup: { inline_keyboard: [[{ text: "← 返回", callback_data: "nav:c:bot:thread" }]] },
        },
        editId,
      );
    }

    // New topic immediately: nav:new
    if (data === "nav:new" && chat?.newTopic) {
      let text: string;
      try {
        text = `已开启新话题 #${chat.newTopic(input.binding)}，后续消息将发往这个会话。`;
      } catch (error) {
        if (isTransientDbError(error)) throw error;
        text = "无法创建新话题，请在本机检查远程私聊。";
      }
      return richReply(
        {
          text,
          reply_markup: { inline_keyboard: [[{ text: "← 返回", callback_data: "nav:c:bot:thread" }]] },
        },
        editId,
      );
    }

    // Agent level-2 menu: nav:ag:<agentId>
    const agMatch = /^nav:ag:([a-z][a-z0-9_.-]{0,30})$/i.exec(data);
    if (agMatch) {
      const agentId = agMatch[1];
      const kb: TelegramInlineButton[][] = [
        [
          { text: "模型", callback_data: `nav:ags:${agentId}:model` },
          { text: "提示词", callback_data: `nav:ags:${agentId}:prompt` },
        ],
        [
          { text: "上下文", callback_data: `nav:ags:${agentId}:context` },
          { text: "工具", callback_data: `nav:ags:${agentId}:tools` },
        ],
        [{ text: "← 返回", callback_data: "nav:g:agent" }],
      ];
      return richReply({ text: viewText("agent", agentId), reply_markup: { inline_keyboard: kb } }, editId);
    }

    // Agent level-3 section: nav:ags:<agentId>:<section>
    const agsMatch = /^nav:ags:([a-z][a-z0-9_.-]{0,30}):(model|prompt|context|tools)$/i.exec(data);
    if (agsMatch) {
      const [, agentId, section] = agsMatch;
      return richReply(
        {
          text: viewText("agent", `${agentId} ${section}`),
          reply_markup: { inline_keyboard: [[{ text: "← 返回", callback_data: `nav:ag:${agentId}` }]] },
        },
        editId,
      );
    }

    // Any unknown/forged nav:* callback is rejected cleanly with zero side effects.
    return undefined;
  }

  return { groupMenu, handleCallback };
}
