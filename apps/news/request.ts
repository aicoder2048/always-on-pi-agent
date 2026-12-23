/** 这些词是内部命令，不当成主题，以免拿去公开检索。 */
const reserved =
  /^(?:open|reports|latest|interests|timers|grant|revoke|suggestions|follow|resolve|export|show|stop|help|status|add|remove|topic|调研)(?:\s|$)/i;

/**
 * 把写在 `news` 后面的内容换成内部命令，不能识别时返回 undefined。
 * 兴趣名字出简报，其他主题做调研，由数据库按名字判断。终端和 Telegram 共用。
 */
export function parseRequest(args: string): string | undefined {
  if (/^(?:add|remove)\s+\S/i.test(args)) return args;
  if (/^(?:简报|brief)$/i.test(args)) return "";
  const interest = /^兴趣\s*#?([1-9]\d{0,14})$/.exec(args);
  if (interest) return interest[1];
  const topic = parseTopic(args);
  if (topic) return topic === args ? args : "topic " + topic;
}

/** 只认调研主题。 */
export function parseTopic(args: string): string | undefined {
  const topic = args.replace(/^(?:topic|调研)\s+/i, "");
  if ((topic === args && reserved.test(args)) || topic.length > 256 || topic.startsWith("/")) return;
  if (/[\p{L}\p{N}]/u.test(topic) && !/^\d+$/.test(topic)) return topic;
}
