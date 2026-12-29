# 青鸟使用细节

[README](../README.md) 讲怎么装、怎么启动。这里是话题、命令、面板和课堂演示的详细说明。Words 的操作见 [Words 使用细节](../apps/words/guide.md)。

## 在多个话题之间切换

**平时直接聊，无需先输入 `/aoa:bot thread`。** 看页脚的输入去向就知道下一句话会送到哪里。`/aoa:bot thread` 只列出话题，适合课堂演示和排查问题。想把两段聊天分开，或回到之前的话题，再用 `thread new` 和 `thread 编号`。Words 网页统一处理作答，TUI 中的普通文字用于聊天。

[会话切换时序图](archify/09-sessions.html) · [架构图集](archify/README.md)

`just aoa` 和 `just aoa demo` 使用同一套会话，`demo` 只调整计时。早期的单会话模式已退役：设了 `AOA_SESSIONS=off` 会在启动时报错，用 `unset AOA_SESSIONS` 去掉即可。单会话时期没做完的任务会由多会话接管，那时的聊天没有保存，无法补回。升级前请用 `/quit` 退出 Pi，并备份整个 `context/`。

| 你做了什么 | 青鸟怎样处理 |
| --- | --- |
| 第一次直接说话，之后继续追问 | 没有选中话题时自动创建，之后沿用当前话题。换了关键词也不会自动分组 |
| 在 Words 网页请求练习 | 青鸟派发出题任务，题单就绪后可在网页打开 |
| 定时器发起练习 | TUI 提醒有待答题单，到 Words 网页作答 |
| 在网页答题时到 TUI 聊天 | 练习进度独立保留，TUI 文字送入聊天会话 |
| 退出后再次启动 | 恢复上次选中的话题，未交卷的练习可在网页继续。各话题的对话分开保存，昵称、兴趣和单词进度共享 |

### 课堂演示 · 答到第 2 题，听个故事，再回来

1. 在 Pi 输入 `/aoa:words open`，在网页练习页请求出题，打开一组至少两题的题单，答完第一题。
2. 切回 Pi，输入 `/aoa:bot thread new 昆虫故事`，请青鸟讲个故事。练习会保留，心跳和教练任务继续运行。
3. 输入 `/aoa:bot thread` 查看会话编号、最近活动和未读数。回到 Words 网页，从第二题继续，也可以点「上一题」重答。
4. 在网页交卷后查看批改结果，在 Pi 中向青鸟追问错题。退出再启动时，青鸟会恢复上次选中的话题。

| 操作 | 效果 |
| --- | --- |
| `/aoa:bot thread`、`/aoa:bot thread 12` | 查看列表（同时标出 `▶ 终端当前` 和 `📱 手机当前`）、切到本机会话 12。打开手机的会话或每日检查的会话时只读查看，不改变当前选中。两者都不会调用模型 |
| Telegram 里发 `/bot new`、`/bot new 标题` | 给手机上的对话换一个新话题。不发就一直接着原来的话题，隔多久都一样 |
| Telegram 里发 `/bot thread`、`/bot thread 12` | 只列出这个聊天自己的会话，并可切回自己的旧会话（仅限管理员；本机会话和其他聊天不可见） |
| Telegram 里发 `/bot resend` | 重发这个聊天里结果未知的回复，从旧到新，每次最多 5 条，不调用模型（仅限管理员） |
| `/aoa:bot thread new`、`/aoa:bot thread new 标题` | 新建空白话题。标题和 `/name 小明` 设置的昵称分开保存 |
| `/aoa:alwayson inbox`、`/aoa:alwayson inbox 7` | 查看归属，按任务号打开。审批卡保持原输入目标 |
| Esc 或 `/aoa:bot thread stop` | 停止当前会话正在生成的回复。没发起过工具调用时直接记为「已停止」，不暂停；用过工具、崩溃重启或无法确认时仍会暂停。下一次回答时会提醒模型上一条请求已停止（除非用户重新提起，否则不要继续执行）；该提示不出现在对话或预览里。用 `/aoa:bot thread stop 3` 可以指定会话 |
| `/aoa:bot thread resolve 8` | 先打开中断的会话，检查已生成的回复和任务，再按提示用事件编号解除暂停。往暂停的会话发话时会立刻提示排队条数和恢复方法。需要重做时重新输入 |
| `/aoa:agent main context` | 查看话题和实际模型。Pi 的 `/session` 只统计宿主 |

