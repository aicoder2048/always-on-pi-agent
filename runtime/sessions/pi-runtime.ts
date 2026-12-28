import { lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { contentText, type Api, type Model } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  CURRENT_SESSION_VERSION,
  DefaultResourceLoader,
  getAgentDir,
  SessionManager,
  SettingsManager,
  type FileEntry,
  type ModelRuntime,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Attempt, FileRef, History, Reply, Run, Runtime } from "./types.ts";

import { unsupported } from "./types.ts";
import type { Call, Request } from "../calls.ts";

export type PiOptions = {
  onRequest?(attempt: Attempt, context: number[], request: Request): Call;
  now?: () => number;
  cwd: string;
  modelRuntime?: ModelRuntime;
  configure(attempt: Attempt, hasImages: boolean): {
    model: Model<Api>;
    thinkingLevel: ThinkingLevel;
    systemPrompt: string;
    tools: ToolDefinition[];
    /** 另外加载的 Pi 扩展，和其中准许使用的工具。 */
    extensions?: { paths: string[]; names: string[] };
  };
};

function directory(root: string) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!lstatSync(root).isDirectory()) throw new Error("会话目录不能是符号链接。");
  return realpathSync(root);
}

function sessionPath(dir: string, file: FileRef) {
  if (!/^[a-zA-Z0-9_-]+\.jsonl$/.test(file.relativePath)) throw new Error("会话路径无效。");
  const path = join(dir, file.relativePath);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || dirname(realpathSync(path)) !== dir))
    throw new Error("会话文件不能是链接。");
  return stat && path;
}

function attemptOf(data: unknown): Attempt {
  const attempt = data as Attempt;
  if (
    !Number.isSafeInteger(attempt.sessionId) ||
    !Number.isSafeInteger(attempt.eventId) ||
    typeof attempt.runId !== "string" ||
    !attempt.runId
  )
    throw new Error("会话运行标记无效。");
  return attempt;
}

const TIME_PREFIX = /^\[现在 \d{4}-\d{2}-\d{2} [^\]]+\]\r?\n/;
const STOP_NOTICE_LINE =
  "[系统提示：上一条请求已被用户停止。除非用户这次重新提起（如说「继续」「接着讲」），否则不要继续执行上一条请求，只回应这次的新消息。]";
const STOP_NOTICE_PREFIX = /^\[系统提示：上一条请求已被用户停止。[^\]]+\]\r?\n/;
const WEEKDAYS = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];

function stripInternalPrefixes(rawText: string): string {
  let text = rawText;
  while (true) {
    const next = text.replace(TIME_PREFIX, "").replace(STOP_NOTICE_PREFIX, "");
    if (next === text) return text;
    text = next;
  }
}

function formatCurrentTime(ms: number): string {
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  const year = date.getFullYear();
  const month = pad(date.getMonth() + 1);
  const day = pad(date.getDate());
  const weekday = WEEKDAYS[date.getDay()];
  const hour = pad(date.getHours());
  const minute = pad(date.getMinutes());
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return `[现在 ${year}-${month}-${day} ${weekday} ${hour}:${minute} ${tz}]`;
}

