import type { Card, Palette, Row } from "../channels/tui/cards.ts";
import type { AppApi } from "./capabilities.ts";
import type { Display } from "./bridge.ts";
import type { GoalApp } from "../core/goals.ts";
import type { Receiver } from "../channels/telegram/index.ts";
import type { WebApp } from "../channels/web/app.ts";
import type { AppSessions, SessionMail } from "./session-host.ts";
import type { Attempt } from "./sessions/index.ts";
import type { ModelRegistry, ToolDefinition } from "@earendil-works/pi-coding-agent";

// 应用引用宿主只能经过这个文件，由 tests/dependencies.test.ts 检查。宿主自己只引用这里的类型。
export type { GoalApp, Goal } from "../core/goals.ts";
export type { Receiver, TelegramActionSpec } from "../channels/telegram/index.ts";
export type { Incoming } from "../channels/telegram/config.ts";
export type { WebAction, WebApp } from "../channels/web/app.ts";
export type { PrivateSite } from "../channels/web/index.ts";
export type { Attempt } from "./sessions/index.ts";
export type { AppSessions, SessionMail } from "./session-host.ts";
export type { Card, Palette, Row } from "../channels/tui/cards.ts";
export type { AppApi } from "./capabilities.ts";
export type { Display } from "./bridge.ts";
export type { Invocation, Result } from "../services/llm/pi.ts";
export type { Action, Job } from "./db.ts";
export type { Permission } from "./permissions.ts";
export type { Store } from "./storage.ts";

// 配置、模板与自己的文件
export { agentName, content, fillTemplate, readModel, readText, systemPlaceholder } from "../core/config.ts";
export { appPath } from "./capabilities.ts";
export { migrateFiles } from "./migrate.ts";
// 终端画面、私有站点、模型与语音服务
export { clean, fit, renderCard } from "../channels/tui/cards.ts";
export { brush } from "../channels/tui/theme.ts";
export { servePrivate } from "../channels/web/index.ts";
export { invoke } from "../services/llm/pi.ts";
export { synthesize } from "../services/tts/index.ts";
// 数据库。只供获准 database 的应用在自己的 database/ 目录里使用
export { claim, enqueue, mail, openDb, transaction, updateJob } from "./db.ts";
export { connection, scopedDatabase } from "./storage.ts";
export { authorize } from "./permissions.ts";
export { decide as decideApproval } from "./approvals.ts";
export { registerJobDetails, startCall } from "./calls.ts";
export { notes as profileNotes, remember as rememberProfile } from "../core/notes.ts";
// 目标与授权
export {
  addEvidence,
  addGoal,
  addGrant,
  brief as goalBrief,
  completeGoal,
  date as goalDate,
  decide as decideGoal,
  eraseEvidence,
  goal as findGoal,
  goalGrantActive,
  log as logGoal,
  longTerm as longTermGoal,
  registerGoalApp,
  sentence as goalSentence,
  syncGoalGrants,
} from "../core/goals.ts";

/** `apps/<id>/app.json`。宿主先读它并核对能力，再执行应用代码。 */
export type AppManifest = {
  id: string;
  /** 显示名称。 */
  name: string;
  version: number;
  capabilities: readonly string[];
  channels: readonly string[];
  /** 在 Telegram 管理私聊里聊天时也能用的工具。省略时一个都不给。 */
  remoteTools?: readonly string[];
  /** 任务结果不给主智能体看，它只能看到任务名称和状态。省略时能读。 */
  privateResults?: boolean;
};

/**
 * 应用与宿主之间的契约，写法见 apps/README.md。清单各项来自 app.json，其余由 index.ts 导出。
 */
export type AppModule = Omit<AppManifest, "name"> & {
  /** 命令在挂载扩展时登记，那时应用还没启动。值为函数时直接执行，为说明时交给 `run`。 */
  commands?: Record<string, AppCommand | { description: string }>;
  tasks?: Record<string, AppTask>;
  /** 任务怎么排队。省略时一次只做一项，中断的不重做。 */
  queue?: AppQueue;
  /** 任务来源说明，键为 `种类` 或更具体的 `种类:来源`。 */
  jobLabels?: Record<string, string>;
  /**
   * 做完或失败后要主智能体跟进的任务种类。用户在对话里让主智能体用工具派出的这类任务一结束，就叫醒主智能体一次，多用一次主模型。
   * 省略时只留一条记录，等用户下次说话。
   */
  followUp?: readonly string[];
  /** 交给主智能体的工具和用途，与 `AppRuntime.tools` 实际给出的一致。能力 `tools`。 */
  tools?: Record<string, string>;
  /** 画出 `stats` 等返回的 `{ app, view }`。 */
  render?(view: any, theme: Palette, width: number): string[];
  /** 启动前检查，`just aoa` 和宿主各调用一次。抛错只停用这个应用。此时没有数据库。 */
  preflight?(): void;
  /** 取得宿主锁后调用，与版本登记、任务恢复同一事务。 */
  start?(host: AppHost): AppRuntime;
  // 不写 start 时的简单写法
  summary?(api: Pick<AppApi, "get" | "read">): AppSummary;
  telegram?(args: string, api: AppApi): string;
  telegramActions?: readonly AppTelegramAction[];
};

