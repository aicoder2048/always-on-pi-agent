# 第 1 课 · 常驻单词教练

青鸟在终端里接收请求、管理会话和审批。打开 Words 网页继续练习，或在 News 网页委托调研。豆芽批卷时，你仍可与青鸟聊天。

**图片**　在青鸟终端按 Ctrl+V 粘贴截图，或在 Telegram 管理私聊发送照片并附上问题。用 `/aoa:image show` 或手机上的 `/image show` 取回当前话题最近的图片。详见[发图、取图和共享目录](docs/images.md)。

**Telegram 渠道**　配置好 `context/channels.json` 后直接运行 `just aoa` 即可自动开启（含管理私聊对话），临时关闭用 `AOA_TELEGRAM=off just aoa`，`just aoa demo` 默认关闭。用 `/aoa:alwayson` 查看渠道状态，从管理私聊发 `/help`。停用 News 后仍可使用宿主。详见[配置、远程聊天与验收](channels/telegram/README.md)。

**News 调研技能**　`just aoa` 默认启用两个应用。输入 `/aoa:news open`，在调研页轮换已保存的兴趣，或填写“人形机器人”等主题委托一次调研。默认用 last30days 检索四个公开来源，需要 Python 3.10+。Agent Reach 按需开启。新简报默认用 `uvx edge-tts` 将朗读文本交给微软晓晓合成。可用 `AOA_NEWS_TTS=off just aoa` 关闭。运行 `just verify-news-skills` 离线验证。[使用指南和授权迁移](apps/news/README.md)

**V2.1.3 至 V2.1.5**　[极简验收](docs/v2.1.5-quickstart.md) · [交互设计](docs/architecture/v2.1.3-v2.1.5-interaction-plan.md)。运行 `just verify-v215` 离线验证独立控制台、跨端答题和并行调研。

**归雁**　双均线看盘，默认停用，用 `just apps add wildgoose` 开启。在 Telegram 发 `/wildgoose` 看自选股，发 `/wildgoose NVDA` 看一只股票的趋势、打法和关键价位。需要 uv。电脑上用 `just wildgoose` 打开网页工作台，看 K 线图、回测和练习，需要 bun。[使用指南](apps/wildgoose/README.md)

**应用解耦**　青鸟不认识任何一个应用，Words、News 和第三方应用走同一份契约。[接入应用](apps/README.md) · [设计与结果](docs/specs/app-decoupling.md)。运行 `just verify-plugins` 离线验证移走、停用、越权和旧库升级。应用没通过自己的启动前检查时，青鸟照常启动，用 `/aoa:help` 或 `/aoa:<应用>` 看原因。

**V2.1.2**　[极简验收](docs/v2.1.2-quickstart.md) · [应用登记](apps/README.md) · [架构与迁移](docs/architecture/v2.1.2-app-boundaries.md)。运行 `just verify-v212`，验证移走两个应用后青鸟仍能恢复会话，装回后保留进度并遵守撤权。

首次升级前退出 Pi，备份整个 `context/`、旧的 `models/` 和外部渠道配置。应用解耦会升级数据库，升级后旧代码打不开它，回退时要把代码和 `context/` 备份一起恢复。应用首次启用时复制并校验旧文件，原件保留。新旧内容冲突时先核对两份文件再重启。

**V2.1.1**　News 支持多源调研、定时简报、网页检索、朗读和 Telegram。用 `just verify-v211` 离线检查，用 `just verify-v211 demo` 直接试读、试听。[极简验收与配置](docs/v2.1.1-quickstart.md) · [迁移范围](docs/architecture/v2.1.1-news.md)。

**V2.1**　运行 `just verify-v21` 离线验证主动探索和多应用共存。授权、暂停和真实模型验收见 [V2.1 极简验收](docs/v2.1-quickstart.md)。

**V2.0**　用 `just verify-v2 autonomy` 观察主模型怎样根据反馈提出试验，每题最多调用两次。用 `just verify-v2 autonomy list` 查看可选案例，`just verify-v2` 运行全部离线检查。见[极简验收指南](docs/v2-quickstart.md)。Words 的反馈、规划与去提示试验现已冻结，只在这套验收里运行。

## 启动

在 macOS 上准备 Node.js 24.14 或以上版本、Python 3.10+（News 调研）、just 和 Pi 1.10.0。第一次在本仓库运行以下命令。已有 Pi 并登录过订阅账号时，跳过对应步骤。

```sh
npm install -g @earendil-works/pi-coding-agent@1.10.0
npm ci
just list
```