// Pi 的宽松读取会跳过坏行。恢复前逐行核对原始条目，压缩过的上下文也要去重。
function history(path: string, cwd: string, file: FileRef, sessionId?: number): History {
  const raw = readFileSync(path, "utf8");
  if (!raw.endsWith("\n")) throw new Error("会话文件不完整。");
  const [header, ...entries]: FileEntry[] = raw
    .slice(0, -1)
    .split("\n")
    .map((line) => JSON.parse(line));
  if (
    header.type !== "session" ||
    header.version !== CURRENT_SESSION_VERSION ||
    header.id !== file.piId ||
    header.cwd !== cwd ||
    !entries.length
  )
    throw new Error("会话文件头与登记信息不符。");

  const result: History = { applied: [], completed: [], preview: [], toolUsedRuns: [] };
  const toolUsedRuns = new Set<string>();
  const ids = new Set<string>();
  let current: Attempt | undefined;
  let answer: Reply | undefined;
  for (const entry of entries) {
    if (
      entry.type === "session" ||
      typeof entry.id !== "string" ||
      !entry.id ||
      ids.has(entry.id) ||
      (entry.parentId !== null && !ids.has(entry.parentId))
    )
      throw new Error("会话记录链不完整。");
    ids.add(entry.id);
    if (entry.type === "custom_message" && entry.customType === "sm_context") {
      const { eventId } = entry.details as { eventId: number };
      if (!Number.isSafeInteger(eventId)) throw new Error("上下文标记无效。");
      result.applied.push(eventId);
      result.preview.push({ eventId, role: "context", text: contentText(entry.content) });
    } else if (entry.type === "custom" && entry.customType === "sm_start") {
      current = attemptOf(entry.data);
      sessionId ??= current.sessionId;
      if (current.sessionId !== sessionId) throw new Error("运行标记不属于当前会话。");
      answer = undefined;
    } else if (entry.type === "message" && current) {
      const message = entry.message;
      if (
        message.role === "toolResult" ||
        (message.role === "assistant" &&
          Array.isArray(message.content) &&
          message.content.some((part) => part && typeof part === "object" && "type" in part && part.type === "toolCall"))
      ) {
        toolUsedRuns.add(current.runId);
      }
      if (message.role !== "user" && message.role !== "assistant") continue;
      const rawText = contentText(message.content);
      const text = message.role === "user" ? stripInternalPrefixes(rawText) : rawText;
      if (text) result.preview.push({ eventId: current.eventId, role: message.role, text });
      if (message.role === "assistant" && message.stopReason === "stop") answer = { entryId: entry.id, text };
    } else if (entry.type === "custom" && entry.customType === "sm_complete") {
      const marker = attemptOf(entry.data);
      if (
        !current ||
        marker.eventId !== current.eventId ||
        marker.sessionId !== current.sessionId ||
        marker.runId !== current.runId ||
        !answer ||
        answer.entryId !== (entry.data as Reply).entryId
      )
        throw new Error("会话完成标记与回复不符。");
      result.completed.push({ ...current, ...answer });
      current = undefined;
    }
  }
  result.toolUsedRuns = [...toolUsedRuns];
  return result;
}

function interrupted(message: string, cause?: unknown) {
  const error = new Error(message, { cause });
  error.name = "InterruptedError";
  return error;
}

function isUserSource(source?: string) {
  return !source || source === "user" || source === "remote";
}

function formatRunText(req: Run): string {
  const messages = req.messages;
  if (!messages || messages.length === 0) return req.text;
  if (messages.length === 1) {
    const [msg] = messages;
    if (isUserSource(msg.source)) return req.text;
    return `[来源: ${msg.source}]\n${msg.text}`;
  }
  return messages
    .map((msg, i) => {
      const tag = isUserSource(msg.source) ? "" : ` [${msg.source}]`;
      return `${i + 1}.${tag} ${msg.text}`;
    })
    .join("\n");
}