/** 宿主提供给应用的一切。标明能力的成员，未获准时一取就报错。 */
export type AppHost<Id extends string = string> = HostContext & {
  api: AppApi;
  /** 退出时中止。 */
  signal: AbortSignal;
  /** 限定到本应用的数据库句柄。能力 `database`。 */
  db: Readonly<{ app: Id }>;
};

export type HostContext = {
  /** 模型登记，用来自行调用模型。能力 `model`。 */
  models: ModelRegistry;
  /** 主会话：归属、送入内容、未读和忙闲。能力 `sessions`。 */
  sessions: AppSessions;
  /** 运行中安装、更新和卸载其他应用。能力 `apps`。 */
  apps: AppInstaller;
  identityVersion: string;
  /** 日常按天，演示按分钟。 */
  unit: "day" | "minute";
  /** 是否在终端界面中运行。 */
  tui: boolean;
  /** 在终端对话区显示一条内容。 */
  show(content: Display): void;
  /** 后台出错时提示，相同的错误只提示一次。 */
  report(error: unknown): void;
  notify(message: string, level?: "info" | "warning" | "error"): void;
  channelStatus(): string;
  /** 本机网页现在能否打开。 */
  hasWeb(): boolean;
  /** 测试替身，正式启动时没有。 */
  double?: unknown;
};

export type AppInstaller = {
  /**
   * 换掉一个应用，新版启动好才返回。`apply` 把文件改成新版，`undo` 改回去，两者都要能重复执行。
   * 新版加载或启动失败时，宿主调用 `undo`，让旧版继续运行，再抛出原因。
   * 返回应用现在是否在运行。停用的应用只改文件，不启动。
   */
  replace(id: string, change: AppChange): Promise<boolean>;
};
export type AppChange = {
  apply(): void;
  undo(): void;
  /** 顺带启用或停用。省略时不变。 */
  active?: boolean;
};

/** `start` 返回普通对象，成员不依赖 `this`。 */
export type AppRuntime = {
  poll?(): Promise<void> | void;
  /** 退出时收尾。`start` 返回后没能启动成功也会调用，那时数据库改动已撤回。 */
  close?(): Promise<unknown> | void;
  summary?(): AppSummary;
  /** `/aoa:<标识>` 的内容，省略时用摘要。 */
  stats?(): Display;
  /**
   * `/aoa:<标识>` 后面的参数，返回回执。不认识时返回 undefined，由宿主说明用法。
   * 不带参数、`open` 和任务号由宿主处理，不会传进来。
   */
  command?(args: string): Display | undefined;
  /** 用法里列出的参数，例如 `add 机器人`。 */
  usage?: readonly string[];
  /** 一项任务的完整结果，给主智能体读。省略或返回 undefined 时，用任务送出的内容。 */
  result?(job: number): string | undefined;
  /** 停止自己的一项任务，返回回执。 */
  stop?(job: number): string;
  run?(command: string, args: string): Display | void | Promise<Display | void>;
  /** 接在主智能体系统提示词里的片段。占位符由应用自己填好。 */
  prompt?(): string;
  agents?(mainModel: string): readonly SubAgentSpec[];
  timers?(): AppTimer[];
  permissions?(): Row[];
  /** 每次运行主智能体时取工具。远程私聊只给 `remoteTools` 列出的。能力 `tools`。 */
  tools?(attempt: Attempt): ToolDefinition[];
  /** 主智能体的某次输入派出了哪些任务，用来说明中断的运行。 */
  created?(event: number): number[];
  /** 正在占用用户的长过程。`session` 和 `detail` 显示在会话清单里。 */
  status?(): { text: string; session?: number; detail?: string } | undefined;
  /** 审批已生效，做业务收尾并返回回执。省略时用宿主的回执。 */
  decided?(job: number, approve: boolean): Display | void;
  notes?: { list(): Record<string, string>; set(key: string, value: string): void };
  /** `/aoa:<标识> open` 打开的本机网页。能力 `web`。 */
  web?: WebApp;
  /** 未读输出的展示。能力 `mail`。 */
  mail?: AppMail;
  /** 人工核对结果未知的任务，返回给人看的回执。 */
  resolve?(job: number): string;
  /** 接入目标授权。能力 `goals`。 */
  goals?: GoalApp;
  /** 目标或授权可能变了，重新核对正在运行的任务。 */
  goalsChanged?(): void;
  /** 自行收发 Telegram。能力 `telegram`。 */
  telegram?: Receiver;
  /** Telegram 已连接且能发消息。 */
  channelReady?(config: { tailscaleReports?: string }): void;
  /** 每日检查摘要行（仅限数量、标题与状态；健康类应用只报数量，不含药名）。 */
  checkBrief?(): readonly string[];
};