运行 `just` 或 `just list` 查看所有命令。仓库预设青鸟和豆芽都用 DeepSeek。配置好对应服务商的凭据后，用 `just aoa` 启动。如果使用 OpenAI 订阅，先运行 `pi auth login openai-codex`，再用 `pi --offline --list-models openai-codex` 核对可用模型，按下文切换需要的角色。

首次启动会提示选择。新目录用 `AOA_IDENTITY=create just aoa`。已有 V1 数据时，先退出 Pi 并备份完整的 `context/` 和模型配置，再用 `AOA_IDENTITY=adopt just aoa`。登记中断时按提示核对文档，用 `AOA_IDENTITY=resume just aoa` 继续。此后运行 `just aoa`。身份文档 `context/identity.md` 可编辑，重启后生效。

恢复备份时先停机，保留原目录，在原路径还原整套文件。用 `AOA_WORDS=off AOA_NEWS=off just aoa` 核对上次心跳、`/aoa:bot goal` 和 `/aoa:alwayson inbox`，必要时用 `/aoa:bot goal revoke G1 words` 撤权，再启用 Words。完整旧备份会带回当时的授权。只运行一份活动副本，跨机器没有互斥。

Pi 的 `--offline` 跳过启动时的联网检查，实际出题和聊天仍需联网并使用订阅额度。身份文档、所选反馈及相关目标、名字、学习特点、相关词汇和答案会按任务发给所选模型，课堂上用昵称和虚构例子。

| 终端命令 | 何时检查到期词 | 复习间隔 | 主动闲聊的默认频率 |
| --- | --- | --- | --- |
| `just aoa` 或 `just always-on-agent` | 每天当地时间 19:00 | 天 | 每 2 小时 |
| `just aoa demo` 或 `just always-on-agent demo` | 每分钟 | 分钟 | 首次 30 秒后，之后每 2 分钟 |

课堂演示用 `just aoa demo`，答错的词 1 分钟后到期，首次答对的词 2 分钟后到期。

切换时先在 Pi 输入 `/quit`，再从终端启动。两种模式共用词表和学习记录，切换时会调整定时复习、主动闲聊和之后判题的间隔。已经排好的单词到期时间保持不变。两个定时器分别保留暂停状态。

如果以前设置过 `AOA_UNIT=minute`，运行 `unset AOA_UNIT` 恢复按天的默认值。`demo` 优先于环境变量。

## 查看和切换模型

在终端分别设置两个角色。不带参数只查看当前文件里的配置。

| 角色 | 查看 | 切到 DeepSeek | 切到 OpenAI Codex |
| --- | --- | --- | --- |
| 青鸟（主模型） | `just main-model` | `just main-model deepseek` | `just main-model openai-codex` |
| 豆芽（教练） | `just worker-model` | `just worker-model deepseek` | `just worker-model openai-codex` |

命令只切换对应文件里的模型行。[青鸟](core/models/main-agent.md) 和[豆芽](apps/words/models/worker-subagent.md) 可分别设置。两个文件都预留了 `deepseek/deepseek-flash:high` 和 `openai-codex/gpt-6.3-astra:medium`。可以直接修改各行的型号和思考级别，保留每个服务商一行，用 `#` 注释未选中的那行。切换命令不登录账号，也不检查账号是否有权使用该型号。

青鸟在下次启动时读取新配置。用 `/quit` 退出再运行 `just aoa`，用 `/aoa:agent main model` 核对。豆芽从下一个任务开始使用新配置，用 `/aoa:agent worker model` 查看。模型文件受 Git 跟踪，提交前请检查本地选择。

## 在多个话题之间切换

**平时直接聊，无需先输入 `/aoa:bot thread`。** 看页脚的输入去向就知道下一句话会送到哪里。`/aoa:bot thread` 只列出话题，适合课堂演示和排查问题。想把两段聊天分开，或回到之前的话题，再用 `thread new` 和 `thread 编号`。Words 网页统一处理作答，TUI 中的普通文字用于聊天。

[会话切换时序图](docs/archify/09-sessions.html) · [架构图集](docs/archify/README.md)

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

每次运行时，宿主会在用户输入前附一行本机当前时间（日期、星期、时分和时区），同一批合并输入只附一次；终端、`/aoa:bot thread` 预览和 Telegram 均不显示该行。从对话、本机命令或 Telegram 命令派出的后台任务在结束（完成、失败、取消、拒绝或结果未知）后，宿主会把一条简短状态记录作为被动上下文写回**原会话**（不含正文或完整错误），你下次在原会话说话时青鸟就能答上来。这样写回不唤醒模型；应用声明了要跟进、且由青鸟在对话里派出的任务除外，它们做完或失败后会叫醒青鸟一次，由它主动告诉你，多用一次主模型（目前还没有应用声明）；定时器和应用自建任务不会写入。

