import { randomBytes } from "node:crypto";
import type { DatabaseSync as DB } from "node:sqlite";
import type {
  BotCommand,
  TelegramActionSpec,
  TelegramInlineButton,
  TelegramMessagePayload,
} from "../channels/telegram/index.ts";
import type { AppTelegramReply } from "./app-api.ts";
import { agentName } from "../core/config.ts";
import { menu } from "./commands.ts";
import { appName } from "./registry.ts";

export type IntentSource = "slash" | "nl-rule" | "nl-llm" | "callback" | "confirm" | "chat" | "blocked";

export type PendingConfirmPayload = {
  actionId: string;
  args: string;
  canonicalSlash: string;
  label: string;
  source: "nl-rule" | "nl-llm";
};

export type PendingClarifyCandidate = {
  actionId: string;
  args: string;
  canonicalSlash: string;
  label: string;
};

export type PendingClarifyPayload = {
  originalText: string;
  candidates: PendingClarifyCandidate[];
  allowChat: boolean;
};

export type ConfirmationRecord =
  | { token: string; kind: "confirm"; payload: PendingConfirmPayload }
  | { token: string; kind: "clarify"; payload: PendingClarifyPayload };

export function installTelegramActionTables(db: DB) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS telegram_confirmations(
      token TEXT PRIMARY KEY,
      bot TEXT NOT NULL,
      chat TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('confirm','clarify')),
      payload TEXT NOT NULL,
      created INTEGER NOT NULL,
      expires INTEGER NOT NULL,
      used INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS telegram_confirmations_chat ON telegram_confirmations(bot, chat, used, expires);
    CREATE TABLE IF NOT EXISTS telegram_intent_audit(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_key TEXT NOT NULL UNIQUE,
      bot TEXT NOT NULL,
      chat TEXT NOT NULL,
      source TEXT NOT NULL,
      action_id TEXT NOT NULL,
      canonical_text TEXT NOT NULL,
      created INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS telegram_pending_intents(
      event_key TEXT PRIMARY KEY,
      bot TEXT NOT NULL,
      chat TEXT NOT NULL,
      binding TEXT NOT NULL,
      managed INTEGER NOT NULL,
      text TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending',
      created INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS telegram_pending_intents_state ON telegram_pending_intents(bot, state);
    CREATE TABLE IF NOT EXISTS telegram_nav_tokens(
      token TEXT PRIMARY KEY,
      bot TEXT NOT NULL,
      chat TEXT NOT NULL,
      kind TEXT NOT NULL,
      target TEXT NOT NULL,
      created INTEGER NOT NULL,
      expires INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS telegram_nav_tokens_chat ON telegram_nav_tokens(bot, chat, expires);
  `);
}

export function createNavToken(
  db: DB,
  params: {
    bot: string;
    chat: string;
    kind: string;
    target: string;
    ttlMs?: number;
    now?: number;
  },
): string {
  installTelegramActionTables(db);
  const now = params.now ?? Date.now();
  const ttl = params.ttlMs ?? 24 * 60 * 60 * 1000;
  const existing = db
    .prepare(
      `SELECT token FROM telegram_nav_tokens
       WHERE bot=? AND chat=? AND kind=? AND target=? AND expires>?
       ORDER BY expires DESC LIMIT 1`,
    )
    .get(params.bot, params.chat, params.kind, params.target, now);
  if (existing) return String(existing.token);
  db.prepare("DELETE FROM telegram_nav_tokens WHERE expires<=?").run(now);
  const token = randomBytes(5).toString("hex");
  db.prepare(
    "INSERT INTO telegram_nav_tokens(token,bot,chat,kind,target,created,expires) VALUES (?,?,?,?,?,?,?)",
  ).run(token, params.bot, params.chat, params.kind, params.target, now, now + ttl);
  return token;
}

export function resolveNavToken(
  db: DB,
  params: { token: string; bot: string; chat: string; now?: number },
): { kind: string; target: string } | undefined {
  installTelegramActionTables(db);
  const now = params.now ?? Date.now();
  const row = db
    .prepare(
      `SELECT kind, target FROM telegram_nav_tokens
       WHERE token=? AND bot=? AND chat=? AND expires>?`,
    )
    .get(params.token, params.bot, params.chat, now);
  if (!row) return undefined;
  return { kind: String(row.kind), target: String(row.target) };
}

/** 应用在等对方发数字。一个私聊只等最近的一次，存在库里，重启后也有效。 */
export function setAsk(db: DB, { bot, chat, ask, now }: { bot: string; chat: string; ask: { action: string; args: string }; now: number }) {
  clearAsk(db, { bot, chat });
  createNavToken(db, { bot, chat, kind: "ask", target: JSON.stringify(ask), ttlMs: 5 * 60_000, now });
}
export function clearAsk(db: DB, { bot, chat }: { bot: string; chat: string }) {
  installTelegramActionTables(db);
  db.prepare("DELETE FROM telegram_nav_tokens WHERE kind='ask' AND bot=? AND chat=?").run(bot, chat);
}
/** 取出正在等的那一次，取过就没有了。 */
export function takeAsk(db: DB, { bot, chat, now }: { bot: string; chat: string; now: number }): { action: string; args: string } | undefined {
  installTelegramActionTables(db);
  const row = db.prepare("SELECT target FROM telegram_nav_tokens WHERE kind='ask' AND bot=? AND chat=? AND expires>?").get(bot, chat, now);
  clearAsk(db, { bot, chat });
  return row && JSON.parse(String(row.target));
}

/** 应用回复里的按钮。Telegram 限定按钮数据最多 64 字节。 */
export function appReply(app: string, { text, buttons = [] }: AppTelegramReply): TelegramMessagePayload {
  if (!buttons.length) return { text };
  const row = buttons.map(({ text, action, args = "" }) => {
    const callback_data = `app:${app}.${action}:${args}`;
    if (Buffer.byteLength(callback_data) > 64) throw new Error(`${app} 的按钮数据太长 ${action}`);
    return { text, callback_data };
  });
  return { text, reply_markup: { inline_keyboard: [row] } };
}

const RICH_TEXT_SUFFIX = "\n…完整内容请到本机查看。";
const MAX_RICH_TEXT = 3900;
const MAX_RICH_JSON = 4000;

export function encodeRichMessage(payload: TelegramMessagePayload): string {
  const full = JSON.stringify(payload);
  if (payload.text.length <= MAX_RICH_TEXT && full.length <= MAX_RICH_JSON) return full;

  const chars = Array.from(payload.text);
  let lo = 0;
  let hi = chars.length;
  let best = RICH_TEXT_SUFFIX;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = chars.slice(0, mid).join("") + RICH_TEXT_SUFFIX;
    if (
      candidate.length <= MAX_RICH_TEXT &&
      JSON.stringify({ ...payload, text: candidate }).length <= MAX_RICH_JSON
    ) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return JSON.stringify({ ...payload, text: best });
}

export function decodeRichMessage(body: string): TelegramMessagePayload {
  try {
    const parsed = JSON.parse(body) as Partial<TelegramMessagePayload>;
    if (typeof parsed?.text === "string") {
      return {
        text: parsed.text,
        entities: Array.isArray(parsed.entities) ? parsed.entities : undefined,
        reply_markup: parsed.reply_markup,
      };
    }
  } catch {
    // fall back to plain text
  }
  return { text: body };
}

export function createConfirmation(
  db: DB,
  params: {
    bot: string;
    chat: string;
    kind: "confirm" | "clarify";
    payload: PendingConfirmPayload | PendingClarifyPayload;
    ttlMs?: number;
    now?: number;
  },
): string {
  const now = params.now ?? Date.now();
  const ttl = params.ttlMs ?? 300_000;
  const token = randomBytes(6).toString("hex");
  db.prepare("DELETE FROM telegram_confirmations WHERE expires<=?").run(now);
  // Supersede older unused confirmations for the same (bot, chat) so plain-text "确认"/"取消" is unambiguous.
  db.prepare("UPDATE telegram_confirmations SET used=1 WHERE bot=? AND chat=? AND used=0").run(
    params.bot,
    params.chat,
  );
  db.prepare(
    "INSERT INTO telegram_confirmations(token,bot,chat,kind,payload,created,expires,used) VALUES (?,?,?,?,?,?,?,0)",
  ).run(token, params.bot, params.chat, params.kind, JSON.stringify(params.payload), now, now + ttl);
  return token;
}

function parseConfirmationRow(row: Record<string, unknown> | undefined): ConfirmationRecord | undefined {
  if (!row) return undefined;
  const kind = String(row.kind);
  const token = String(row.token);
  const payload = JSON.parse(String(row.payload));
  if (kind === "confirm") return { token, kind: "confirm", payload };
  if (kind === "clarify") return { token, kind: "clarify", payload };
  return undefined;
}

export function consumeConfirmation(
  db: DB,
  params: { token: string; bot: string; chat: string; now?: number },
): ConfirmationRecord | undefined {
  const now = params.now ?? Date.now();
  const row = db
    .prepare(
      `UPDATE telegram_confirmations SET used=1
       WHERE token=? AND bot=? AND chat=? AND used=0 AND expires>?
       RETURNING token, kind, payload`,
    )
    .get(params.token, params.bot, params.chat, now) as Record<string, unknown> | undefined;
  return parseConfirmationRow(row);
}

export function peekLatestConfirmation(
  db: DB,
  params: { bot: string; chat: string; now?: number },
): ConfirmationRecord | undefined {
  const now = params.now ?? Date.now();
  const row = db
    .prepare(
      `SELECT token, kind, payload FROM telegram_confirmations
       WHERE bot=? AND chat=? AND used=0 AND expires>?
       ORDER BY created DESC, rowid DESC LIMIT 1`,
    )
    .get(params.bot, params.chat, now) as Record<string, unknown> | undefined;
  return parseConfirmationRow(row);
}

export function recordAudit(
  db: DB,
  entry: {
    eventKey: string;
    bot: string;
    chat: string;
    source: IntentSource;
    actionId: string;
    canonicalText: string;
    now?: number;
  },
) {
  db.prepare(
    `INSERT OR IGNORE INTO telegram_intent_audit(event_key,bot,chat,source,action_id,canonical_text,created)
     VALUES (?,?,?,?,?,?,?)`,
  ).run(
    entry.eventKey,
    entry.bot,
    entry.chat,
    entry.source,
    entry.actionId,
    entry.canonicalText.slice(0, 500),
    entry.now ?? Date.now(),
  );
}

export function parseBotFromBinding(binding: string): string {
  const parts = binding.split(":");
  return parts.length >= 3 ? parts[1] : "";
}

export class TelegramActionRegistry {
  readonly #actions: TelegramActionSpec[] = [];
  readonly #byId = new Map<string, TelegramActionSpec>();

  register(spec: TelegramActionSpec) {
    if (this.#byId.has(spec.id)) throw new Error("Telegram 动作重复: " + spec.id);
    this.#actions.push(spec);
    this.#byId.set(spec.id, spec);
  }

  registerMany(specs: readonly TelegramActionSpec[]) {
    for (const spec of specs) this.register(spec);
  }

  all(): readonly TelegramActionSpec[] {
    return this.#actions;
  }

  get(id: string): TelegramActionSpec | undefined {
    return this.#byId.get(id);
  }

  permitted(manager: boolean): TelegramActionSpec[] {
    return this.#actions.filter((action) => action.scope === "whitelist" || manager);
  }

  executable(manager: boolean): TelegramActionSpec[] {
    return this.permitted(manager).filter((action) => action.risk !== "local_only");
  }

  /** 应用多登记的菜单入口。每个应用只有 `/<标识>` 一个，其余不进菜单。 */
  strayMenus(): { app: string; command: string }[] {
    return this.#actions.flatMap(({ app, menuCommand }) =>
      menuCommand && app !== "core" && menuCommand.command !== app ? [{ app, command: menuCommand.command }] : [],
    );
  }

  menuCommands(): BotCommand[] {
    const stray = new Set(this.strayMenus().map(({ command }) => command));
    const seen = new Set<string>();
    const result: BotCommand[] = [];
    for (const action of this.#actions) {
      const cmd = action.menuCommand;
      if (!cmd) continue;
      if (!/^[a-z0-9_]{1,32}$/.test(cmd.command) || seen.has(cmd.command) || stray.has(cmd.command)) continue;
      seen.add(cmd.command);
      result.push({
        command: cmd.command,
        description: cmd.description.slice(0, 256),
      });
    }
    return result;
  }

  buildClassifierCatalog(manager: boolean) {
    return this.executable(manager).filter((a) => !a.typed).map((a) => ({
      id: a.id,
      app: a.app,
      slash: a.slash,
      description: a.description,
      examples: a.examples,
      risk: a.risk,
    }));
  }

  buildHelpPayload(options: {
    hasChat: boolean;
    extraHelpLines?: readonly string[];
    /** 应用自己写的用法，省略时列出全部命令。 */
    appHelp?: ReadonlyMap<string, string>;
  }): TelegramMessagePayload {
    const byApp = new Map<string, TelegramActionSpec[]>();
    for (const action of this.#actions) {
      if (action.risk === "local_only" || action.id === "core.help") continue;
      const list = byApp.get(action.app) ?? [];
      list.push(action);
      byApp.set(action.app, list);
    }

    const lines: string[] = [];
    lines.push(`🕊️ ${agentName} · 命令`);
    const core = menu().map(({ name, about, next }) => `/${name} ${about}\n    ${next.join(" · ")}`);
    lines.push(...core.slice(0, -1));

    for (const [app, actions] of byApp.entries()) {
      if (app === "core") continue;
      const label = appName(app);
      const commands = [...new Set(actions.map((a) => a.slash))].join(" · ");
      lines.push(options.appHelp?.get(app) ?? `${label} · ${commands}`);
    }

    if (options.extraHelpLines?.length) {
      for (const line of options.extraHelpLines) {
        if (line && !lines.includes(line)) lines.push(line);
      }
    }

    lines.push(core.at(-1)!); // help 放在最后

    const nlExamples: string[] = ["「状态怎么样」", "「有什么待审批」"];
    for (const [app, actions] of byApp.entries()) {
      if (app === "core") continue;
      const firstExample = actions.find((a) => a.examples?.length)?.examples?.[0];
      if (firstExample) nlExamples.push(`「${firstExample}」`);
    }
    lines.push(`💬 可直接用自然语言：${nlExamples.slice(0, 4).join("、")}`);
    if (options.hasChat) lines.push("图片会发给模型，保存在本机会话中。请先遮挡敏感信息。");
    if (options.hasChat) lines.push("直接发文字与我聊天（独立远程会话，仅开放只读记忆和授权工具；可用 /bot new [标题] 开新话题）。");
    lines.push("🔒 审批、授权、修改目标与长期记忆、切换历史话题，请在本机做。");

    const row1: TelegramInlineButton[] = [
      { text: "📊 系统状态", callback_data: "nav:h:core.alwayson" },
      { text: "📋 任务 / 审批", callback_data: "nav:c:alwayson:inbox" },
    ];
    const row2: TelegramInlineButton[] = [];
    for (const [app, actions] of byApp.entries()) {
      if (app === "core") continue;
      const primary = actions.find((a) => a.risk === "read") ?? actions[0];
      if (!primary) continue;
      const label = appName(app);
      const cb = `nav:h:${primary.id}`;
      if (Buffer.byteLength(cb, "utf8") <= 64) row2.push({ text: `🔹 ${label}`, callback_data: cb });
    }
    const keyboard = row2.length ? [row1, row2.slice(0, 3)] : [row1];

    return {
      text: lines.join("\n"),
      reply_markup: { inline_keyboard: keyboard },
    };
  }
}
