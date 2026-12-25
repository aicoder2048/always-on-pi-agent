import { imageSource, type TelegramFile } from "./images.ts";
import childProcess from "node:child_process";
import { Type } from "typebox";
import { Value } from "typebox/value";

const id = Type.String({ pattern: "^[1-9]\\d{0,15}$" });
const schema = Type.Object(
  {
    enabled: Type.Optional(Type.Boolean()),
    chat: Type.Optional(Type.Boolean()),
    chatIds: Type.Array(id, { minItems: 1, uniqueItems: true }),
    notify: Type.Optional(Type.Boolean()),
    interestChatId: Type.Optional(id),
    keychainBotId: Type.Optional(id),
    tailscaleReports: Type.Optional(
      Type.String({ pattern: "^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.){2}ts\\.net$" }),
    ),
  },
  { additionalProperties: false },
);

export function parseTelegram(value: unknown) {
  if (
    !Value.Check(schema, value) ||
    !value.chatIds.every((x) => Number.isSafeInteger(Number(x))) ||
    (value.interestChatId && !value.chatIds.includes(value.interestChatId))
  )
    throw new Error("Telegram 配置无效，请核对私聊白名单、管理账号和私有域名。");
  return {
    ...value,
    enabled: value.enabled ?? true,
    chat: value.chat ?? true,
    notify: value.notify ?? false,
  };
}

export type TelegramConfig = ReturnType<typeof parseTelegram>;

export function credential(id?: string) {
  let token;
  if (id) {
    try {
      token = childProcess
        .execFileSync(
          "/usr/bin/security",
          ["find-generic-password", "-s", "AlwaysOnAgent.Telegram", "-a", id, "-w"],
          { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10000 },
        )
        .trim();
    } catch {
      throw new Error("无法从 macOS 钥匙串读取 Telegram Token。");
    }
  } else token = process.env.TELEGRAM_BOT_TOKEN;
  const bot = token && /^([1-9]\d*):[\w-]+$/.exec(token)?.[1];
  if (!bot || (id && bot !== id)) throw new Error("Telegram Token 缺失、无效或与机器人编号不符。");
  return { bot, token: token! };
}

const positive = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const privateMessage = Type.Object({
  message_id: positive,
  reply_to_message: Type.Optional(Type.Object({ message_id: positive })),
  chat: Type.Object({ id: positive, type: Type.Literal("private") }),
  from: Type.Object({ id: positive, is_bot: Type.Literal(false) }),
  text: Type.Optional(Type.String({ maxLength: 4096 })),
  caption: Type.Optional(Type.String({ maxLength: 1024 })),
  photo: Type.Optional(Type.Unknown()),
  document: Type.Optional(Type.Unknown()),
});

export type Incoming = {
  chat: string;
  binding: string;
  key: string;
  manager: boolean;
  text: string;
  messageId?: number;
  replyTo?: number;
  image?: TelegramFile | null;
};

export function authenticate(
  config: TelegramConfig,
  bot: string,
  manager: string | undefined,
  message: unknown,
): Incoming | undefined {
  if (
    !Value.Check(privateMessage, message) ||
    message.chat.id !== message.from.id ||
    "via_bot" in message ||
    "edit_date" in message ||
    "forward_origin" in message
  )
    return;
  const chat = String(message.chat.id);
  const media = "photo" in message || "document" in message;
  if (media && (chat !== manager || message.text !== undefined)) return;
  const text = media ? message.caption ?? "" : message.text;
  if (text === undefined || !config.chatIds.includes(chat) || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)) return;
  const binding = `telegram:${bot}:${chat}`;
  return {
    chat,
    binding,
    key: `${binding}:${message.message_id}`,
    manager: manager === chat,
    text: text.trim(),
    ...(media && { image: imageSource(message) }),
    messageId: message.message_id,
    ...(message.reply_to_message && { replyTo: message.reply_to_message.message_id }),
  };
}

const privateCallback = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 128 }),
  from: Type.Object({ id: positive, is_bot: Type.Literal(false) }),
  message: Type.Object({
    message_id: positive,
    chat: Type.Object({ id: positive, type: Type.Literal("private") }),
  }),
  data: Type.String({ minLength: 1, maxLength: 64 }),
});

export function authenticateCallback(
  config: TelegramConfig,
  bot: string,
  manager: string | undefined,
  callbackQuery: unknown,
) {
  if (
    !Value.Check(privateCallback, callbackQuery) ||
    callbackQuery.message.chat.id !== callbackQuery.from.id ||
    "forward_origin" in callbackQuery.message ||
    "via_bot" in callbackQuery.message
  )
    return;
  const chat = String(callbackQuery.message.chat.id);
  if (
    !config.chatIds.includes(chat) ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(callbackQuery.data) ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(callbackQuery.id)
  )
    return;
  const binding = `telegram:${bot}:${chat}`;
  return {
    callbackId: callbackQuery.id,
    chat,
    binding,
    key: `${binding}:cb:${callbackQuery.id}`,
    manager: manager === chat,
    data: callbackQuery.data.trim(),
    messageId: callbackQuery.message.message_id,
  };
}

export type IncomingCallback = Omit<
  NonNullable<ReturnType<typeof authenticateCallback>>,
  "messageId"
> & { messageId?: number };