**长期记忆各话题共用。** 青鸟每次回答前会读到长期指令、记忆索引、笔记和进度的摘要，需要时再用 `memory_read` 看全文。它在本机可以用 `memory_write` 自己记下内容，在 Telegram 里只能读。`/aoa:alwayson memory` 列出记忆并标明哪些每次对话都会带上；用 `/aoa:alwayson memory show 路径` 查看全文、类型和更新时间，用 `/aoa:alwayson memory delete 路径` 先预览再加 `confirm` 删除（仅限本机，不影响 `memory set` 偏好或应用偏好；若 `index.md` 仍提到该路径会提醒手动更新）。

退出 Pi 后，将 `context/sessions/`、`context/memory.db` 和词表一起备份，恢复到原工作目录。历史文件可能包含学生原话、答案和工具参数，课堂演示请用昵称和虚构数据。历史缺失或损坏时，先恢复备份或另开话题。应用不会自动重放结果不明的工具调用。

## 试试青鸟主动闲聊

输入 `/aoa:words open`，在网页的「设置」中查看主动闲聊规则、下次时间。想马上试试，点「现在试聊」，然后留空 TUI 输入框。条件满足时，Timer 向 Inbox 提交一条 `smalltalk` 任务。子 Agent 生成一句话，经 Outbox 自动显示在 TUI 对话里。直接打字就能接着聊。

**Outbox 里还有练习题，也想听青鸟说话？** 在主动闲聊的触发条件中选择「宽松」，再点「现在试聊」。练习题仍保留为未读，可到练习页打开。「严格」按默认规则运行，未读输出会挡住闲聊。

在「闲聊间隔」中填写整数分钟数（1–1440），点「保存间隔」。例如填 5 表示每 5 分钟一次，填 120 表示每 2 小时一次。点「恢复默认」恢复当前模式的默认频率。日常和演示模式分别保存规则和频率，重启后仍然生效。

你在输入或答题时，青鸟会跳过本轮闲聊。如果有任务排队、执行或等待审批，或者有其他未读输出，也会跳过。复习出题优先，错过的闲聊不补发。在网页的「主动闲聊」中可暂停并取消尚未展示的闲聊，恢复时重新计时。「定时复习」可独立暂停或恢复。两种模式共用暂停状态。TUI 的 `/aoa:alwayson timer` 查看全局定时计划。

闲聊默认开启，每次生成会使用模型额度。子 Agent 收到当前时间、昵称、`/aoa:alwayson memory set words.likes 恐龙` 保存的 Words 兴趣和最近三条闲聊，所有工具均禁用。前台展示卡片不会再次调用模型。用 `/aoa:alwayson inbox` 查看任务，带任务号回查详情。

## 先试一组题

1. 在 Pi 输入 `/name 小明`，再输入 `/aoa:alwayson memory set words.likes 恐龙` 记录学习兴趣。青鸟的全局兴趣可用 `/aoa:alwayson memory set likes 恐龙` 单独保存。
2. 输入 `/aoa:words open`。在网页点「练习」→「请求出题」。青鸟根据当前词表和进度选出最多 5 个词。在 Inbox 看任务号，题单就绪后点「打开题单」。
3. 逐题填写答案，点「保存并下一题」，最后一题点「保存并交卷」。不会的题可点「跳过」，用「上一题」重答；点「退出练习」放弃尚未交卷的这一组。
4. 在网页看交卷任务号和批改结果，在 Pi 用 `/aoa:alwayson inbox 任务号` 回查模型、提示词和执行记录。豆芽批卷时仍可以在 TUI 与青鸟聊天。
5. 点「学习进度」，对照本册轮次、下一次复习时间和上次错误。另开终端运行 `just prompt`，查看最近一次装配的提示词。
6. 在课堂副本的「词库」页添加临时词 demofox，填写释义“演示用词”并保存。点该词的「删除」，确认申请。切回 Pi 输入 `/aoa:alwayson inbox` 核对动作，用 `/aoa:alwayson inbox approve 任务号` 批准，或用 `/aoa:alwayson inbox deny 任务号` 拒绝。回到网页检查词表和删除记录。

## 单词朗读

输入 `/aoa:words open`，在「词库」中搜索单词并点击「朗读」。网页使用浏览器的美式英语语音朗读功能，是否可用取决于浏览器和系统的语音支持。旧版的发音缓存仍保留在 `context/apps/words/audio/`。

## 两处 Tab 补全

