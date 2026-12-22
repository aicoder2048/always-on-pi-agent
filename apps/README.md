# 安装一个受信任的应用

宿主按 [installed.json](installed.json) 中的 `enabled` 决定默认启动哪些应用。`just apps add|remove <标识>` 把本机选择存入 Git 忽略的 `context/apps.json`，由 `just aoa` 读取。环境变量 `AOA_<大写标识>=on|off` 优先于两者。缺少入口时，`/aoa:app` 显示未安装。退出 Pi 后再停用或移走应用，保留 `context/`。

## 固定回执示例

新建 `apps/hello/index.ts`。

```ts
import type { AppApi } from "../../runtime/app-api.ts";

export const id = "hello";
export const version = 1;
export const channels = ["tui"];
export const capabilities = ["jobs", "mail"];
export const summary = () => "问候服务准备就绪";
export const commands = {
  hello: (_: string, api: AppApi) => "任务 #" + api.submit("greet", ""),
};
export const tasks = { greet: () => "固定回执" };
```

在安装清单数组中追加一项。

```json
{ "id": "hello", "enabled": true, "allow": ["jobs", "mail"] }
```

重启后在控制台或 `/aoa:app` 查看摘要，输入 `/aoa:hello`，稍等一秒用 `/aoa:outbox` 读取回执。[集成测试](../tests/app-boundaries.test.ts) 会在副本中自动完成这一步，另测重复命令和越权声明。

控制台接受纯文本摘要，或返回 `{ text, shortcuts, timers }`。例如 `{ text: "问候服务准备就绪", shortcuts: ["/aoa:hello"] }`。快捷命令必须由该应用注册，省略时取前两条。应用自行管理定时器时，可通过 `timers: { active, paused }` 补充宿主未统计的数量。

## 数据和能力

- `version` 为正整数。应用声明的能力须在安装清单允许范围内。普通应用通过 [AppApi](../runtime/capabilities.ts) 使用 `jobs` 的 `submit`、`mail` 的 `take`、`storage` 的 `get/put` 和 `files` 的 `read`。文件路径相对 `context/apps/<id>/`。
- 可选的 `summary` 返回简短文字，可按已获能力调用 `get` 和 `read`。宿主会在刷新时调用它，避免写入或发起任务。
- 任务只接收本次输入和取消信号。宿主在任务仍有效时提交结果。命令需声明 `tui`，由宿主统一登记为 `/aoa:` 加上命令名。Telegram 的私聊与管理权限需要专门接入，登记命令不会自动对外开放。
- [Words](words/README.md) 与 [News](news/README.md) 的专用数据库适配器还负责旧表迁移和事务。所有应用共用一个进程和 `context/memory.db`，只安装受信任的代码。依赖检查和应用接口提供逻辑隔离，无法沙箱化任意 Node.js 代码。

[内置应用的课堂操作](../docs/v2.1.5-quickstart.md)

## 提供更多信息

需要提示词片段、子智能体、定时概览或偏好的应用，再导出 `start`。宿主取得锁后调用它一次，与任务恢复在同一事务中。返回普通对象，成员不要依赖 `this`。所有成员都可省略，完整类型见 [app-api.ts](../runtime/app-api.ts)。

```ts
import type { AppHost, AppRuntime } from "../../runtime/app-api.ts";

export const jobLabels = { greet: "问候请求", "greet:timer": "定时器 → 问候" };

export function start({ api }: AppHost): AppRuntime {
  return {
    prompt: () => "收到问候时简短回应。",
    timers: () => [{ label: "Hello · 问候", text: "每天 09:00" }],
    permissions: () => [{ label: "任务", text: "只生成固定回执" }],
    notes: {
      list: () => ({ tone: api.get("tone") ?? "自然" }),
      set: (key, value) => api.put(key, value),
    },
  };
}
```

这里的 `notes` 用到 `storage`，需同时加入 `capabilities` 和安装清单的 `allow`。

| 成员 | 出现在哪里 |
|---|---|
| `prompt()` | 主智能体的系统提示词。占位符由应用自己填好 |
| `agents(mainModel)` | `/aoa:agent` 与控制台 |
| `timers()` | `/aoa:timer`、`/aoa:heartbeat`、Telegram 定时概览。只作展示，计时由应用在 `poll()` 中处理 |
| `permissions()` | `/aoa:permissions`。省略时列出声明的能力 |
| `notes` | `/aoa:memory`。用 `/aoa:memory set hello.tone 活泼` 修改 |
| `run(command, args)` | `commands` 中只写 `{ description }` 的命令，启动后由它处理 |
| `poll()`、`close()` | 宿主每次轮询时调用，上一次未结束则跳过，报错只提示。退出时等待 `close()` 收尾 |

模块还可导出 `jobLabels`（Inbox 中的任务来源，键为 `种类` 或 `种类:来源`）和 `preflight()`（`just aoa` 启动前检查，抛错则不启动，此时没有数据库）。主智能体工具、网页和目标授权暂时只有内置应用能用，见[应用解耦计划](../docs/specs/app-decoupling.md)。

## 接入 Telegram

在应用的 `channels`、`capabilities` 和安装清单的 `allow` 中都加入 `"telegram"`。例如让上面的 hello 应用响应管理员私聊的 `/hello 早上好`，再在入口导出以下函数。

```ts
export function telegram(args: string, api: AppApi): string {
  return "任务 #" + api.submit("greet", args);
}
```

宿主只传入 `/应用标识` 后的参数和该应用的 API。函数在收件事务内同步返回非空回执，耗时操作交给任务。普通私聊、自由对话和其他应用的命令不会进入此函数。宿主和内置应用已使用的命令保留。见[渠道配置](../channels/telegram/README.md)。
