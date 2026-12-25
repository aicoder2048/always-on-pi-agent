import { randomUUID } from "node:crypto";
import type { DatabaseSync as DB } from "node:sqlite";
import type { Incoming, IncomingCallback } from "../channels/telegram/config.ts";
import type { AcceptReply, TelegramMessagePayload } from "../channels/telegram/index.ts";
import { configured } from "../services/mail/security.ts";
import { preview } from "../services/mail/messages.ts";
import { scan } from "../services/mail/provider.ts";
import { enqueue } from "./db.ts";
import { currentMail, checkedMail, finishMail, staleMail, type MailCard } from "./mail-authorization.ts";
import { redeem, verifierStatus } from "./otp.ts";

type Install = { action: "apps.install"; code: string; digest: string; name: string; risks: string[] };
export type AuthorizationRequest = { action: "mail.send"; token: string } | Install;
declare const ticketBrand: unique symbol;
export type AuthorizationTicket = { readonly [ticketBrand]: true };
export type Authorization = {
  status(): { bound: boolean; available: boolean };
  credentials?(provider: string, account: string): { read: boolean; send: boolean };
  request(input: AuthorizationRequest): AuthorizationTicket;
};

type Request = { app: string; input: AuthorizationRequest; signal: AbortSignal };
type Target = Install | ({ action: "mail.send" } & MailCard);
type Challenge = {
  id: string; app: string; target: Target; signal: AbortSignal;
  binding: string; until: number; event: string; source: number; messageId?: number;
};
type Deferred = (run: (signal: AbortSignal) => Promise<string>) => void;
const reply = (body: string, kind = "reply"): AcceptReply => ({ app: "core", managed: true, kind, job: null, body });
const unavailable = "平台授权服务不可用，未执行。请检查验证器、权限和管理私聊后重试。";
const expired = "授权已过期或已处理。请重新查看卡片，已验证过的邮件请先核对已发送邮箱。";
const mailButton = /^(?:mail:authorize:|app:mail\.reply:auth )([\da-f-]{36})$/;
const services = new WeakMap<DB, ReturnType<typeof createService>>();

export function authorizations(db: DB) {
  let service = services.get(db);
  if (!service) services.set(db, service = createService(db));
  return service;
}

