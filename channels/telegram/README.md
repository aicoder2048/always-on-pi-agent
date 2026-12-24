# 在 Telegram 上使用青鸟

Telegram 和 TUI 共同连接到青鸟宿主。停用或移走任意应用后，管理私聊仍能查看宿主状态、与青鸟对话和使用已启用的应用。Pi 退出时停止收发。

## 架构：统一意图与命令层

Telegram 渠道在传输层和宿主/应用执行层之间接入了**统一动作注册表 + 混合自然语言路由**（`runtime/telegram-actions.ts`、`runtime/telegram-router.ts`）：

1. **同一套规范执行管线**：无论是斜杠命令（如 `/news 人形机器人`）还是自然语言（如「帮我调研一下人形机器人最新进展」），最终都归一化为同一个规范动作，共享同一套权限校验、参数校验、确认门禁、幂等去重与审计日志（`telegram_intent_audit`）。
2. **两级自然语言路由**：
   - **一级确定性规则路由**（0 延迟、0 Token、离线可测）：直接匹配清晰的中英文请求并提取参数；对模糊请求（如同时启用 Words 和 News 时发「看看进度」）给出内联按钮消歧；对高风险写操作（如自然语言「删除兴趣 2」「每 2 小时调研一次」）要求一键确认或回复「确认/取消」。
   - **二级模型分类器**（`IntentClassifier`，已启用，用当前主模型，异步非阻塞、无工具权限，最长 15 秒，超时或出错就转为聊天；只处理已开启远程对话的管理私聊，每条没匹配上的话多一次模型调用；一次收到几句时当作聊天，不逐句判断；带参数的命令都先请你确认）：仅从当前已启用应用的动作清单中选择候选动作，结果仍须经过同一套权限、参数与确认校验。
3. **隔离对话兜底与轻量已读反馈**：配置启用后默认开启远程对话（`chat: true`），未命中结构化动作的日常对话进入独立的远程私聊会话（只有应用在 `remoteTools` 中开放的工具和只读的长期记忆，与本机 TUI 话题隔离）；可通过配置文件 `"chat": false` 或 `AOA_TELEGRAM_CHAT=off` 关闭。未知斜杠命令和本机独占审批命令绝不进入模型对话。收到自由对话或异步意图识别消息时，宿主直接在原消息下添加 `👀` 表情回应（`setMessageReaction`）并触发原生「正在输入」状态（`sendChatAction`），不再发送多余的「已收到，正在处理」文本气泡。

## 已有机器人

先退出使用同一个机器人的其他程序，并确认机器人未使用 Webhook。一个 Bot 只由一个宿主轮询。升级前在停机状态下备份工作区的 `context/`。

1. 将原来的 `channels.json` 放在项目的 `context/channels.json`，或用 `AOA_CHANNELS` 指定路径。保留原 macOS 钥匙串项目，无需重复录入 Token。
2. 在项目目录直接执行 `just aoa`：只要配置文件存在且未设置 `"enabled": false`，宿主会自动开启 Telegram 渠道与管理私聊对话（若需本次临时关闭，运行 `AOA_TELEGRAM=off just aoa`；课堂演示 `just aoa demo` 默认设置 `AOA_TELEGRAM=off` 以免争抢线上 Bot 轮询）。
3. 在终端输入 `/aoa:alwayson`。等渠道显示「Telegram 收件与回执已开启」，宿主会自动同步当前启用能力的 Bot 命令菜单。同步失败会自动再试，从 60 秒后开始，间隔逐次加倍，最长 1 小时（设置 `AOA_TELEGRAM_MENU=off` 可关闭自动同步）。再从管理私聊发 `/help`、`状态怎么样` 或 `/alwayson`。首次接入新工作区会跳过积压消息。
4. 要单独验证宿主，退出 Pi 后运行 `AOA_NEWS=off AOA_WORDS=off just aoa`（若配置里写了 `"enabled": false`，可加 `AOA_TELEGRAM=on` 覆盖）。此时 `/help` 和 Bot 菜单仅包含宿主功能，已停用应用的自然语言和命令均不可用。