**在 Pi 输入框**，输入 `/aoa:` 按 Tab 查看常驻智能体的命令。输入 `/aoa:agent `，在空格后用 Tab 选择 `main` 或 `worker`，再选 `model`、`prompt`、`context` 或 `tools`。也可以输入 `/aoa:agent wo` 按 Tab，再输入 `to` 按 Tab，回车查看子 Agent 的工具。输入 `/aoa:alwayson inbox ` 可补全任务号，有待审批的任务时还可补全 `approve` 和 `deny`。完整打出命令且末尾不带空格时，直接回车即可执行；末尾带空格且该命令可不带参数查看时，补全列表第一项为「直接查看」，避免误选修改参数。

**在 zsh 终端**，进入仓库根目录，运行 `source just/complete.zsh`。这只影响当前 shell。输入 `just words ` 后按 Tab 选择词表，选好后再加空格按 Tab 补全 `demo`。输入 `just aoa ` 后按 Tab 补全 `demo`。输入 `just main-model ` 或 `just worker-model ` 后按 Tab 可选服务商。无需补全时，直接运行 `just words` 也能查看所有选择。

## 换一套词表

在仓库根目录运行 `just words` 查看菜单。选一套词表并输入 `y`，程序才会替换 `context/apps/words/words.txt`。首次迁移前若只有旧版词表，命令会提示替换旧文件。先备份自己加的词。

青鸟运行时，可以在 Words 网页的「词库」中选择并切换词表，也可以在另一个终端运行 `just words`。切换后界面会提示新旧书名和词数。网页可查看单词、学习进度与计划，并进入练习页请求出题。切换本身不会请求模型。

Outbox 显示待答题数时，可用 `/aoa:alwayson inbox` 预览清单。如果提示旧题，题目与当前词表不匹配。到网页练习页打开题单，可以照常作答，也可以退出后请求新词表的题。正在批改的题仍按出题时的词表判分。

```sh
just words grade8       # 初二，上下册
just aoa                # 按天学习，进入 Pi 后输入 /aoa:words open
```

| 范围 | 词库名，接在 `just words` 后面 | 正式版词条数，按左列顺序 |
| --- | --- | --- |
| 三、四、五、六年级 | `grade3`、`grade4`、`grade5`、`grade6` | 218、186、283、233 |
| 初一、初二、初三 | `grade7`、`grade8`、`grade9` | 748、1,095、623 |
| 高一必修、高二选择性必修、高三七册总复习 | `grade10`、`grade11`、`grade12` | 1,258、1,456、2,712 |
| 大学英语四级、六级 | `cet4`、`cet6` | 4,125、5,401 |
| 科技、金融、生物医药 | `tech`、`finance`、`biomed` | 每套精选 100 条 |

年级词库覆盖所选教材索引，实际教材版本和教学进度可能不同。六级先学 1,276 个新增词形，再复习四级。专业词库每套分五个主题。详见[版本、来源与计数](apps/words/data/SOURCES.md)。

**词表大小和复习速度可以分别选。** 每套都有 20 词演示版。`just words grade12 demo` 只换词表，`just aoa demo` 只把定时检查和后续判题间隔改为分钟。加载完整六级词库也能按分钟演示。

## 浏览词表与进度

输入 `/aoa:words` 查看统计，输入 `/aoa:words open` 打开网页。「词库」按英文或中文释义搜索单词，显示学习轮次、到期时间，可翻页、添加单词和切换词表。「学习进度」显示本册的学习情况、学习记忆、今日新词、最近批改、错题和下一次复习。浏览词表或切到 TUI 聊天时，练习进度仍保留。

## 每日计划

每组最多 5 题，先复习最早到期的旧词，再按词表顺序补新词。每天默认最多学 20 个新词。定时器每次只出一组，想继续就在 Words 网页的练习页请求出题。在学习进度页查看全册进度和下一次复习时间。

Words 网页「学习进度」中的「今日新词」能解释当天的数字。例如「全部词库已学 6/20」表示今天首次判分了 6 个词，上限 20 个。如果其中 5 个在生物医药，另 1 个在本册之外，页面会分别列出这 6 个词。本册学习中、已掌握和到期数量另算。

- 运行 `AOA_DAILY_NEW=10 just aoa` 把本次启动的每日上限改成 10。允许 0–999 的整数，0 表示只复习。
- 新词首次判分时占一个名额，答错也计入。未答、出题失败和重复批改不额外占用名额。每天按本地时间零点重新计数。
- 重启、换书和切换日常或演示模式都共用当天的计数。相同英文拼写忽略大小写，共用进度，即使在另一本书里侧重不同释义。升级前已有记录的词保留进度，视为旧词。
- 聊天任务给子 Agent 全册统计，另附最多 40 条相关词目，优先匹配提问中的英文和中文释义。出题、判题只传本组词。

