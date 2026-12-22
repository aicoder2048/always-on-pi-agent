import type { Notices } from "../database/notices.ts";
import type { Incoming } from "../../../channels/telegram/config.ts";
import { parseRule } from "../recurrence.ts";

export type Hooks = {
  command(name: "news" | "interest" | "timer", args: string, requestId: string, binding?: string): string;
  canNotify(job: number): boolean;
  origin(): string | undefined;
  audioPending(reportId: number): boolean;
  sitePending?(): boolean;
  siteError?(): string;
};

export function accept(store: Notices, hooks: Hooks, { binding, manager, key, text }: Incoming) {
  const match = /^\/(news|interest|timer|reports|status)(?: +(.+))?$/.exec(text);
  if (!match) return;
  const [, name, raw = ""] = match;
  const args = raw.trim();

  const brief = name === "news" && (!args || /^\d+$/.test(args));
  const managed = name !== "news" || brief;
  if (managed && !manager) return;
  let reply: string;
  let job: number | null = null;
  if (name === "news") {
    // 统一 /news 子命令（仅管理者）：interests / timers / reports / latest / status
    const sub = /^(interests|timers|reports|latest|status)(?:\s+(.*))?$/i.exec(args);
    if (sub) {
      if (!manager) return;
      const subName = sub[1].toLowerCase();
      const subArgs = (sub[2] ?? "").trim();
      if (subName === "interests") {
        if (subArgs && !/^(?:list(?: [1-9]\d*)?|help|add .+|(?:pause|resume|remove) 0*[1-9]\d*)$/.test(subArgs))
          return;
        return { managed: true, job: null, kind: "reply", body: hooks.command("interest", subArgs, key) };
      }
      if (subName === "timers") {
        if (
          subArgs &&
          !/^(?:list(?: [1-9]\d*)?|help|(?:pause|resume|remove|cancel)(?: 0*[1-9]\d*)?)$/.test(subArgs) &&
          !parseRule(subArgs.replace(/^G[1-9]\d* +/i, ""))
        )
          return;
        return { managed: true, job: null, kind: "reply", body: hooks.command("timer", subArgs, key, binding) };
      }
      if (subArgs) return;
      if (subName === "reports") return { managed: true, job: null, kind: "index", body: "" };
      if (subName === "latest") return { managed: true, job: null, kind: "latest", body: "" };
      const counts = store.counts();
      return {
        managed: true,
        job: null,
        kind: "reply",
        body: `News 共 ${counts.total} 项，待完成 ${counts.pending} 项。\n${hooks.command("timer", "list", key, binding)}`,
      };
    }
    // 远程输入只进入一次委托。明确保留本地管理命令，避免意外拿它们做公开检索。
    if (/^(?:open|reports|grant|revoke|suggestions|follow|resolve|export|show|stop|help|status)(?:\s|$)/i.test(args))
      return;
    const topic = args.replace(/^topic\s+/i, "");
    if (topic.length > 256 || topic.startsWith("/") || (!brief && !/[\p{L}\p{N}]/u.test(topic))) return;
    hooks.command("news", brief ? args : "topic " + topic, key);
    const run = store.request(key);
    if (run) {
      job = Number(run.job_id);
      reply = brief
        ? `✅ 已收到简报请求 #${job}\n⭐ 兴趣：${run.topic}\n⏳ 正在选题……`
        : `✅ 已收到调研请求 #${job}\n📋 主题：${run.topic}\n⏳ 正在调研中……`;
    } else reply = "🚫 调研请求未入队，请检查兴趣编号或本地 News 状态。";
  } else if (name === "interest") {
    if (args && !/^(?:list(?: [1-9]\d*)?|help|add .+|(?:pause|resume|remove) 0*[1-9]\d*)$/.test(args)) return;
    reply = hooks.command("interest", args, key);
  } else if (name === "timer") {
    if (
      args &&
      !/^(?:list(?: [1-9]\d*)?|help|(?:pause|resume|remove|cancel)(?: 0*[1-9]\d*)?)$/.test(args) &&
      !parseRule(args.replace(/^G[1-9]\d* +/i, ""))
    )
      return;
    reply = hooks.command("timer", args, key, binding);
  } else {
    if (args) return;
    const counts = store.counts();
    reply =
      name === "reports"
        ? ""
        : `News 共 ${counts.total} 项，待完成 ${counts.pending} 项。\n${hooks.command("timer", "list", key, binding)}`;
  }
  return { managed, job, kind: name === "reports" ? "index" : "reply", body: reply };
}