**命令菜单与多级按钮导航**：Telegram 输入 `/` 时弹出的命令菜单仍只支持一级；发送 `/alwayson`、`/bot`、`/agent`、`/news` 时，回复下方附带最多三级内联按钮（每屏最多 8 个功能按钮，超过时分页，二级和三级带「← 返回」）。按钮数据不超过 64 字节且不携带标题、记忆路径或聊天原文；点击时在原消息上原地更新（`editMessageText`），若消息无法修改则退回补发一条新消息；内容无变化时不报错也不重发。停止任务等有后果的操作需点一次确认；本机独占操作不提供按钮，伪造按钮会被拒绝。应用推送、提醒和聊天回复不会被导航编辑改动；吃药提醒（`meds`）原有的按钮行为与外观保持不变。

**管理私聊文字对话**　配置启用后默认开启。管理员发出的明确指令仍优先由规范动作层直接执行，其余自由对话交给主模型并经 Telegram 发回原私聊。聊天回复会把标题、粗体、行内代码、代码块和 `http`/`https` 链接转成 Telegram `entities` 发送（不使用 `parse_mode`，未配对符号保持原样，解析异常时退回纯文本）；应用推送与命令卡片保持不变。如果一条回复来自非当前会话（例如提问后切到了新话题），发送时会在开头注明 `〔来自 #编号 标题〕`（重发时「重发」在第一行，来源在第二行，排版偏移自动后移；切回原会话则不加）。本机用 `/aoa:bot thread` 查找「📱 手机当前」，再用 `/aoa:bot thread 编号` 只读预览，终端继续向原话题发送输入。连发的几条会合并成一次回答，手机只收到一条回复。对话一直接着同一个话题，发 `/bot new [标题]` 才换新的，发 `/bot thread` 只列出这个聊天自己的会话，发 `/bot thread 编号` 可切回这个聊天自己的旧会话（目标暂停时会提示回本机处理，同一次暂停只提示一次）。如果回复发送时结果未知（超时、`ECONNRESET`、返回无法识别或发送中退出），程序不会自动重发；只对建立连接之前的错误自动重试。连续 3 次没发成（含连接错误或被 Telegram 明确拒绝）也会保留原文并计入待处理。等 Telegram 恢复后，聊天里会合并提示一次 `有 N 条回复可能没送到。发 /bot resend 重看。`，管理员发 `/bot resend` 可按从旧到新重发最多 5 条（不调用模型，每次重发都从原消息重新生成，已处理的提醒不再发送，过期按钮会自动刷新或移除）；重发成功或无需再发后，状态里的「投递失败或结果未知」计数会自动归零。发送成功的消息不在 `telegram_events` 里保留正文。没发成或结果未知的会保留，供重发使用。从管理私聊派出的任务结束后，宿主会把简短状态记录写回**原会话**作为被动上下文（不唤醒模型，不另发通知；应用声明了要跟进、且由青鸟在对话里派出的任务除外，青鸟会被叫醒一次，并把回复发到手机），已完成或失败的任务会附上通用查看命令（手机发 `/alwayson inbox 编号`，终端用 `/aoa:alwayson inbox 编号`；结果未知的提示回终端核对）。远程聊天默认只能读长期记忆（`memory_list`、`memory_read`），不能写。应用的工具要在 `app.json` 的 `remoteTools` 中逐个开放，用 `/aoa:alwayson permission` 查看。若只想保留宿主命令而不开启自由对话，可在 `channels.json` 中设置 `"chat": false` 或运行时加 `AOA_TELEGRAM_CHAT=off`；设了 `"chat": false` 时也可用 `AOA_TELEGRAM_CHAT=on` 临时开启。

## 命令与自然语言示例