export function createPiRuntime(options: PiOptions): Runtime {
  const cwd = resolve(options.cwd);

  function inspect(root: string, file: FileRef, sessionId?: number) {
    const path = sessionPath(directory(root), file);
    return path ? history(path, cwd, file, sessionId) : undefined;
  }

  async function run(req: Run) {
    const startedAt = (options.now ?? Date.now)();
    const { sessionId, eventId, runId, signal } = req;
    const attempt = { sessionId, eventId, runId };
    signal.throwIfAborted();
    const { model, thinkingLevel, systemPrompt, tools, extensions } = options.configure(attempt, !!req.images?.length);
    if (req.images?.length && !model.input.includes("image")) throw new Error(unsupported);
    const settingsManager = SettingsManager.inMemory();
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir: getAgentDir(),
      settingsManager,
      noExtensions: true,
      additionalExtensionPaths: extensions?.paths ?? [],
      disabledBuiltinExtensions: ["mcp"],
      noSkills: true,
      noPromptTemplates: true,
      noContextFiles: true,
      noThemes: true,
      systemPrompt: "",
      systemPromptOverride: () => systemPrompt,
      appendSystemPrompt: [],
    });
    await resourceLoader.reload();
    const [broken] = resourceLoader.getExtensions().errors;
    if (broken) throw new Error(`扩展 ${broken.path} 加载失败，${broken.error}`);
    signal.throwIfAborted();

    const dir = directory(req.root);
    const previous = req.file && inspect(dir, req.file, sessionId);
    if (req.file && !previous) throw new Error("已登记的会话文件不存在。");
    const sessionManager = req.file
      ? SessionManager.open(join(dir, req.file.relativePath), dir)
      : SessionManager.create(cwd, dir);
    const path = sessionManager.getSessionFile();
    if (!path || dirname(path) !== dir) throw new Error("Pi 会话路径无效。");
    const file = { piId: sessionManager.getSessionId(), relativePath: basename(path) };
    if (req.file) {
      if (file.piId !== req.file.piId) throw new Error("Pi 会话编号不符。");
    } else {
      if (sessionPath(dir, file)) throw new Error("Pi 会话文件已存在。");
      req.reserve(file);
    }
    const names = [...tools.map((tool) => tool.name), ...(extensions?.names ?? [])];
    const { session } = await createAgentSession({
      cwd,
      model,
      modelRuntime: options.modelRuntime,
      thinkingLevel,
      settingsManager,
      sessionManager,
      resourceLoader,
      tools: names,
      customTools: tools,
    });
    let stopping: Promise<void> | undefined;
    const abort = () => {
      stopping = session.abort();
    };
    signal.addEventListener("abort", abort, { once: true });
    let usedTool = false;
    let call: Call | undefined;
    const unsubscribe = session.subscribe((event) => {
      if (event.type === "tool_execution_start") {
        usedTool = true;
        call?.tool(event.toolName, "发起");
      }
      if (event.type === "tool_execution_end") call?.tool(event.toolName, event.isError ? "失败" : "成功");
      if (
        !signal.aborted &&
        event.type === "message_update" &&
        event.assistantMessageEvent.type === "text_delta"
      )
        req.delta(event.assistantMessageEvent.delta);
    });
    try {
      if (extensions) await session.bindExtensions({});
      signal.throwIfAborted();
      const active = session.getActiveToolNames();
      if (active.length !== names.length || active.some((name) => !names.includes(name)))
        throw new Error("Pi 实际工具与会话授权不符。");
      const applied = new Set(previous?.applied);
      for (const { eventId, text } of req.context) {
        if (applied.has(eventId)) continue;
        await session.sendCustomMessage(
          { customType: "sm_context", content: text, details: { eventId }, display: false },
          { triggerTurn: false },
        );
        applied.add(eventId);
      }
      signal.throwIfAborted();
      sessionManager.appendCustomEntry("sm_start", attempt);
      const start = sessionManager.getEntryCount();
      try {
        const timeLine = formatCurrentTime(startedAt);
        const body = formatRunText(req);
        const userText = req.stoppedNotice
          ? `${timeLine}\n${STOP_NOTICE_LINE}\n${body}`
          : `${timeLine}\n${body}`;
        const prompt = req.context.length
          ? [
              ...req.context.map((item) => `[注入上下文 #${item.eventId}]\n${item.text}`),
              `[用户输入]\n${userText}`,
            ].join("\n\n")
          : userText;
        call = options.onRequest?.(
          attempt,
          req.context.map((item) => item.eventId),
          {
            model: `${model.provider}/${model.id}:${thinkingLevel}`,
            systemPrompt,
            prompt,
            tools: active,
          },
        );
        await session.prompt(userText, { expandPromptTemplates: false, images: req.images });
      } catch (error) {
        if (sessionManager.getEntryCount() > start)
          throw interrupted("回复过程中断，请检查已保存的消息。", error);
        if (req.images?.length) throw new Error("无法发送图片，请检查模型配置后重试。");
        throw error;
      }
      signal.throwIfAborted();
      const last = sessionManager
        .getEntries()
        .slice(start)
        .findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
      if (last?.type !== "message" || last.message.role !== "assistant")
        throw interrupted("未找到本次回复。");
      const message = last.message;
      if (message.stopReason === "aborted") throw interrupted("本次回复已取消。");
      if (message.stopReason !== "stop")
        throw new Error(req.images?.length ? "模型未能处理图片，请检查模型和图片大小。" : message.errorMessage || `回复未完成（${message.stopReason}）。`);
      const text = contentText(message.content);
      if (!text.trim()) throw new Error("模型未返回可显示的回复。");
      try {
        sessionManager.appendCustomEntry("sm_complete", { ...attempt, entryId: last.id });
      } catch (error) {
        throw interrupted("无法保存完成标记。", error);
      }
      call?.finish("已返回");
      return { entryId: last.id, text };
    } catch (error) {
      call?.finish(signal.aborted ? "已中止" : "失败");
      if (usedTool) throw interrupted("已调用工具，请先检查运行结果。", error);
      throw error;
    } finally {
      signal.removeEventListener("abort", abort);
      unsubscribe();
      try {
        await stopping;
        // dispose 不通知扩展。这里说一声，让它停下后台请求。
        if (extensions) await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      } finally {
        session.dispose();
      }
    }
  }
  return { inspect, run };
}
