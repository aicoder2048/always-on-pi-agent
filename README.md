# 青鸟 · 常驻智能体

青鸟是一个常驻在你 Mac 上的个人智能体，运行在 [Pi](https://pi.dev) 里。它有固定的身份和长期记忆，退出再启动还是同一个青鸟。你可以在终端或 Telegram 里和它聊天，也可以让它在后台做事，做完再告诉你。

具体的本事来自应用：背单词、调研新闻、提醒吃药、看盘、收发邮件，都能单独开关。你还可以让青鸟替你做新的应用。

## 启动

需要 macOS、Node.js 24.14 以上、[just](https://just.systems) 和 Pi（在 1.12.0 上测试过，版本不同只提醒，不挡启动）。

```sh
npm install -g @earendil-works/pi-coding-agent@1.12.0
pi auth login openai-codex        # 用 Codex 订阅。改用 DeepSeek 见「模型」
just apps remove news             # 先不用 News。要用就改为运行 just setup
AOA_IDENTITY=create just aoa      # 只有第一次要加 AOA_IDENTITY=create
```

以后直接运行 `just aoa`。在 Pi 里输入 `/quit` 退出。

- **直接用你机器上的 Pi**。青鸟和多数应用都不需要项目里的 `node_modules`，少数要先运行 `just setup` 的见下面的应用表。它只装 Pi 没有的包（`typescript`、`cron-parser` 和上网用的 `pi-web-access`，约 100 MB），其余链接到你的 Pi，不会另装一份。升级 Pi 后重新运行一次。
- **Pi 版本要一致**。启动前会检查全局 Pi 是不是 `package.json` 里写的版本，不是就不启动。
- **上网要先运行 `just setup`**。装好后青鸟能搜索和读网页，没装也能照常聊天。配置和费用见[上网和外部扩展](docs/guide.md#上网和外部扩展)。
- **首次启动要你确认身份**。`create` 新建一个青鸟。已有数据时先看[备份和换目录](#备份和换目录)，不要新建。
- `just aoa demo` 把按天的计时改成按分钟，供课堂演示用，默认不连 Telegram。

## 日常使用

启动后直接打字聊天。命令都以 `/aoa:` 开头，按 Tab 补全。

| 命令 | 作用 |
| --- | --- |
| `/aoa:help` | 列出全部命令和已启用的应用 |
| `/aoa:bot thread` | 查看聊天话题。`thread new 标题` 新开，`thread 12` 切换 |
| `/aoa:bot goal` | 长期目标和授权 |
| `/aoa:alwayson inbox` | 任务清单和待审批。加任务号看结果 |
| `/aoa:alwayson memory` | 它记住了什么 |
| `/aoa:alwayson timer` | 定时计划 |
| `/aoa:agent main` | 当前的模型、提示词、上下文和工具 |
| `/aoa:image show` | 取回当前话题最近的图片。Ctrl+V 粘贴截图 |

话题怎么切换、面板怎么看、全部命令和课堂演示，见[青鸟使用细节](docs/guide.md)。发图和取图见[图片说明](docs/images.md)。

## 应用

```sh
just apps                      # 看哪些开着
just apps add meds remind      # 开启
just apps remove words         # 停用，数据保留
```

改完下次 `just aoa` 生效。临时开关一次用环境变量，如 `AOA_WORDS=off just aoa`。

| 应用 | 做什么 | 入口 | 另外需要 |
| --- | --- | --- | --- |
| [Words](apps/words/README.md) `words` | 按记忆曲线背单词，小学到六级，出题并批改 | `/aoa:words open` | |
| [News](apps/news/README.md) `news` | 调研感兴趣的主题，写成简报，可以定时和朗读 | `/aoa:news open` | `just setup`、Python 3.10+，朗读要 uv |
| 吃药提醒 `meds` | 按计划提醒，记录服药情况 | `/aoa:meds open` | |
| 随手提醒 `remind` | 跟青鸟说一声就建一次性提醒，按洛杉矶时间 | `/aoa:remind` | |
| [归雁](apps/wildgoose/README.md) `wildgoose` | 用双均线看美股和 ETF，只读行情，不下单 | `/aoa:wildgoose` | uv。网页工作台要 bun 和 `just setup` |
| 信使 `mail` | 查阅 Gmail、Outlook、QQ 邮件，起草回复，[逐封授权发送](docs/mail-authorization.md) | `/aoa:mail open` | 邮箱凭据 |
| [应用生成器](apps/app_builder/README.md) `app_builder` | 你说需求，它在后台写新应用或改已有应用，装不装由你定 | 直接跟青鸟说 | `just setup`、git、Codex 订阅 |

新克隆的仓库默认开着 Words 和 News。某个应用出错只会停用它自己，青鸟和其他应用照常，原因见 `/aoa:help`。想自己写应用，看[接入应用](apps/README.md)。

## Telegram

配置好 `context/channels.json`，再用 `just telegram-token` 把机器人的 Token 存进钥匙串，之后 `just aoa` 会自动连上。手机上的命令去掉 `aoa:`，例如 `/help`、`/alwayson`。审批、授权这类操作多数只能在电脑上做。

临时不连用 `AOA_TELEGRAM=off just aoa`。同一个机器人只能由一个青鸟使用。配置和权限见 [Telegram 说明](channels/telegram/README.md)。

## 模型

| 角色 | 查看 | 切换 |
| --- | --- | --- |
| 青鸟，和你聊天 | `just main-model` | `just main-model openai-codex` 或 `deepseek` |
| 豆芽，Words 出题和批改 | `just worker-model` | `just worker-model openai-codex` 或 `deepseek` |

仓库预设都是 `openai-codex/gpt-6.3-astra:medium`，走 Codex 订阅。DeepSeek 按 API 用量计费。要换具体型号，直接改 [main-agent.md](core/models/main-agent.md) 和 [worker-subagent.md](apps/words/models/worker-subagent.md)。青鸟重启后生效，豆芽从下一个任务起生效。

聊天内容、身份文档和相关记忆会发给你选的模型服务商。

## 备份和换目录

所有个人数据都在 `context/`：身份、记忆、会话、应用数据和渠道配置。它们不进 Git，要自己备份。

- **备份**：先 `/quit`，再复制整个 `context/`。不要只复制 `identity.md`，编号、记忆和聊天都在数据库和会话文件里。
- **恢复到原目录**：放回整个 `context/`，运行 `just aoa`。
- **换到新目录**：会话文件 `context/sessions/*.jsonl` 的第一行记着原来的目录（`cwd`）。复制后要把它改成新目录的完整路径，否则旧话题打不开。
- **从 V1 升级**：先备份，再运行 `AOA_IDENTITY=adopt just aoa`。登记中断时用 `AOA_IDENTITY=resume just aoa` 继续。
- **同一份数据只运行一个青鸟**，换目录后别再启动旧的那份。

名字、使命和相处的约定写在 `context/identity.md`，可以随时改，重启后生效。

## 目录

| 位置 | 内容 |
| --- | --- |
| [extensions/main.ts](extensions/main.ts) | Pi 的启动入口 |
| [extensions/web-access](extensions/web-access/index.ts)、[config/pi](config/pi/web-search.json) | 上网工具和它的配置，由 [core/tools/main-agent.md](core/tools/main-agent.md) 决定给不给青鸟 |
| [core](core/) | 身份、目标、记忆、主提示词和主模型 |
| [runtime](runtime/) | 应用装载、会话、心跳、任务和权限 |
| [apps](apps/) | 各个应用，登记在 [installed.json](apps/installed.json) |
| [channels](channels/)、[services](services/) | 终端、Telegram、网页，以及模型、语音和邮件服务 |
| [just](just/)、[tests](tests/) | 启动脚本和测试 |
| `context/` | 你的个人数据 |

青鸟和应用都由 Pi 的扩展加载器加载，代码里引用的 Pi 包就是正在运行的那份 Pi。

## 开发

```sh
just setup      # 只有开发、上网、News、应用生成器和归雁网页工作台需要
just check      # 类型检查
just test       # 离线测试，不调用真实模型
```

运行 `just` 查看全部命令，其中 `verify-*` 是各版本和专题的离线验收。

- 架构：[架构蓝图](docs/architecture/blueprint.md)（先看这篇） · [核心架构](docs/architecture/core-architecture.md) · [会话管理](docs/architecture/session-manager.md) · [图集](docs/archify/README.md) · [早期设计记录](docs/architecture/README.md)，早期文档里的部分文件路径已经变了
- 规格：[命令](docs/specs/commands.md) · [应用解耦](docs/specs/app-decoupling.md) · [热安装](docs/specs/hot-install.md)
- 各版本验收：[V2.0](docs/v2-quickstart.md) · [V2.1](docs/v2.1-quickstart.md) · [V2.1.1](docs/v2.1.1-quickstart.md) · [V2.1.2](docs/v2.1.2-quickstart.md) · [V2.1.3 至 V2.1.5](docs/v2.1.5-quickstart.md)