| 归属 | 规范斜杠命令（含兼容别名） | 自然语言示例 | 权限与边界 |
| --- | --- | --- | --- |
| 青鸟宿主 | `/help`（`/start`） | 「你能做什么」「帮助」 | 管理员 · 附快捷内联按钮 |
| 青鸟宿主 | `/alwayson` | 「状态怎么样」「青鸟在线吗」「心跳正常吗」 | 管理员 · 汇总心跳、任务与已启用应用 |
| 青鸟宿主 | `/bot identity`、`/bot goal`、`/help` | 「你是谁」「看看长期目标」「有哪些应用」 | 管理员 · 只读 |
| 青鸟宿主 | `/bot thread`、`/bot thread 12`、`/bot new [标题]` | | 管理员 · 仅限这个聊天自己的会话。不列出本机会话，切到本机或他人会话均回「找不到这个会话」。`/bot` 和 `/agent` 也不显示本机会话的标题。关闭自由对话后，`/bot thread` 回「远程对话未开启，手机上没有话题可以查看或切换。」 |
| 青鸟宿主 | `/bot resend` | | 管理员 · 重发这个聊天里结果未知的回复，从旧到新，每次最多 5 条，不调用模型 |
| 青鸟宿主 | `/alwayson inbox`、`outbox`、`timer`、`wake`、`memory`、`memory show 路径`、`check`、`permission` | 「最近有什么任务」「有未读输出吗」「有什么待审批」「看看定时任务」 | 管理员 · 只读。`wake` 显示最近 10 次醒睡记录，不含聊天原文。`memory show 路径` 可查看全文。`check` 查看每日检查开关、时间和上次结果（`on`/`off`/`HH:MM`/`now` 仅限本机）。收到不支持的参数会回复用法 |
| 青鸟宿主 | `/alwayson inbox 335`、`/alwayson inbox stop 335` | | 管理员 · 查看任务结果或停止任务，**不改变本机未读状态**。Words 的题目和批改也会发来。只限已接入 Telegram 的应用 |
| Words | `/words`（`/words status`）、`/words review` | 「看看背单词进度」「还有多少单词要复习」 | 管理员 · 仅 Words 启用时可见 |
| Words | `/words quiz`、`/words open` | 「给我出一套单词题」「打开单词网页」 | 管理员 · 网页仅限本机回环访问 |
| News | `/news 主题` | 「帮我调研人形机器人最新进展」「research solid state batteries」 | **白名单私聊 & 管理员** · 消耗模型额度。管理员写已关注的兴趣名字时出简报，自然语言说「调研」时始终做调研 |
| News | `/news`、`/news 335` | 「查看最新简报」 | 管理员 · 只读。`/news` 带「最近简报」「兴趣清单」按钮，点击后在原消息上逐级查看并保留网页阅读按钮；手打命令照常可用 |
| News | `/news 简报`、`/news 兴趣 1` | 「跑一次新闻简报」「按兴趣 1 调研」 | 管理员 · 消耗模型额度 |
| News | `/news add 机器人`、`/news remove 机器人` | 「看看新闻兴趣」「添加兴趣 固态电池」「删除兴趣 2」 | 管理员 · 自然语言删除需二次确认 |
| News | `/news timers ...` | 「查看新闻调研时段」「暂停新闻定时调研」「每 2 小时调研一次」 | 管理员 · 仅限已有本机授权范围内 |
| News | `/news status` | 「News 状态怎么样」 | 管理员 · 只读 |
| 第三方应用 | `/<appId> [子命令] [参数]` | 「用 hello 早上好」或应用声明的关键词 | 管理员 · 需显式授权 `telegram` 能力 |

