import type { Card, Row } from "../channels/tui/cards.ts";
import type { AppApi } from "./capabilities.ts";
import type { Display } from "./bridge.ts";
import type { GoalApp } from "../core/goals.ts";
import type { Receiver } from "../channels/telegram/index.ts";
import type { WebApp } from "../channels/web/app.ts";
import type { SessionMail } from "./session-host.ts";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
export type { GoalApp } from "../core/goals.ts";
export type { Receiver } from "../channels/telegram/index.ts";
export type { WebApp } from "../channels/web/app.ts";
export type { SessionMail } from "./session-host.ts";
export type { Row } from "../channels/tui/cards.ts";
export type { AppApi } from "./capabilities.ts";
export type { Display } from "./bridge.ts";

/**
 * 应用与宿主之间的契约，写法见 apps/README.md。
 * 只写已经接通的部分。会话和工具的接口随取消特权通道一起补上，见 docs/specs/app-decoupling.md。
 */
export type AppModule = {
  id: string;
  version: number;
  capabilities: readonly string[];
  channels: readonly string[];
  /** 命令在挂载扩展时登记，那时应用还没启动。值为函数时直接执行，为说明时交给 `run`。 */
  commands?: Record<string, AppCommand | { description: string }>;
  tasks?: Record<string, AppTask>;
  /** 任务来源说明，键为 `种类` 或更具体的 `种类:来源`。 */
  jobLabels?: Record<string, string>;
  /** 交给主智能体的工具和用途。目前只有会话已接通的应用能用。 */
  tools?: Record<string, string>;
  /** 启动前检查，出错则不启动。此时没有数据库。 */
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
  identityVersion: string;
  notify(message: string, level?: "info" | "warning" | "error"): void;
  channelStatus(): string;
  /** 本机网页现在能否打开。 */
  hasWeb(): boolean;
  /** 测试替身，正式启动时没有。 */
  double?: unknown;
};

/** `start` 返回普通对象，成员不依赖 `this`。 */
export type AppRuntime = {
  poll?(): Promise<void> | void;
  close?(): Promise<unknown> | void;
  summary?(): AppSummary;
  /** `/aoa:<标识>` 的内容，省略时用摘要。 */
  stats?(): Display;
  run?(command: string, args: string): Display | void | Promise<Display | void>;
  /** 接在主智能体系统提示词里的片段。占位符由应用自己填好。 */
  prompt?(): string;
  agents?(mainModel: string): readonly SubAgentSpec[];
  timers?(): AppTimer[];
  permissions?(): Row[];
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
};

/** 声明能力 `deliver` 后，输出会主动送达：终端空闲时直接展示，Telegram 推给管理私聊。 */
export type AppMail = {
  /** 未读清单里的一行。 */
  describe?(mail: SessionMail): { text: string; detail?: string };
  /** 打开时显示的卡片。显示成功后由宿主标为已读。 */
  card?(mail: SessionMail): Card;
};

/** 已启用的应用。宿主只遍历这些，不问是哪一个。 */
export type LiveApp = Pick<AppModule, "id" | "tools"> & AppRuntime;

export type AppCommand = (args: string, api: AppApi) => string | Promise<string>;
export type AppTask = (text: string, signal: AbortSignal) => string | Promise<string>;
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
  run(args: string, api: AppApi): string;
};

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