/** 声明能力 `deliver` 后，输出会主动送达：终端空闲时直接展示，Telegram 推给管理私聊。 */
export type AppMail = {
  /** 未读清单里的一行。 */
  describe?(mail: SessionMail): Pick<Row, "text" | "detail" | "tone">;
  /** 打开时显示的卡片。显示成功后由宿主标为已读。 */
  card?(mail: SessionMail): Card;
  /** 自己处理打开。显示和 `sessions.consume` 都由应用完成。 */
  open?(mail: SessionMail): void;
  /** 推到 Telegram 时换成的内容，可以带按钮。返回 undefined 时照原文推送。 */
  push?(mail: SessionMail): AppTelegramReply | undefined;
  /** 输出属于哪个会话，用来统计会话未读。 */
  session?(mail: SessionMail): number | undefined;
  /** 自己决定何时在终端展示，宿主每次轮询后调用。能力 `sessions`，不受 `deliver` 控制。省略时按 `deliver` 处理。 */
  deliver?(): void;
};

/** 已启用的应用。宿主只遍历这些，不问是哪一个。 */
export type LiveApp = Pick<AppModule, "id"> &
  Partial<Pick<AppModule, "capabilities" | "channels" | "remoteTools">> &
  AppRuntime & { toolUses?: AppModule["tools"] };

export type AppCommand = (args: string, api: AppApi) => string | Promise<string>;
export type AppTask = (text: string, signal: AbortSignal) => string | Promise<string>;
export type AppQueue = {
  /** 重启后重做被打断的任务种类。只写做两遍也没有坏处的。做过三次仍没做完，就交给用户核对。 */
  resume?: readonly string[];
  /** 最多同时做几项。 */
  limit: number;
  /** 同一队的按先后一项项做，不同队的可以同时做。返回 undefined 的马上做，不占名额。 */
  lane(kind: string, text: string): string | undefined;
};
/** `page` 是应用网页中调整这项计划的栏目。 */
export type AppTimer = { label: string; text: string; page?: string };
export type AppSummary =
  | string
  | { text: string; shortcuts?: readonly string[]; timers?: { active: number; paused: number } };
export type AppTelegramAction = {
  id: string;
  subcommand?: string;
  description: string;
  examples?: readonly string[];
  keywords?: readonly string[];
  risk?: "read" | "write" | "costly";
  confirm?: boolean;
  /** 只认打出来的命令。参数要写准、平常说的话凑不出来时用，这些话会交给主智能体，由它问清后用工具办。 */
  typed?: boolean;
  run(args: string, api: AppApi): string | AppTelegramReply;
};
/** `ask` 表示等待普通数字输入（至少 4 位，5 分钟内有效，六位验证码由平台保留）。收到后执行 `action`，数字接在 `args` 后面，不会进聊天。`null` 表示不等了。只对命令和按钮的回复有效。 */
export type AppTelegramReply = {
  text: string;
  buttons?: readonly AppTelegramButton[];
  /** api.authorization.request() 返回的单次请求。只在管理私聊的原始按钮回调中生效。 */
  authorization?: import("./authorization.ts").AuthorizationTicket;
  ask?: Pick<AppTelegramButton, "action" | "args"> | null;
};
/** 点了等于在管理私聊发出这条命令。`action` 是自己的 `telegramActions` 的 id，和参数合起来要短，最多约 40 个字母。 */
export type AppTelegramButton = { text: string; action: string; args?: string };

export type SubAgentPillarRow = Pick<Row, "label" | "text" | "tone">;
export type SubAgentSpec = {
  id: string;
  app: string;
  role: string;
  title: string;
  summary: string;
  model: string;
  modelHint: string;
  promptPath: string;
  promptParagraphs: readonly string[];
  contextSummary: string;
  contextRows: readonly SubAgentPillarRow[];
  contextHint: string;
  toolsSummary: string;
  toolsRows: readonly SubAgentPillarRow[];
  toolsHint: string;
};

export {
  preview as mailPreview, clean as mailClean, line as mailLine, address as mailAddress, reference as mailReference,
  supported as mailSupported, deliveryKey as mailDeliveryKey, fingerprint as mailFingerprint,
  type Account as MailAccount, type Draft as MailDraft, type Message as MailMessage,
} from "../services/mail/messages.ts";
export { MailError } from "../services/mail/security.ts";
export type { AuthorizationRequest, AuthorizationTicket, Authorization } from "./authorization.ts";
