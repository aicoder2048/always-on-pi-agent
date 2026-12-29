# 安装一个受信任的应用

宿主按 [installed.json](installed.json) 中的 `enabled` 决定默认启动哪些应用。`just apps add|remove <标识>` 把本机选择存入 Git 忽略的 `context/apps.json`，由 `just aoa` 读取。环境变量 `AOA_<大写标识>=on|off` 优先于两者。缺少入口时，`just apps list` 显示未安装。退出 Pi 后再停用或移走应用，保留 `context/`。

不想自己写，可以用[应用生成器](app_builder/README.md)，把需求告诉青鸟，由它在后台生成或修改，你在 Telegram 点按钮或在终端输入命令装上，不用重启。它默认停用，用 `just apps add app_builder` 开启。

## 固定回执示例

新建 `apps/hello/app.json`，写明标识、显示名称、数据版本、要用的能力和渠道。宿主先读它，应用停用时也能显示名称。

```json
{ "id": "hello", "name": "Hello", "version": 1, "capabilities": ["jobs", "mail"], "channels": ["tui"] }
```

再新建 `apps/hello/index.ts`。

```ts
import type { AppApi } from "../../runtime/app-api.ts";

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

`allow` 是你准许的能力。`app.json` 要的超出 `allow`、缺项或标识对不上时，宿主不执行它的代码，只停用它。没有登记的目录不会加载。

这份示例、完整的[示例应用](../tests/fixtures/atlas/index.ts)和守门测试用 `just verify-plugins` 验证。

重启后在控制台查看摘要，输入 `/aoa:hello`，稍等一秒用 `/aoa:alwayson inbox 任务号` 读取回执。[集成测试](../tests/app-boundaries.test.ts) 会在副本中自动完成这一步，另测重复命令和越权声明。应用启动失败时只停用它自己，用 `/aoa:help` 或 `/aoa:<标识>` 看原因，数据不变，修好后重启。

控制台接受纯文本摘要，或返回 `{ text, shortcuts, timers }`。例如 `{ text: "问候服务准备就绪", shortcuts: ["/aoa:hello"] }`。快捷命令必须以 `/aoa:<标识>` 开头，省略时取入口和第一个命令。应用自行管理定时器时，可通过 `timers: { active, paused }` 补充宿主未统计的数量。

## 数据和能力

- `version` 为正整数。普通应用通过 [AppApi](../runtime/capabilities.ts) 使用 `jobs` 的 `submit`、`mail` 的 `take`、`storage` 的 `get/put` 和 `files` 的 `read`。文件路径相对 `context/apps/<id>/`。
- 可选的 `summary` 返回简短文字，可按已获能力调用 `get` 和 `read`。宿主会在刷新时调用它，避免写入或发起任务。
- 任务只接收本次输入和取消信号。宿主在任务仍有效时提交结果。命令需声明 `tui`。每个应用只有一个入口 `/aoa:<标识>`：不带参数查看统计，加 `open` 打开网页，加任务号打开结果。`commands` 中的其他名字写在标识后面，例如 `/aoa:hello again`。与标识同名的命令自己处理全部参数。标识不能与宿主的 `bot`、`alwayson`、`agent`、`help` 重名。Telegram 的私聊与管理权限需要专门接入，登记命令不会自动对外开放。
- 能力 `database` 提供限定到本应用的数据库句柄，用来管理自己的表。[Words](words/README.md) 与 [News](news/README.md) 用它完成旧表迁移和事务。所有应用共用一个进程和 `context/memory.db`，只安装受信任的代码。依赖检查和应用接口提供逻辑隔离，无法沙箱化任意 Node.js 代码。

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

这里的 `notes` 用到 `storage`，需同时加入 `app.json` 的 `capabilities` 和安装清单的 `allow`。

| 成员 | 出现在哪里 |
|---|---|
| `prompt()` | 主智能体的系统提示词。占位符由应用自己填好 |
| `agents(mainModel)` | `/aoa:agent` 与控制台 |
| `timers()` | `/aoa:alwayson timer`、`/aoa:alwayson heartbeat`、Telegram 定时概览。只作展示，计时由应用在 `poll()` 中处理 |
| `checkBrief()` | 每日检查时读取的几行短文字。**规则**：只给数量、标题和状态，不给网页或新闻原文；健康类应用只给次数，不给药名（例如「昨天有 1 次没有确认」）。没有值得提的事返回 `[]`；出错时只跳过该应用，不影响其余 |
| `permissions()` | `/aoa:alwayson permission`。省略时列出声明的能力 |
| `notes` | `/aoa:alwayson memory`。用 `/aoa:alwayson memory set hello.tone 活泼` 修改 |
| `run(command, args)` | `commands` 中只写 `{ description }` 的命令，启动后由它处理 |
| `stats()` | `/aoa:<标识>`。返回文字或卡片，要自己画时返回 `{ app, view }` 并导出 `render(view, theme, width)` |
| `command(args)`、`usage` | `/aoa:<标识> 参数`。不认识时返回 undefined，宿主按 `usage` 说明用法。不带参数、`open` 和任务号由宿主处理 |
| `stop(job)` | `/aoa:alwayson inbox stop 任务号`，省略时提示不能中途停止 |
| `status()` | 控制台状态与会话清单，用于正在占用用户的长过程，如「网页练习中」 |
| `poll()`、`close()` | 宿主每次轮询时调用，上一次未结束则跳过，报错只提示。退出时等待 `close()` 收尾 |

模块还可导出 `jobLabels`（Inbox 中的任务来源，键为 `种类` 或 `种类:来源`）和 `preflight()`（启动前检查，宿主启动应用前调用，此时没有数据库。抛错只停用这个应用，原因写在启动提示和 `/aoa:help`，数据不变）。

任务做完后要青鸟主动跟进时，导出 `followUp`，写上任务种类：

```ts
export const followUp = ["greet"];
```

用户在对话里让青鸟用工具派出的这类任务，做完或失败后，青鸟会被叫醒一次，在原会话里告诉用户，每次多用一次主模型。叫醒时只告诉它任务号、名称和状态，它再用 `task_result` 读结果。用命令派出的不叫醒。省略时只留一条记录，等用户下次说话。已经用 `api.deliver` 主动送结果的任务一般不用声明，否则用户会收到两条。

青鸟随时能用 `task_result` 读任何任务的结果，不用声明。它读到的是任务送到 Outbox 的全部内容。没有 `mail` 能力的应用不留结果，只能看到状态和失败原因。

- **送出的只是摘要**：返回 `result(job)`，给出完整内容。
- **内容不能给模型看**：在 `app.json` 里写 `"privateResults": true`，青鸟只能看到任务名称和状态，应用停用后也一样。信使就是这样。

应用引用宿主代码只能经过 [app-api.ts](../runtime/app-api.ts)，仅类型引用也一样。`transaction`、`connection` 等数据库函数只能在应用自己的 `database/` 目录里使用。宿主不引用任何应用。这几条由[依赖测试](../tests/dependencies.test.ts)检查。

`start` 的参数还提供 `show`、`notify`、`report`、`unit`、`identityVersion` 等，见 `AppHost`。应用自己起的定时器和请求要监听 `signal`，退出、启动失败或被新版换下时立即停下。应用可能在运行中被换成新版，旧版的 `close()` 做完后新版才 `start()`，模块里的变量会从头开始，要留的数据请存进数据库。

## 需要单独准许的能力

下表的能力同样要同时写进 `app.json` 的 `capabilities` 和安装清单的 `allow`。

| 能力 | 用法 |
|---|---|
| `web` | 返回 `web: { page, snapshot, act }`，用 `/aoa:<标识> open` 打开本机网页 |
| `mail` | 返回 `mail`。`describe` 写未读清单里的一行，`card` 写打开时的卡片 |
| `deliver` | 输出主动送达，需同时有 `mail`。见下节 |
| `tools` | 导出 `tools: { 名称: 用途 }`，并返回同名的 `tools(attempt)`。两边不一致时本次不提供。Telegram 私聊默认没有工具，在 `app.json` 里用 `remoteTools: ["名称"]` 逐个开放。能用你绑定的私聊的人就能让它们做事，只开放你放心的 |
| `goals` | 返回 `goals`，让用户能为目标授权。见 `GoalApp` |
| `model` | `host.models`，自行调用模型 |
| `database` | `host.db`，管理自己的表 |
| `authorization` | `api.authorization`。仅限宿主明确准许的应用和动作，见下节 |
| `apps` | `host.apps.replace(标识, { apply, undo })`，运行中安装、更新或卸载另一个应用。它等于能让任何代码在青鸟里运行，目前只给应用生成器 |
| `sessions` | `host.sessions`，把任务和输出归到主会话。它能操作任何会话，只准给确实需要的应用 |

任务要审批时，`decided(job, approve)` 可在批准或拒绝后收尾。结果未知的任务由 `/aoa:alwayson inbox resolve` 核对，默认由宿主处理，应用可用 `resolve(job)` 接管。

### 敏感操作授权

在管理私聊安装有风险的代码、逐封发送邮件时，先展示完整操作，再由用户点按钮。只有已登记的应用和操作能用 `api.authorization`。新动作需要宿主登记应用、验证范围和实际执行方法。只改清单无法增加权限。

- 调用 `api.authorization?.status()` 查看绑定和可用状态。未提供接口、未绑定、锁定或管理私聊未连接时拒绝操作。
- Mail 用 `api.scanMail` 收信。保留 `draftPage` 的完整预览和版本指纹。点授权发送后，通过 `api.authorization.request({ action: "mail.send", token })` 申请授权。把返回对象放进 Telegram 回执的 `authorization` 字段。不要序列化它。
- 应用生成器用 `apps.install` 提交补丁编号、内容指纹、名称及风险清单。
- 请求只在管理私聊的原始按钮回调生效。宿主接收验证码、核对范围、执行操作、更新状态并告知用户结果。应用只能展示状态。失败、取消、过期或结果不明时禁止自动重试。

不要导入其他应用的私有模块。不要读写验证器密钥、接收验证码、保存发信凭据或自行投递。不要用 `ask`、聊天、工具、网页或自造的成功回执代替授权。只用模拟凭据和模拟服务商测试。

### 主动送达

默认情况下输出只增加未读。提醒类应用加上 `deliver` 后：

- 终端空闲时逐条直接展示，用户打字或对话时等着，不会丢。
- 声明了 `telegram` 渠道与能力，且 `context/channels.json` 开启 `notify` 时，每条推给管理私聊一次，本机未读不变。重启不重复，首次连接不推历史，离线期间只补推一天内仍未读的。

`deliver` 管的是宿主代为展示和推送。获准 `sessions` 的应用可以用 `mail.deliver()` 自行决定何时在终端展示，Words 就是这样，它的题单和批改不会推到 Telegram。准许 `sessions` 就等于允许它自己弹出内容。

任务默认一次只做一项。耗时长的可以导出 `queue`，写明哪些能同时做、重启后哪些要重做，见 `AppQueue`。

宿主没有通用定时。到点提醒由应用在 `poll()` 中判断，再用 `api.submit()` 提交任务，任务结果就是提醒内容。

想在推送里带按钮，返回 `mail.push(mail)`，给出 `{ text, buttons }`。按钮等于管理私聊发出这个应用的一条命令，`telegramActions` 的 `run` 也可以这样返回，`ask` 仅供普通数字输入。六位动态码由平台保留。参数要写准、平常说的话凑不出来的命令，写上 `typed: true`，这些话就交给主智能体。

## 接入 Telegram

在 `app.json` 的 `channels`、`capabilities` 和安装清单的 `allow` 中都加入 `"telegram"`。例如让上面的 hello 应用响应管理员私聊的 `/hello 早上好`，再在入口导出以下函数。

```ts
export function telegram(args: string, api: AppApi): string {
  return "任务 #" + api.submit("greet", args);
}
```

每个应用在命令菜单里只有一个入口，就是 `/应用标识`，和终端的 `/aoa:<标识>` 一样。其他功能写成它后面的参数，常用的做成回复里的按钮。多登记的入口不会进菜单，启动时会提示。

宿主只传入 `/应用标识` 后的参数和该应用的 API。函数在收件事务内同步返回非空回执，耗时操作交给任务。普通私聊、自由对话和其他应用的命令不会进入此函数。宿主和内置应用已使用的命令保留。见[渠道配置](../channels/telegram/README.md)。