function createService(db: DB) {
  const requests = new WeakMap<object, Request>();
  const installs = new Map<number, { data: string; until: number }>();
  const cards = new Map<string, MailCard & { messageId: number }>();
  const pending = new Map<string, Challenge>();
  let manager: string | undefined;
  function connect(binding?: string) {
    manager = binding;
    installs.clear();
    cards.clear();
    pending.clear();
    if (binding) db.exec(`CREATE TABLE IF NOT EXISTS authorization_audit(
      id TEXT, app TEXT, action TEXT, binding TEXT, outcome TEXT, created INTEGER);
      CREATE TABLE IF NOT EXISTS authorization_attempts(
        delivery TEXT PRIMARY KEY, challenge TEXT UNIQUE NOT NULL)`);
  }
  function scope(app: string, allow: Set<string>, signal: AbortSignal): { authorization?: Authorization; scanMail?: typeof scan } {
    const mail = app === "mail" && allow.has("storage");
    const builder = app === "app_builder" && allow.has("apps") && allow.has("jobs");
    if (!allow.has("authorization") || !allow.has("telegram") || !(mail || builder)) return {};
    const authorization: Authorization = {
      status() {
        const status = verifierStatus();
        return { bound: status.bound, available: !!manager && !signal.aborted && status.available };
      },
      ...(mail && { credentials: configured }),
      request(input) {
        signal.throwIfAborted();
        const copy = structuredClone(input);
        if (copy.action !== (mail ? "mail.send" : "apps.install")) throw Error("无权申请此授权");
        const ticket = Object.freeze({}) as AuthorizationTicket;
        requests.set(ticket, { app, input: copy, signal });
        return ticket;
      },
    };
    return { authorization: Object.freeze(authorization), ...(mail && { scanMail: scan }) };
  }

  function audit(c: Challenge, outcome: string) {
    db.prepare("INSERT INTO authorization_audit VALUES(?,?,?,?,?,?)")
      .run(c.id, c.app, c.target.action, c.binding, outcome, Date.now());
  }

  function recordDeliveredCard(binding: string, event: string, payload: TelegramMessagePayload, messageId: number) {
    if (binding !== manager || !Number.isSafeInteger(messageId) || messageId <= 0) return;
    for (const [token, card] of cards) if (card.until <= Date.now() || card.messageId === messageId) cards.delete(token);
    const buttons = payload.reply_markup?.inline_keyboard.flat() ?? [];
    installs.delete(messageId);
    for (const c of pending.values()) {
      if (c.event === event && !c.messageId && buttons.some(b => b.callback_data === "auth:cancel:" + c.id))
        c.messageId = messageId;
    }
    for (const button of buttons) {
      if (button.callback_data?.startsWith("app:app_builder.install:@"))
        installs.set(messageId, { data: button.callback_data, until: Date.now() + 86400000 });
      const token = mailButton.exec(button.callback_data ?? "")?.[1];
      if (!token || button.text !== "授权发送") continue;
      const current = currentMail(db, token, binding, "card");
      if (current && payload.text.includes(preview(current.draft))) {
        const { snapshot, until } = current.review;
        cards.set(token, { token, binding, snapshot, until, messageId });
      }
    }
  }

  function begin(callback: IncomingCallback, ticket: object): AcceptReply {
    const request = requests.get(ticket);
    requests.delete(ticket);
    if (!request || request.signal.aborted || !callback.manager || callback.binding !== manager || !callback.messageId)
      return reply(unavailable);
    const { input, app, signal } = request;
    const { binding, messageId, data, key } = callback;
    const status = verifierStatus();
    if (!status.available) return reply(status.bound ? unavailable : "验证器未绑定。请先在电脑的仓库目录里运行一次 just app-code。");
    let target: Target;
    let summary: string;
    if (input.action === "mail.send") {
      const card = cards.get(input.token);
      if (!card || card.binding !== binding || card.messageId !== messageId || mailButton.exec(data)?.[1] !== input.token)
        return reply(staleMail);
      cards.delete(input.token);
      const mail = checkedMail(db, card);
      if (!mail) return reply(staleMail);
      target = { action: input.action, ...card };
      summary = `🔐 邮件发送授权\n${preview(mail.draft)}\n\n验证成功后只发送这封邮件。`;
    } else {
      const shown = installs.get(messageId);
      if (!shown || shown.until <= Date.now() || shown.data !== data ||
          data !== "app:app_builder.install:@" + input.code || !/^[a-f0-9]{12}$/.test(input.code) ||
          !input.digest || !input.risks.length) return reply("请使用安装卡片上的按钮。");
      if ([...pending.values()].some(c => c.target.action === "apps.install" && c.target.code === input.code && c.until > Date.now()))
        return reply("请回复已有的专用验证提示。");
      target = input;
      summary = `🔐 安装授权\n要装 ${input.name}，它有这些有风险的写法\n${input.risks.map(risk => "· " + risk).join("\n")}`;
    }
    const text = summary + (target.action === "mail.send" ? "\n预览后 2 分钟内有效。" : "\n5 分钟内有效。") + "\n请用 Telegram 的「回复」功能回复这条消息，输入验证器中的 6 位数字。普通聊天不能授权。";
    if (text.length > 4000) return reply("内容过长，不能完整显示。未执行。");
    const until = target.action === "mail.send" ? target.until : Date.now() + 300000;
    const id = randomUUID();
    const challenge = { id, app, target, signal, binding, until, event: key, source: messageId };
    audit(challenge, "requested");
    pending.set(id, challenge);
    return reply(JSON.stringify({ text, reply_markup: { inline_keyboard: [[{
      text: target.action === "mail.send" ? "取消发送" : "取消安装", callback_data: "auth:cancel:" + id,
    }]] } }), "rich");
  }

  function cancel(input: IncomingCallback) {
    const later = input.data === "app:app_builder.install:later";
    if (!later && !input.data.startsWith("auth:cancel:")) return;
    if (!input.manager || input.binding !== manager) return { ...reply("无权授权。"), managed: false };
    for (const c of pending.values()) {
      if (c.binding !== input.binding) continue;
      if (later ? c.target.action !== "apps.install" || c.source !== input.messageId : c.messageId !== input.messageId || input.data !== "auth:cancel:" + c.id) continue;
      pending.delete(c.id);
      audit(c, "cancelled");
      if (!later) return reply(c.target.action === "mail.send" ? "已取消发送，草稿已保留。" : "已取消安装。");
    }
    if (!later) return reply(expired);
  }

  function answer(input: Incoming, defer: Deferred, redact: () => void) {
    const challenge = input.replyTo && [...pending.values()].find(c => c.binding === input.binding && c.messageId === input.replyTo);
    if (!challenge && !looksLikeCode(input.text)) return;
    if (challenge || /^[0-9\s-]+$/.test(input.text.normalize("NFKC")) || /验证码|动态码|动态密码|\b(?:totp|otp)\b/i.test(input.text)) redact();
    if (!input.manager || input.binding !== manager || !challenge) {
      return { ...reply(input.replyTo ? expired : "未执行。请仅在专用验证提示上使用「回复」输入动态码。"), managed: input.manager };
    }
    const c = challenge;
    const { target } = c;
    const mail = target.action === "mail.send";
    const denied = mail ? "邮件未发送。请重新查看草稿。" : "未安装。请重新点击安装按钮。";
    pending.delete(c.id);
    const fail = (outcome: string, text: string) => {
      audit(c, outcome);
      return reply(text + denied);
    };
    if (c.signal.aborted || c.until <= Date.now()) return fail("expired", "授权已过期。");
    if (/^(?:取消|\/cancel)$/.test(input.text)) return fail("cancelled", "已取消授权。");
    if (mail && !checkedMail(db, target)) return fail("changed", "草稿或权限已失效。");
    let wrong;
    try {
      wrong = redeem(input.text.replace(/\s/g, ""));
    } catch {
      return fail("unavailable", "平台授权服务不可用。");
    }
    if (wrong) {
      if (!mail && wrong.again) {
        pending.set(c.id, c);
        audit(c, "wrong");
        return reply(wrong.reason + "请继续回复原验证提示。");
      }
      return fail("denied", wrong.reason);
    }
    if (c.until <= Date.now()) return fail("expired", "授权已过期。");
    audit(c, "approved");
    if (mail) {
      defer(async signal => {
        const result = await finishMail(db, target, c.id, AbortSignal.any([signal, c.signal]));
        audit(c, result.outcome);
        return result.text;
      });
      return reply("", "deferred");
    }
    const text = JSON.stringify({ undo: false, code: target.code, digest: target.digest, approved: target.risks });
    const job = enqueue(db, c.app, { kind: "install", text });
    return reply(`好，任务 #${job}，正在装 ${target.name}。好了告诉你。`);
  }
  function expire(notify: (id: string, text: string) => void) {
    for (const [id, shown] of installs) if (shown.until <= Date.now()) installs.delete(id);
    for (const [id, card] of cards) if (card.until <= Date.now()) cards.delete(id);
    for (const c of pending.values()) {
      if (c.signal.aborted || c.until <= Date.now()) {
        audit(c, "expired");
        pending.delete(c.id);
        if (!c.signal.aborted && c.messageId) notify(c.id, c.target.action === "mail.send"
          ? "授权已过期，邮件未发送。请重新查看草稿并申请授权。" : "安装授权已过期。请重新查看安装卡片。");
      }
    }
  }
  return { scope, connect, recordDeliveredCard, begin, cancel, answer, expire };
}

export function looksLikeCode(text: string) {
  return /(?:^|\D)\d(?:[\s-]*\d){5}(?!\d)/.test(text.normalize("NFKC"));
}
