import type { Row } from "../channels/tui/cards.ts";
import type { AppApi } from "./capabilities.ts";
import type { Display } from "./bridge.ts";
export type { Row } from "../channels/tui/cards.ts";
export type { AppApi } from "./capabilities.ts";
export type { Display } from "./bridge.ts";

/**
 * 应用与宿主之间的契约，写法见 apps/README.md。
 * 只写已经接通的部分。会话、网页、输出和目标的接口随取消特权通道一起补上，见 docs/specs/app-decoupling.md。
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

export type AppHost = { api: AppApi; signal: AbortSignal };

/** `start` 返回普通对象，成员不依赖 `this`。 */
export type AppRuntime = {
  poll?(): Promise<void> | void;
  close?(): Promise<unknown> | void;
  summary?(): AppSummary;
  run?(command: string, args: string): Display | void | Promise<Display | void>;
  /** 接在主智能体系统提示词里的片段。占位符由应用自己填好。 */
  prompt?(): string;
  agents?(mainModel: string): readonly SubAgentSpec[];
  timers?(): AppTimer[];
  permissions?(): Row[];
  notes?: { list(): Record<string, string>; set(key: string, value: string): void };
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