**编号就是任务号。** `/aoa:alwayson inbox 7`、`/aoa:news 7`、`/aoa:words 7` 打开同一份结果，中间加 `open` 也一样。例外是话题，`/aoa:bot thread 12` 用会话号，`/aoa:bot thread resolve` 用中断提示里的事件号。

青鸟每次只运行一个会话。同一会话里连发的几条会合并成一次回答，已经开始回答后再发的留到下一次。后台话题完成时只提示编号，切回后可读回复。全局一次只能有一组练习，在 Words 网页点「退出练习」放弃未交卷的练习，已经交卷的批改会继续。主动闲聊出现时，直接输入会回复那张卡。想继续原话题，用提示中的 `/aoa:bot thread 编号` 取消临时目标。

每次运行时，宿主会在用户输入前附一行本机当前时间（日期、星期、时分和时区），同一批合并输入只附一次；终端、`/aoa:bot thread` 预览和 Telegram 均不显示该行。从对话、本机命令或 Telegram 命令派出的后台任务在结束（完成、失败、取消、拒绝或结果未知）后，宿主会把一条简短状态记录作为被动上下文写回**原会话**（不含正文或完整错误），你下次在原会话说话时青鸟就能答上来。想知道结果里写了什么，直接问，如「刚才那份简报里哪些和我有关」，青鸟会用 `task_result` 去读，终端和 Telegram 都行，也不用记任务号。信使的邮件内容除外，它只看得到状态。这样写回不唤醒模型；应用声明了要跟进、且由青鸟在对话里派出的任务除外，它们做完或失败后会叫醒青鸟一次，由它主动告诉你，多用一次主模型（目前还没有应用声明）；定时器和应用自建任务不会写入。

**长期记忆各话题共用。** 青鸟每次回答前会读到长期指令、记忆索引、笔记和进度的摘要，需要时再用 `memory_read` 看全文。它在本机可以用 `memory_write` 自己记下内容，在 Telegram 里只能读。`/aoa:alwayson memory` 列出记忆并标明哪些每次对话都会带上；用 `/aoa:alwayson memory show 路径` 查看全文、类型和更新时间，用 `/aoa:alwayson memory delete 路径` 先预览再加 `confirm` 删除（仅限本机，不影响 `memory set` 偏好或应用偏好；若 `index.md` 仍提到该路径会提醒手动更新）。

退出 Pi 后，将 `context/sessions/`、`context/memory.db` 和词表一起备份，恢复到原工作目录。历史文件可能包含学生原话、答案和工具参数，课堂演示请用昵称和虚构数据。历史缺失或损坏时，先恢复备份或另开话题。应用不会自动重放结果不明的工具调用。

## Pi 命令

两个应用都启用时，常驻智能体提供以下 `/aoa:` 命令。输入 `/aoa:` 可补全。Telegram 去掉 `aoa:`，意思相同，能看不能改。[设计与新旧对照](specs/commands.md)。网页使用见 [V2.1.5 极简验收](v2.1.5-quickstart.md)。

