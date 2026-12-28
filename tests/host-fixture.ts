import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as entry from "../extensions/main.ts";
import { piNotice } from "../runtime/commands.ts";

/** 本机的 Pi 比测试过的新时，每次启动都有这条提醒，和其他测试无关。 */
export const isPiNotice = (text: string) => text === piNotice();

/** 主模型的一次回复。`tool` 为工具名和参数。 */
export type Reply = string | { tool: string; args: object; id?: string } | { hang: true };
type ModelRequest = { messages: { role: string; content: unknown }[]; tools?: { function: { name: string } }[] };

const model = {
  id: "stub",
  name: "stub",
  provider: "stub",
  api: "openai-completions",
  baseUrl: "http://model.invalid/v1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 100000,
  maxTokens: 1000,
};

function stream(reply: Exclude<Reply, { hang: true }>) {
  const chunk = (delta: object, finish: string | null) =>
    `data: ${JSON.stringify({ id: "r", object: "chat.completion.chunk", created: 1, model: "stub", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  const body =
    typeof reply === "string"
      ? chunk({ role: "assistant", content: reply }, null) + chunk({}, "stop")
      : chunk(
          {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: reply.id ?? "call",
                type: "function",
                function: { name: reply.tool, arguments: JSON.stringify(reply.args) },
              },
            ],
          },
          null,
        ) + chunk({}, "tool_calls");
  return new Response(body + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}

/** `manifest` 省略的项按 `allow`、版本 1 和终端渠道补齐，写成 null 则不放 app.json。 */
export type FixtureApp = { allow: string[]; source: string; manifest?: Record<string, unknown> | null };

/** 最早一项未读结果的任务号，写成打开它的二级命令。 */
export function nextMail(db: DatabaseSync) {
  const mail = db.prepare("SELECT job_id FROM outbox WHERE status='unread' ORDER BY id").get();
  assert.ok(mail, "没有未读结果");
  return "outbox " + mail.job_id;
}

/** 在当前目录装上一个应用。 */
export function installApp(root: string, id: string, { allow, source, manifest = {} }: FixtureApp) {
  const file = join(root, "apps/installed.json");
  const list = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify([...list, { id, enabled: true, allow }]));
  mkdirSync(join(root, "apps", id));
  writeFileSync(join(root, "apps", id, "index.ts"), source);
  if (!manifest) return;
  const defaults = { id, name: id[0].toUpperCase() + id.slice(1), version: 1, capabilities: allow, channels: ["tui"] };
  writeFileSync(join(root, "apps", id, "app.json"), JSON.stringify({ ...defaults, ...manifest }));
}

/**
 * 从扩展入口启动完整宿主。终端命令、本机网页、Telegram 和子智能体进程都走真实路径，
 * 只替换网络另一端：主模型与 Telegram 由内存应答，`pi` 命令换成 fixtures/pi.mjs。
 * 传入 `apps` 时把代码复制到临时目录，再装上这些应用，宿主代码不改。
 */
export function workspace(
  t: TestContext,
  env: NodeJS.ProcessEnv = {},
  apps?: Record<string, FixtureApp>,
) {
  const cwd = process.cwd();
  const previous = process.env;
  const dir = mkdtempSync(join(tmpdir(), "aoa-host-entry-"));
  const script = resolve("apps/words/tests/fixtures/pi.mjs");
  if (apps) {
    for (const name of ["runtime", "extensions", "core", "services", "channels", "apps", "just", "package.json"])
      cpSync(name, join(dir, name), { recursive: true });
    // 随仓库的扩展工具清单另有测试，这里只看应用的工具。
    rmSync(join(dir, "core/tools"), { recursive: true, force: true });
    mkdirSync(join(dir, "context"));
    cpSync("context/identity.example.md", join(dir, "context/identity.example.md"));
    symlinkSync(resolve("node_modules"), join(dir, "node_modules"));
    for (const [id, app] of Object.entries(apps)) installApp(dir, id, app);
  } else for (const name of ["core/models", "core/prompts", "apps/words/models", "apps/words/prompts", "apps/words/skills", "apps/words/tools"])
    cpSync(name, join(dir, name), { recursive: true });
  writeFileSync(join(dir, "pi"), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o700 });
  process.chdir(dir);
  mkdirSync("agent");
  const selectedModel = { ...model, input: [...model.input] };
  const { baseUrl, api, provider, ...spec } = selectedModel;
  writeFileSync(
    "agent/models.json",
    JSON.stringify({ providers: { [provider]: { baseUrl, api, apiKey: "stub", models: [spec] } } }),
  );
  mkdirSync("context/apps/words", { recursive: true });
  writeFileSync("context/apps/words/words.txt", "apple: 苹果\nwalk: 步行");
  process.env = {
    ...previous,
    AOA_WEB: "on",
    AOA_IDENTITY: "create",
    AOA_UNIT: "day",
    AOA_WORDS: "on",
    AOA_NEWS: "off",
    AOA_NEWS_TTS: "off",
    AOA_TELEGRAM: "off",
    AOA_DAILY_NEW: "2",
    PI_CODING_AGENT_DIR: resolve("agent"),
    PI_OFFLINE: "1",
    PATH: dir,
    ...env,
  };
  for (const name of ["AOA_CHANNELS", "AOA_NEWS_CHANNELS", "AOA_NEWS_TELEGRAM", "AOA_TELEGRAM_CHAT"])
    if (!(name in env)) delete process.env[name];

  const requests: ModelRequest[] = [];
  const replies: Reply[] = [];
  const updates: { update_id: number }[] = [];
  const sent: string[] = [];
  /** 发出的按钮，新的在后。 */
  const buttonIds = new Map<string, number>();
  const buttons: { text: string; callback_data?: string }[] = [];
  /** 每次同步的 Telegram 命令菜单。 */
  const menus: string[][] = [];
  /** 主模型怎样回答 Telegram 意图判断。不设时判断失败，消息当作聊天。 */
  const classify: { reply?: (prompt: string) => string } = {};
  let limited = 0;
  let polls = 0;
  const real = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith(model.baseUrl)) {
      requests.push(JSON.parse(String(init!.body)));
      const reply = replies.shift();
      assert.ok(reply, "主模型收到计划外的请求");
      if (typeof reply === "object" && "hang" in reply)
        return new Promise<Response>((_, reject) => {
          init!.signal!.addEventListener("abort", () => reject(new DOMException("已取消", "AbortError")));
        });
      return stream(reply);
    }
    if (url.startsWith("https://api.telegram.org/")) {
      const body = JSON.parse(String(init!.body));
      if (url.endsWith("/getUpdates")) polls++;
      if (url.endsWith("/setMyCommands")) menus.push(body.commands.map((item: { command: string }) => item.command));
      if (url.endsWith("/getUpdates"))
        return Response.json({ ok: true, result: updates.filter((u) => u.update_id >= body.offset) });
      if (url.endsWith("/sendMessage")) {
        if (limited-- > 0) return Response.json({ ok: false, error_code: 429, parameters: { retry_after: 60 } });
        sent.push(body.text);
        for (const button of body.reply_markup?.inline_keyboard.flat() ?? []) {
          buttons.push(button);
          if (button.callback_data) buttonIds.set(button.callback_data, sent.length);
        }
        return Response.json({ ok: true, result: { message_id: sent.length } });
      }
      return Response.json({ ok: true, result: true });
    }
    if (!/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(url)) assert.fail("不应联网 " + url);
    return real(input, init);
  });
  t.mock.timers.enable({ apis: ["setInterval"] });

  const log: string[] = [];
  const notices: string[] = [];
  const editor = { text: "" };
  const theme = { appearance: "dark", style: (text: string) => text, bold: (text: string) => text };
  let renderer: (entry: { data: unknown }, state: object, look: typeof theme) => { render(width: number): string[] };
  let stop: (() => Promise<void>) | undefined;
  let reader: DatabaseSync | undefined;
  t.after(async () => {
    await stop?.();
    reader?.close();
    process.chdir(cwd);
    process.env = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  const tick = (ms = 1000) => t.mock.timers.tick(ms);

  /** `doubles` 按应用标识换掉外部服务。 */
  async function boot(doubles: Record<string, unknown> = {}) {
    const hooks = new Map<string, (event: unknown, ctx?: unknown) => unknown>();
    type Spec = { handler(args: string): Promise<void>; getArgumentCompletions?(prefix: string): unknown };
    const commands = new Map<string, Spec>();
    let opened: URL | undefined;
    const pi = {
      on: (name: string, run: (event: unknown) => unknown) => hooks.set(name, run),
      registerCommand: (name: string, spec: Spec) => commands.set(name, spec),
      registerEntryRenderer(_: string, view: typeof renderer) {
        renderer = view;
      },
      registerMessageRenderer() {},
      appendEntry: (_: string, entry: unknown) => log.push(JSON.stringify(entry)),
      getThinkingLevel: () => "off",
      getSessionName: () => "test",
      setSessionName() {},
    };
    const { mountHost }: typeof entry = apps
      ? await import(pathToFileURL(resolve("extensions/main.ts")).href)
      : entry;
    await mountHost(pi as unknown as ExtensionAPI, {
      doubles,
      async launch(url: string) {
        opened = new URL(url);
      },
    });
    let closing: Promise<void> | undefined;
    const close = () => (closing ??= Promise.resolve(hooks.get("session_shutdown")!({ reason: "quit" })) as Promise<void>);
    stop = close;
    let down = false;
    await hooks.get("session_start")!(
      {},
      {
        mode: "tui",
        isIdle: () => true,
        model: selectedModel,
        modelRegistry: {
          getAvailable: () => [model],
          streamSimple(_: unknown, context: { messages: { content: unknown }[] }) {
            assert.ok(classify.reply, "没有准备意图判断的回答");
            const text = classify.reply(String(context.messages.at(-1)!.content));
            return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text }] }) };
          },
        },
        shutdown() {
          down = true;
        },
        ui: {
          setWidget() {},
          setHeader() {},
          setFooter() {},
          setEditorComponent() {},
          setEditorText() {},
          onTerminalInput() {},
          getEditorText: () => editor.text,
          notify: (text: string) => void (isPiNotice(text) || notices.push(text)),
        },
      },
    );
    if (!down) reader ??= new DatabaseSync("context/memory.db");
    return {
      down: () => down,
      close,
      commands,
      complete: (name: string, prefix: string) => commands.get("aoa:" + name)!.getArgumentCompletions?.(prefix) ?? null,
      input: (text: string, images?: ImageContent[]) => hooks.get("input")!({ text, images, source: "interactive" }),
      /** 运行命令，返回它新显示的内容。 */
      async command(name: string, args = "") {
        const from = log.length;
        const command = commands.get("aoa:" + name);
        assert.ok(command, "没有命令 " + name);
        await command.handler(args);
        return log.slice(from).join("\n");
      },
      async browser(app: string) {
        opened = undefined;
        await commands.get("aoa:" + app)!.handler("open");
        assert.ok(opened, log.at(-1));
        const url: URL = opened;
        const headers = { origin: url.origin, "content-type": "application/json", cookie: "" };
        const post = (path: string, body: unknown) =>
          fetch(new URL(path, url), { method: "POST", headers, body: JSON.stringify(body) });
        const session = await post("session", { ticket: url.hash.slice(1) });
        headers.cookie = session.headers.get("set-cookie")!.split(";")[0];
        return {
          state: async () => (await (await fetch(new URL("state", url), { headers })).json()).state,
          async act(action: string, objectId: string | number, args: object, requestId: string, status = 200) {
            const response = await post("action", { app, action, objectId: String(objectId), args, requestId });
            const result = await response.json();
            assert.equal(response.status, status, JSON.stringify(result));
            return String(result.message);
          },
        };
      },
    };
  }
  return {
    boot,
    model: selectedModel,
    log,
    notices,
    editor,
    requests,
    replies,
    classify,
    sent,
    buttons,
    menus,
    /** 让接下来几次发送被 Telegram 限流。 */
    limit(times: number) {
      limited = times;
    },
    tick,
    get db() {
      return reader!;
    },
    count: (from: string) => Number(reader!.prepare("SELECT count(*) n FROM " + from).get()!.n),
    /** 管理私聊发来一条消息。相同编号就是重放。 */
    telegram(update_id: number, text: string, replyTo?: number) {
      updates.push({
        update_id,
        message: { message_id: update_id, text, ...(replyTo && { reply_to_message: { message_id: replyTo } }), chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false } },
      } as { update_id: number });
    },
    /** 在管理私聊里点一个按钮。 */
    press(update_id: number, data: string, messageId = buttonIds.get(data) ?? update_id) {
      const message = { message_id: messageId, chat: { id: 7, type: "private" } };
      updates.push({ update_id, callback_query: { id: "press" + update_id, data, from: { id: 7, is_bot: false }, message } } as { update_id: number });
    },
    updates,
    /** 已向 Telegram 取过几次消息。 */
    polled: () => polls,
    /** 按正式的渲染器画出一条显示内容。 */
    render: (data: unknown, width: number) =>
      renderer({ data }, {}, theme).render(width).map((line) => line.trim()).filter(Boolean),
    /** 反复推进轮询，直到条件成立。 */
    async until(check: () => void, limit = 400) {
      for (let i = 0; ; i++) {
        tick();
        await delay(15);
        try {
          check();
          return;
        } catch (error) {
          if (i >= limit) throw error;
        }
      }
    },
  };
}
