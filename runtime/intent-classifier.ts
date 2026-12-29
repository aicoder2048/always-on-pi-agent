import type { DatabaseSync } from "node:sqlite";
import { contentText } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { startCall } from "./calls.ts";
import { buildClassifierPrompt, parseClassifierResponse, type IntentClassifier } from "./telegram-router.ts";

/** 用主模型判断一条消息想执行哪个命令。只问一次，不带工具和历史。做不成时一律当作聊天。`web` 是手机聊天能不能上网。 */
export function createIntentClassifier(
  db: DatabaseSync,
  current: () => Pick<ExtensionContext, "model" | "modelRegistry">,
  web = false,
): IntentClassifier {
  return async ({ text, actions, signal }) => {
    let call: ReturnType<typeof startCall> | undefined;
    try {
      const { model, modelRegistry } = current();
      if (!model) return { kind: "chat" };
      const prompt = buildClassifierPrompt({ text, actions, web });
      call = startCall(
        db,
        { role: "classifier", reference: "telegram", context: "Telegram 意图判断 · 单条消息" },
        // 不开思考，否则容易超过 15 秒。
        { model: `${model.provider}/${model.id}:off`, systemPrompt: "", prompt, tools: [] },
      );
      signal.throwIfAborted();
      const stopped = new Promise<never>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      );
      // 请求没发出去就报错时，没人等它，别让它变成未处理的错误。
      stopped.catch(() => {});
      const answer = modelRegistry
        .streamSimple(
          model,
          { messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
          { signal, transport: "sse", maxRetries: 0, maxTokens: 1024, cacheRetention: "none", disableContinuation: true },
        )
        .result();
      // 刷新登录凭据等步骤不一定理会 signal，到时间就不再等。
      const reply = await Promise.race([answer, stopped]);
      if (reply.stopReason !== "stop") throw new Error(reply.errorMessage || reply.stopReason);
      call.finish("已返回");
      return parseClassifierResponse(contentText(reply.content));
    } catch {
      try {
        call?.finish(signal.aborted ? "已中止" : "失败");
      } catch {
        // 记录不上也要交给聊天。
      }
      return { kind: "chat" };
    }
  };
}