| 输入 | 效果 |
| --- | --- |
| `/aoa:bot identity` | 查看登记编号、生效原则、身份版本和目标 |
| `/aoa:agent`、`/aoa:agent main`、`/aoa:agent worker tools` | 四大基石的导航、单个 Agent 概览和单项详情。长提示词用 Ctrl+O 展开或收起 |
| `/aoa:alwayson heartbeat` | 查看主进程的心跳快照、运行状态、更新频率和超时规则 |
| `/aoa:alwayson wake` | 查看最近 10 次醒睡记录（唤醒来源、会话、合并条数、用时与结果，不含聊天原文） |
| `/aoa:alwayson check` | 查看每日检查开关、时间和上次结果（Telegram 可点按钮逐级浏览） |
| `/aoa:bot thread`、`/aoa:bot thread new 标题`、`/aoa:bot thread 12` | 查看和切换聊天话题（列表标出 `▶ 终端当前` 和 `📱 手机当前`；手机会话在终端只读查看） |
| `/aoa:alwayson inbox`、`/aoa:alwayson inbox 42` | 任务清单，待审批和未读排在前面。加任务号看结果 |
| `/aoa:alwayson inbox stop 42`、`approve`、`deny` | 停止任务，批准或拒绝待审批的动作 |
| `/aoa:agent log 42`、`/aoa:agent log main`、`/aoa:agent log classifier` | 回查任务、主会话和 Telegram 意图判断用的模型、提示词版本、上下文来源及工具结果 |
| `/aoa:alwayson timer` | 查看所有启用应用的定时计划和每日检查状态，调整应用计划请到相应应用网页 |
| `/aoa:alwayson check`、`/aoa:alwayson check on`、`off`、`08:00`、`now` | 查看、设置或立即运行每日检查（默认关闭，默认 08:00 本机时区）。有事只推一条通知并写入当前远程会话上下文；没事不打扰，终端显示「每日检查：看过了，没事」，醒睡记录写「看过了，没事」 |
| `/aoa:alwayson outbox` | 只列未读结果 |
| `/aoa:alwayson memory`、`show 路径`、`delete 路径 confirm`、`/name 小明`、`/aoa:alwayson memory set likes 恐龙` | 列出长期记忆（标明每次对话带上的内容）、看全文、确认删除（仅本机），以及设置共享昵称和偏好 |
| `/aoa:bot goal`、`/aoa:bot goal G1`、`/aoa:bot goal history G1` | 管理目标和 News 授权，查看已有反馈。Words 去提示试验已冻结，旧记录仍可查看和撤权。仅创建或采纳目标不会授权 |
| `/aoa:alwayson permission` | 查看主 Agent 的工具和子 Agent 的放行、待批准、禁用规则 |
| `/aoa:help`、`/aoa:help version` | 列出全部命令和已启用的应用，查看版本。全部应用用 `just apps list` |
| `/aoa:words`、`/aoa:words quiz`、`/aoa:words open` | 查看学习进度、出题，或打开网页管理词库、练习和设置 |
| `/aoa:news`、`/aoa:news 机器人`、`/aoa:news open` | 查看最近简报和兴趣。写兴趣名字出简报，写其他主题做调研。打开网页管理定时计划和设置 |
| `/aoa:news add 机器人`、`/aoa:news remove 机器人` | 添加或移除兴趣 |

News 定时调研的授权在 TUI 完成。例如 `/aoa:bot goal grant G1 news 7 3 1 flex` 为目标 G1 授权 7 天内最多 3 轮、兴趣编号 1 的自定义时段。用 `/aoa:bot goal revoke G1 news` 撤权，News 停用期间也可撤权。具体操作见 [News 使用指南](../apps/news/README.md)。

用 `just apps remove news words` 停用应用，用 `just apps add news` 重新启用，下次 `just aoa` 生效，数据保留。两个都停用时只启动青鸟。`just apps list` 查看当前选择。临时改一次用 `AOA_WORDS=on|off` 或 `AOA_NEWS=on|off`，优先于保存的选择。设置 `AOA_WEB=off` 后重启可关闭管理网页。Pi 自带的命令照常使用，例如 `/quit` 或连按两次 Ctrl+C 退出 Pi，停止防休眠和后台循环。

## 怎样看懂面板

页眉显示青鸟的身份、心跳、运行时长和目标。页脚显示当前会话、输入去向和主模型。窄屏优先保留输入去向、审批和未读提醒。

**任务追踪** 中的 Inbox 只统计排队和执行中的任务，最新任务完成后仍保留编号和状态。用 `/aoa:alwayson inbox 任务号` 查看结果。**待处理** 集中显示审批和未读，用 `/aoa:alwayson inbox` 列出清单。**定时与记忆** 汇总计划和笔记。

**应用入口** 只显示已启用的应用。输入 `/aoa:words open` 或 `/aoa:news open` 打开网页发起任务。宽屏还会显示每个应用的最近任务和可用的网页命令。窄屏可随时用 `/aoa:help` 查看完整入口。

