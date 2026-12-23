import type { Notices } from "../database/notices.ts";
import type { Incoming } from "../../../runtime/app-api.ts";
import { parseRule } from "../recurrence.ts";
import { parseRequest, parseTopic } from "../request.ts";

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

  if (!manager && (name !== "news" || !args)) return;
  const managed = manager;
  let reply: string;
  let job: number | null = null;
  if (name === "news") {
    if (!args) return { managed: true, job: null, kind: "latest", body: "" };
    // 仅管理者可用的子命令。
    const sub = /^(interests|timers|reports|latest|open|status)(?:\s+(.*))?$/i.exec(args);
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
      if (subName !== "status") return { managed: true, job: null, kind: "latest", body: "" };
      const counts = store.counts();
      return {
        managed: true,
        job: null,
        kind: "reply",
        body: `News 共 ${counts.total} 项，待完成 ${counts.pending} 项。\n${hooks.command("timer", "list", key, binding)}`,
      };
    }
    // 其他账号只能调研主题，不能动用兴趣和管理命令。
    const topic = manager ? undefined : parseTopic(args);
    const request = manager ? parseRequest(args) : topic && "topic " + topic;
    if (request === undefined) return;
    const receipt = hooks.command("news", request, key);
    if (/^(?:add|remove)\s/i.test(request)) return { managed, job: null, kind: "reply", body: receipt };
    const run = store.request(key);
    if (run) {
      job = Number(run.job_id);
      reply = run.interest
        ? `✅ 已收到简报请求 #${job}\n⭐ 兴趣：${run.topic}\n⏳ 正在找近期话题……`
        : `✅ 已收到调研请求 #${job}\n📋 主题：${run.topic}\n⏳ 正在调研中……`;
    } else reply = manager ? "🚫 " + receipt : "🚫 调研请求未入队。";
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
  return { managed, job, kind: name === "reports" ? "latest" : "reply", body: reply };
}
