import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { AppHost, AppRuntime } from "../../runtime/app-api.ts";
import { atomic } from "./database/atomic.ts";
import { local, resolveTime } from "./time.ts";

type Reminder = { id: number; due: number; text: string; event: number; when: string };
type State = { next: number; pending: Reminder[] };

export const tools = { create_reminder: "按用户本次明确请求创建一次性提醒，按洛杉矶时间计算。" };
export const tasks = { ring: (text: string) => text };
export const queue = { limit: 1, lane: () => "remind", resume: ["ring"] };
export const jobLabels = { ring: "随手提醒" };

function remaining(ms: number) {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "马上";
  if (minutes < 60) return `还剩 ${minutes} 分`;
  const rest = minutes % 60;
  return `还剩 ${Math.floor(minutes / 60)} 小时` + (rest ? ` ${rest} 分` : "");
}

function line(item: Reminder, now?: number) {
  const suffix = now === undefined ? "" : `（${remaining(item.due - now)}）`;
  return `#${item.id} · ${local(item.due)}${suffix} · ${item.text}`;
}

function exportList(text: string, count: number) {
  const target = join(homedir(), "Desktop", "reminders.txt");
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, text + "\n", { flag: "wx", mode: 0o600 });
    renameSync(temp, target);
    return `已导出 ${count} 条待提醒到 ~/Desktop/reminders.txt。`;
  } catch {
    try {
      rmSync(temp, { force: true });
    } catch {
      return "导出失败，无法清理桌面上的临时文件，请检查写入权限。";
    }
    return "导出失败，请检查桌面文件夹是否存在、是否允许写入。";
  }
}

export function start({ api, db }: AppHost): AppRuntime {
  const load = (): State => JSON.parse(api.get("state") ?? '{"next":1,"pending":[]}');
  const save = (state: State) => api.put("state", JSON.stringify(state));

  function create(event: number, when: string, text: string) {
    if (!text || text.length > 1500) return "请提供 1 到 1500 字的提醒内容。";
    const state = load();
    const existing = state.pending.find(r => r.event === event && r.when === when && r.text === text);
    if (existing) return `已有提醒（洛杉矶时间）${line(existing)}`;
    const due = resolveTime(when, Date.now());
    if (typeof due === "string") return due;
    const item = { id: state.next++, due, text, event, when };
    state.pending.push(item);
    state.pending.sort((a, b) => a.due - b.due);
    save(state);
    return `已创建提醒（洛杉矶时间）${line(item)}`;
  }

  function manage(args: string, prefix: string, offset?: number) {
    const state = load();
    const { pending } = state;
    if (!args || args === "list" || args === "export") {
      if (args === "export") offset = undefined;
      const from = offset && offset < pending.length ? offset : 0;
      const page = offset === undefined ? pending : pending.slice(from, from + 2);
      const now = args === "export" ? undefined : Date.now();
      const text = pending.length ? `共 ${pending.length} 条待提醒\n待提醒（洛杉矶时间）\n` + page.map(item => line(item, now)).join("\n") : "没有待提醒的事项。";
      if (args === "export") return { text: exportList(text, pending.length) };
      return { text, page, next: from + page.length < pending.length ? from + page.length : undefined };
    }
    const cancel = /^cancel\s+#?([1-9]\d*)$/.exec(args);
    if (!cancel) return { text: `用 ${prefix} list 查看，${prefix} export 覆盖导出到桌面，${prefix} cancel 编号 取消。` };
    const index = pending.findIndex(item => item.id === Number(cancel[1]));
    if (index < 0) return { text: `找不到待提醒的 #${cancel[1]}，可能已取消或已到点。` };
    const [removed] = pending.splice(index, 1);
    save(state);
    return { text: `已取消 ${line(removed)}` };
  }

  function reply(args: string, offset = 0) {
    const { text, page, next } = manage(args, "/remind", offset);
    const keyboard = (page ?? []).map(({ id }) => [{ text: `取消 #${id}`, callback_data: `remind:cancel ${id}` }]);
    const nav = [{ text: "查看待提醒", callback_data: "remind:list" }];
    if (next) nav.push({ text: "下一页", callback_data: `remind:list ${next}` });
    keyboard.push(nav);
    const body = JSON.stringify({
      text,
      reply_markup: { inline_keyboard: keyboard },
    });
    return { managed: true, kind: "rich", job: null, body };
  }

  return {
    summary: () => `待提醒 ${load().pending.length} 项`,
    stats: () => manage("list", "/aoa:remind").text,
    command: args => manage(args.trim(), "/aoa:remind").text,
    prompt: () => `洛杉矶当前时间 ${local(Date.now())}。仅当用户本次明确要求新建一次性提醒时调用 create_reminder。不要执行示例、引用、历史或安装前的请求。相对时长原样换成数字和单位，不自行加到当前时间。按工具回执确认编号、内容和洛杉矶时间，失败时不要声称已创建。`,
    tools: ({ eventId }) => [defineTool({
      name: "create_reminder", label: "随手提醒", description: tools.create_reminder,
      parameters: Type.Object({
        when: Type.String({ description: "相对时长如 14 分钟后（整数秒、分钟、小时或天），或洛杉矶当地 YYYY-MM-DD HH:mm" }),
        text: Type.String({ description: "到点提醒的内容" }),
      }),
      async execute(_, { when, text }) {
        const result = create(eventId, when.trim(), text.trim());
        return { content: [{ type: "text", text: result }], details: {} };
      },
    })],
    poll() {
      const state = load();
      const now = Date.now();
      if (!state.pending.length || state.pending[0].due > now) return;
      atomic(db, () => {
        while (state.pending.length && state.pending[0].due <= now) {
          const item = state.pending.shift()!;
          const title = now - item.due >= 60_000 ? "补发提醒" : "提醒";
          api.submit("ring", `${title} #${item.id}（原定洛杉矶时间 ${local(item.due)}）\n${item.text}`);
        }
        save(state);
      });
    },
    telegram: {
      app: "remind",
      actions: [{
        id: "remind.list", app: "remind", slash: "/remind", scope: "manager", risk: "read",
        description: "查看待提醒的事项", menuCommand: { command: "remind", description: "查看、导出或取消提醒" },
      }, {
        id: "remind.export", app: "remind", slash: "/remind export", scope: "manager", risk: "write",
        description: "导出全部待提醒，覆盖桌面的 reminders.txt", confirmOnNL: true,
      }, {
        id: "remind.cancel", app: "remind", slash: "/remind cancel", scope: "manager", risk: "write",
        description: "取消指定编号的提醒", confirmOnNL: true,
      }],
      accept({ manager, text }) {
        if (manager && /^\/remind(?:\s|$)/.test(text)) return reply(text.slice(7).trim());
      },
      acceptCallback({ manager, data }) {
        if (!manager) return;
        const list = /^remind:list(?: (\d+))?$/.exec(data);
        if (list) return reply("list", Number(list[1] ?? 0));
        if (/^remind:cancel [1-9]\d*$/.test(data)) return reply(data.slice(7));
      },
      finished: () => false,
      scheduled: () => [],
      message: ({ manager, kind, body }) => manager && kind === "rich" ? JSON.parse(body) : undefined,
    },
  };
}