**写法与终端一致**：终端命令去掉 `aoa:` 就是 Telegram 命令，直接粘贴 `/aoa:news 335` 也能用。`open` 可写可不写。不认识或不能执行的命令会向管理私聊说明，其他账号不回应。旧命令已全部去掉，[新旧对照](../../docs/specs/commands.md#5-旧命令)。

**本机独占安全边界**：青鸟自身的内容能看，不能改。批准/拒绝工具调用（`/aoa:alwayson inbox approve 任务号`）、授予或撤回长期授权、修改目标和记忆（`/aoa:bot goal`、`/aoa:alwayson memory set`、`/aoa:alwayson memory delete`）、解除会话暂停与停止任务（`resolve`、`stop`）、查看聊天原文（`/aoa:agent last`、`/aoa:agent log`）均严格限制在本机终端执行。唯一新增的远程会话操作是管理员在 `/bot thread 编号` 中切回**这个聊天自己的**旧会话。Telegram 发送 `/approve`、`/grant` 或自然语言「帮我批准任务 1」「授权 news 7 天」会被直接拦截并提示回到本机处理。

**在手机上安装应用**：开启[应用生成器](../../apps/app_builder/README.md#哪些能在手机上装)后，管理私聊可以点按钮安装、更新或退回应用，一并准许卡片上列出的能力。每次都要点，有高风险写法的还要发动态验证码，先在本机用 `just app-code` 设置。

## 第三方应用接入

在应用 `app.json` 的 `channels`、`capabilities` 和 `apps/installed.json` 的 `allow` 中加入 `"telegram"`：

- **最简方式**：导出 `telegram(args, api): string`，自动注册 `/<id>`、Bot 菜单项以及「用 `<id>` …」自然语言触发。
- **声明式多动作方式**：导出 `telegramActions: AppTelegramAction[]`，声明子命令、描述、自然语言关键词/示例与是否需要二次确认，无需修改宿主或渠道代码。

两种方式都只有 `/<id>` 一个菜单入口，子命令写在它后面。

## 新建配置

把 [示例](channels.example.json) 复制到 `context/channels.json`，仅允许本机账户读写。不要提交此文件或把 Token 写入文件。所有编号都用带引号的数字。

- `enabled`：可选布尔值，默认 `true`。设为 `false` 时保留配置但静默关闭 Telegram（不读取钥匙串、不联网）；可用 `AOA_TELEGRAM=on` 临时覆盖。
- `chat`：可选布尔值，默认 `true`。设为 `false` 时仅提供宿主与应用命令，不开启自由文字对话；可用 `AOA_TELEGRAM_CHAT=on|off` 覆盖。
- `chatIds`：允许使用机器人的私聊账号列表，只接受本人直接发送的私聊文本或本人点击的内联按钮。
- `interestChatId`：管理者账号，必须在白名单内。单账号时可省略；多账号未指定时无管理者。
- `notify: true`：开启回执、通知、命令菜单与管理权限；省略或设为 `false` 时仅接收白名单的主题调研，不回信。
- `keychainBotId`：Token 冒号前的机器人编号，运行 `just telegram-token` 写入钥匙串；也可省略并用 `TELEGRAM_BOT_TOKEN` 提供。
- `tailscaleReports`：可选，仅在 News 和通知都开启时启动简报私有站点。简报生成后会先按需发布 HTML 归档再推送带「📖 阅读完整报告」按钮的通知；若启动时 Tailscale 未连接，会自动重试并在恢复连接后自动上线。

## 兼容和排查

一条消息处理出错时，青鸟会先重试一次。再出错就跳过这条，后面的消息和其他应用不受影响。青鸟会在原聊天里提示重发，终端也会提示。

按配置自动启用，并支持环境变量覆盖：

- `AOA_TELEGRAM=off` 优先级最高，直接关闭 Telegram（同时覆盖 `context/channels.json`）。
- `AOA_NEWS_TELEGRAM=on` 和 `AOA_NEWS_CHANNELS` 已退役。只设了旧变量时，青鸟照常启动但不连接 Telegram，并提示改法：把配置放到 `context/channels.json`，或用 `AOA_CHANNELS` 指定路径。已经设了对应新变量（`AOA_TELEGRAM`、`AOA_CHANNELS`）时忽略旧变量。原来的「仅 News」没有等价开关，要收窄范围可设 `AOA_TELEGRAM_CHAT=off` 关闭自由对话。
- 按 `AOA_CHANNELS` → `context/channels.json` 查找配置文件：文件不存在且未显式设 `AOA_TELEGRAM=on` 时静默未配置；文件存在且 `enabled !== false`（或显式设 `AOA_TELEGRAM=on`）时自动连接。
- `just aoa demo` 默认导出 `AOA_TELEGRAM=off`，防止演示实例抢占线上 Bot 轮询；需要时可显式传入 `AOA_TELEGRAM=on just aoa demo`。

运行 `just verify-telegram` 可使用模拟 Bot 离线验证路由、自然语言解析、权限边界、旧表迁移与收发去重。