## 目录结构

| 位置 | 职责 |
| --- | --- |
| [core](core/) | 身份、目标与授权、主提示词和主模型 |
| [runtime](runtime/) | 应用装载、宿主锁、会话、心跳、任务、投递与权限检查 |
| [apps/words](apps/words/README.md) | 词库、教练配置、工具、技能、练习与批改 |
| [apps/news](apps/news/README.md) | 兴趣、来源、调研计划、简报和阅读页面 |
| [channels](channels/) 和 [services](services/) | 终端、Telegram、私有网页、语音与模型调用 |
| [extensions/main.ts](extensions/main.ts) | Pi 启动入口 |
| `context/` | 身份、单个 SQLite 数据库、会话和渠道配置。应用文件位于 `context/apps/<id>/` |
| [tests](tests/) 和 [just](just/) | 跨应用验收与启动脚本。领域测试、专用脚本随应用存放 |

## Pi 命令

两个应用都启用时，常驻智能体提供以下 `/aoa:` 命令。输入 `/aoa:` 可补全。Telegram 去掉 `aoa:`，意思相同，能看不能改。[设计与新旧对照](docs/specs/commands.md)。网页使用见 [V2.1.5 极简验收](docs/v2.1.5-quickstart.md)。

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

News 定时调研的授权在 TUI 完成。例如 `/aoa:bot goal grant G1 news 7 3 1 flex` 为目标 G1 授权 7 天内最多 3 轮、兴趣编号 1 的自定义时段。用 `/aoa:bot goal revoke G1 news` 撤权，News 停用期间也可撤权。具体操作见 [News 使用指南](apps/news/README.md)。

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

**轮次进度**用全册当前轮次之和除以总目标轮次。每词的目标为 5 轮。三个词分别在第 0、1、1 轮时，进度为 2/15，显示 13%。还没有词达到第 5 轮，所以掌握数是 0/3。答错会回到第 0 轮，进度也会相应下降。

| 当前状态 | 下一次复习间隔 |
| --- | --- |
| 新词 | 按当天计划出题，首次判分后开始计时 |
| 答错，回到第 0 轮 | 1 个单位 |
| 连续答对 1、2、3、4 次 | 分别等 2、4、7、15 个单位 |
| 连续答对 5 次 | 已掌握，停止出题 |

**到期时间和检查时间有区别**。按分钟运行时，假如 10:00:20 答错，单词在 10:01:20 到期。若定时器每分钟整点检查，就会在 10:02:00 出题。到期后也可以在 Words 网页请求出题。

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
| `preflight.ts` | 启动前检查全局 pi 版本、配置和已有进程，读出主模型 |
| `apps/words/just/words.ts` | 读取 `apps/words/data/wordlists/` 或 `apps/words/data/demo/` 的模板，确认后原子替换当前词表 |
| `apps/words/just/build-cet.py` | 维护者从指定的大纲和字典重建四六级词表，日常使用无需安装 Python |
| `status.ts` | 只读查看心跳，输出冻结与恢复命令 |
| `apps/words/just/words.just` | 定义 `just words` 的二级命令和选项说明 |
| `complete.zsh` | 在当前 zsh 会话补全命令、演示模式和词表 |

前台由 `caffeinate -i pi -e extensions/main.ts` 启动，和子 Agent 一样使用全局安装的 Pi。Pi 入口和应用通过同一个 Node.js 模块加载器共享宿主状态。`npm ci` 安装的依赖也用于运行时。preflight 会检查全局 `pi --version` 与 `package.json` 一致。`--models ""` 让教练会话不载入全局的 Ctrl+P 模型轮换列表，主模型仍从 `core/models/main-agent.md` 读取。子 Agent 调用命令行的 `pi --mode json`。

## 开发检查

`just check` 做类型检查。`just test` 用 Node 的测试器和模拟 Pi 子进程验证流程，不调用真实模型。Pi 1.10.0 支持本仓库使用的全部启动参数，包括 `--no-mcp`。运行时数据和最近一次提示词已加入 Git 忽略列表，旧版 `context/words.txt` 仍受 Git 跟踪。分享课堂材料前检查词表是否含有个人信息。

多会话的[设计规格](docs/architecture/session-manager.md)列出了模块边界和验收场景。运行 `node --test tests/session-*.test.ts` 可单独检查会话管理器、Pi SDK 和课程适配器。测试使用临时目录和本地模拟模型。