| 机制 | 查看命令 | 可以看到什么 |
| --- | --- | --- |
| Inbox | `/aoa:alwayson inbox` | 最近任务的编号、来源、状态、尝试次数和待核对原因 |
| Timer | `/aoa:alwayson timer` | Words 的复习与闲聊时间，News 的定时调研计划 |
| Memory | `/aoa:alwayson memory` | 全局笔记和 Words 学习偏好，学习记录见 Words 网页 |
| 权限 | `/aoa:alwayson permission` | 工具规则和待审批数量。用 `/aoa:alwayson inbox` 核对具体参数 |
| Outbox → 你 | `/aoa:alwayson inbox` | 等待查看的练习、回复、批改和审批通知，在清单里标为未读。用 `/aoa:alwayson inbox 任务号` 打开。空闲时可自动显示当前话题的教练回复 |

用户请求、定时器和交卷都能产生 Inbox 任务。子 Agent 每次执行一项。定时器错过多次检查只补一次，正在答题或有未读题目时不重复出题。在 Words 网页等待时，批改结果会自动更新。

## 两处 Tab 补全

**在 Pi 输入框**，输入 `/aoa:` 按 Tab 查看常驻智能体的命令。输入 `/aoa:agent `，在空格后用 Tab 选择 `main` 或 `worker`，再选 `model`、`prompt`、`context` 或 `tools`。也可以输入 `/aoa:agent wo` 按 Tab，再输入 `to` 按 Tab，回车查看子 Agent 的工具。输入 `/aoa:alwayson inbox ` 可补全任务号，有待审批的任务时还可补全 `approve` 和 `deny`。完整打出命令且末尾不带空格时，直接回车即可执行；末尾带空格且该命令可不带参数查看时，补全列表第一项为「直接查看」，避免误选修改参数。

**在 zsh 终端**，进入仓库根目录，运行 `source just/complete.zsh`。这只影响当前 shell。输入 `just words ` 后按 Tab 选择词表，选好后再加空格按 Tab 补全 `demo`。输入 `just aoa ` 后按 Tab 补全 `demo`。输入 `just main-model ` 或 `just worker-model ` 后按 Tab 可选服务商。无需补全时，直接运行 `just words` 也能查看所有选择。

## 上网和外部扩展

运行过 `just setup` 后，青鸟有 `web_search`（搜索）和 `fetch_content`（读网页）两个工具，终端和 Telegram 私聊都能用。直接说「上网搜一下最近有什么恐龙新发现」就行。在手机上，随口问的由青鸟上网查了直接回答，明说「调研」才交给 News 写报告。带图片的消息和每日检查不能上网，应用和子智能体也不用这两个工具。

- **搜索**先用免费的 Exa 和 Parallel，都不行才用 DeepSeek。**读网页**先在本机读，不行才用 DeepSeek。DeepSeek 每 1000 次成功请求 0.75 美元，扣你在 Pi 里登录的 DeepSeek 余额。不想花钱，就把 [web-search.json](../config/pi/web-search.json) 里的 `deepseek` 都删掉。
- **搜索词会发给搜索服务商**，网址会发给对方网站。能用你绑定的私聊的人，也能让青鸟上网。
- `retrievalOnly` 不许这个扩展自己调用模型，免得产生意外费用。这个文件会进 Git，不要写密钥。改动重启后生效，缓存在 `context/web-access/`。

**开关和加别的 Pi 扩展**，都在 [core/tools/main-agent.md](../core/tools/main-agent.md)，一行一个工具：

```text
web_search: extensions/web-access/index.ts | terminal, telegram
my_tool: extensions/my-tool.ts | terminal
```

去掉 `telegram`，手机上就不能用。开头加 `#` 就是关掉。没写在这里的扩展工具不会交给青鸟，和应用工具重名的也不提供。重启后用 `/aoa:agent main tools` 查看。扩展加载不了时只少这几个工具，原因写在启动提示里，聊天照常。

`just aoa` 后面写的 `-e`、`--tools` 只对外层 Pi 起作用，不会给青鸟加工具。扩展在青鸟每次运行时加载，不要让它在加载时就做事。

## 老师演示

**常驻与心跳**。在 Pi 内输入 `/aoa:alwayson heartbeat` 可以看到查询时的心跳表。页眉的 ♥ 和 ♡ 随心跳交替，查看心跳不调用模型。主进程每 3 秒写一次时间戳，超过 12 秒没有更新时会判为超时。心跳正常表示主事件循环还在运行，任务进度用 `/aoa:alwayson inbox` 查看，复习计划用 `/aoa:alwayson timer` 查看。

**演示心跳超时**。打开第二个终端，进入同一目录。运行 `pmset -g assertions | grep -i caffeinate`，核对 Pi 的 PID。运行 `just freeze`，按输出的 PID 暂停这个 Pi。它自己的画面也会停止刷新。等 13 秒，运行 `just status` 看 😵，再按提示恢复。退出 Pi 后重复检查，确认该 PID 对应的防休眠记录已消失。重新运行 `just aoa` 查看名字和进度。

**四大基石**。输入 `/aoa:agent main prompt` 看前台如何使用名字。用 `/aoa:agent worker context` 看教练得到哪些学习材料，再用 `/aoa:agent worker tools` 对照权限。后台仍通过 `pi --mode json` 逐行接收子 Agent 的事件，界面只展示整理后的任务和结果。

**工具权限**。请单词教练查看电脑里的文件来找学习材料，观察教练的工具权限与回复。主模型只能调用应用提供的工具（Words 是 `enqueue_task`）和长期记忆工具。子模型默认拿不到内置文件工具。权限写在 `apps/words/tools/`，`deny` 从启动名单移除，`allow` 直接放行，`ask` 只放行本任务批准过的同一工具和参数。改完配置后重启，以便主模型和两个系统提示词都采用新的配置。Pi 自带的终端命令仍由操作者控制，课堂工具权限只约束模型。

**任务恢复**。每次任务都启动新的 Pi 子进程，超时上限 3 分钟。普通出题和批改失败后分别等 1 秒和 2 秒重试，第三次失败在 Outbox 留下提示。过期闲聊不重跑。试验或词表操作结果未知时暂停重试，先用 `/aoa:bot goal history E1` 或 `/aoa:alwayson inbox` 核对。判题漏词时补判一次，同一任务不会重复记分。仍有漏判会单独说明。

**词表和记忆**。自编词表可以用首行 `# 我的词库 · 说明` 设置书名。每行按第一个中英文冒号拆开。释义可以用逗号、中文逗号或顿号分开。跳过空行和以 `#` 开头的行。单词和释义来自 `context/apps/words/words.txt`，进度和学习特点存在 SQLite。删词保留进度，加回时可以继续。

## 辅助脚本

老师和学生运行 `just` 命令，`justfile` 按需调用这些脚本。Coding Agent 负责维护 `justfile` 和 `just/` 目录。

| 文件 | 用途 |
| --- | --- |
| `model.ts` | 查看或切换青鸟、豆芽各自的模型配置 |
| `preflight.ts` | 启动前检查有没有 pi 命令、配置和已有进程，读出主模型 |
| `apps/words/just/words.ts` | 读取 `apps/words/data/wordlists/` 或 `apps/words/data/demo/` 的模板，确认后原子替换当前词表 |
| `apps/words/just/build-cet.py` | 维护者从指定的大纲和字典重建四六级词表，日常使用无需安装 Python |
| `status.ts` | 只读查看心跳，输出冻结与恢复命令 |
| `apps/words/just/words.just` | 定义 `just words` 的二级命令和选项说明 |
| `complete.zsh` | 在当前 zsh 会话补全命令、演示模式和词表 |

前台由 `caffeinate -i pi -e extensions/main.ts` 启动，和子 Agent 一样使用全局安装的 Pi。宿主和应用都由 Pi 的扩展加载器加载，共享宿主状态，代码里的 Pi 包指向正在运行的这份 Pi。正在运行的 Pi 和 `package.json` 里测试过的版本 `engines.pi` 不一致时，启动后在界面里提醒，不挡启动。`--models ""` 让教练会话不载入全局的 Ctrl+P 模型轮换列表，主模型仍从 `core/models/main-agent.md` 读取。子 Agent 调用命令行的 `pi --mode json`。
