# 第 1 课 · 常驻单词教练

常驻智能体「青鸟」接收你的请求，单词教练「豆芽」负责出题和批改。先试一组题，再打开提示词和数据库看它记住了什么。

**V2.0**　用 `just verify-v2 autonomy` 观察主模型怎样根据反馈提出试验，每题最多调用两次。用 `just verify-v2 autonomy list` 查看可选案例，`just verify-v2` 运行全部离线检查。见[极简验收指南](docs/v2-quickstart.md)。

## 启动

在 macOS 上准备 Node.js 24.14 或以上版本、just 和 Pi 1.10.0。第一次在本仓库运行以下命令。已有 Pi 并登录过订阅账号时，跳过对应步骤。

```sh
npm install -g @earendil-works/pi-coding-agent@1.10.0
npm ci
just list
```

运行 `just` 或 `just list` 查看所有命令。仓库预设青鸟和豆芽都用 DeepSeek。配置好对应服务商的凭据后，用 `just aoa` 启动。如果使用 OpenAI 订阅，先运行 `pi auth login openai-codex`，再用 `pi --offline --list-models openai-codex` 核对可用模型，按下文切换需要的角色。

首次启动会提示选择。新目录用 `AOA_IDENTITY=create just aoa`。已有 V1 数据时，先退出 Pi 并备份完整的 `context/` 和 `models/`，再用 `AOA_IDENTITY=adopt just aoa`。登记中断时按提示核对文档，用 `AOA_IDENTITY=resume just aoa` 继续。此后运行 `just aoa`。身份文档 `context/identity.md` 可编辑，重启后生效。

恢复备份时先停机，保留原目录，在原路径还原整套文件。用 `AOA_WORDS=off just aoa` 核对上次心跳、`/goals` 和 `/status`，必要时用 `/goals revoke G1` 撤权，再启用 Words。完整旧备份会带回当时的授权。只运行一份活动副本，跨机器没有互斥。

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

命令只切换对应文件里的模型行。[青鸟](models/main-agent.md) 和[豆芽](models/worker-subagent.md) 可分别设置。两个文件都预留了 `deepseek/deepseek-flash:high` 和 `openai-codex/gpt-6.3-astra:medium`。可以直接修改各行的型号和思考级别，保留每个服务商一行，用 `#` 注释未选中的那行。切换命令不登录账号，也不检查账号是否有权使用该型号。

青鸟在下次启动时读取新配置。用 `/quit` 退出再运行 `just aoa`，用 `/agent main model` 核对。豆芽从下一个任务开始使用新配置，用 `/agent worker model` 查看。模型文件受 Git 跟踪，提交前请检查本地选择。

## 在多个话题之间切换

**平时直接聊，不用先输入 `/thread`。** 看输入框上方的目标就知道下一句话会送到哪里。`/thread` 只列出话题，适合课堂演示和排查问题。想把两段聊天分开，或回到之前的练习，再用 `new` 和 `open`。

[会话切换时序图](docs/archify/09-sessions.html) · [架构图集](docs/archify/README.md)

`just aoa` 和 `just aoa demo` 默认开启多会话，`demo` 只调整计时。从旧版单会话迁移时，先答完旧版练习或用 `/done` 退出，再用 `/quit` 关闭 Pi。备份 `context/words.txt` 和已有的 `context/memory.db`。旧模式中的聊天没有保存，无法补回。

| 你做了什么 | 青鸟怎样处理 |
| --- | --- |
| 第一次直接说话，之后继续追问 | 没有选中话题时自动创建，之后沿用当前话题。换了关键词也不会自动分组 |
| 用 `/quiz` 请求练习 | 成功派发新题才新建并选中练习话题。已有练习或没有可选词时不切换 |
| 在聊天里请青鸟出题 | 练习留在发起请求的话题 |
| 定时器发起练习 | 排队时不会切换话题，打开题卡后才进入练习 |
| 打开题卡后打字 | 在答题的话题里，普通文字都会算作答案，包括“给我讲个故事” |
| 退出后再次开启多会话 | 恢复上次选中的话题，未交卷的练习保留进度。各话题的对话分开保存，昵称、兴趣和单词进度共享 |

### 课堂演示 · 答到第 2 题，听个故事，再回来

1. 输入 `/quiz`，等一组至少两题的练习就绪后用 `/outbox` 打开。答完第一题，用 `/thread` 记下 ▶ 所在行的会话号。
2. 输入 `/thread new 昆虫故事`，请青鸟讲个故事。练习会保留，心跳和教练任务继续运行。
3. 输入 `/thread` 查看会话编号、最近活动、未读数和答题进度。假设练习编号是 12，输入 `/thread open 12` 回到第二题。用 `/back` 可重看第一题的答案。
4. 交卷并打开批改后，在原会话追问错题。退出再启用多会话时，青鸟会恢复上次选中的话题。

| 操作 | 效果 |
| --- | --- |
| `/thread`、`/thread open 12` | 查看列表、切到会话 12。两者都不会调用模型 |
| `/thread new`、`/thread new 标题` | 新建空白话题。标题和 `/name` 设置的昵称分开保存 |
| `/outbox list`、`/outbox open 7` | 查看归属，按输出编号打开。审批卡保持原输入目标，授权仍用任务号 |
| Esc 或 `/thread stop` | 停止当前会话正在生成的回复。用 `/thread stop 3` 可以指定会话 |
| `/thread resolve 8` | 先打开中断的会话，检查已生成的回复和任务，再按提示用事件编号解除暂停。需要重做时重新输入 |
| `/agent main context` | 查看话题和实际模型。Pi 的 `/session` 只统计宿主 |

**编号看出处。** `/thread open` 用会话号，`/outbox open` 用输出号，`/approve` 用任务号，`/thread resolve` 用中断提示里的事件号。

青鸟每次只处理一条输入。后台话题完成时只提示编号，切回后可读回复。全局一次只能有一组练习，`/done` 放弃未交卷的练习，已经交卷的批改会继续。主动闲聊出现时，直接输入会回复那张卡。想继续原话题，用提示中的 `/thread open 编号` 取消临时目标。

退出 Pi 后，将 `context/sessions/`、`context/memory.db` 和词表一起备份，恢复到原工作目录。历史文件可能包含学生原话、答案和工具参数，课堂演示请用昵称和虚构数据。历史缺失或损坏时，先恢复备份或另开话题。应用不会自动重放结果不明的工具调用。

要停用多会话，先用 `/thread`、`/status`、`/approvals` 和 `/outbox list` 检查待办，处理未读回复、审批和中断的运行，完成或退出练习。用 `/quit` 退出后，运行 `AOA_SESSIONS=off just aoa` 使用原来的单会话，按分钟演示可加 `demo`。如果启动时列出待办编号，请用 `AOA_SESSIONS=on just aoa` 处理。若之前在终端导出过 `AOA_SESSIONS=off`，用 `unset AOA_SESSIONS` 恢复默认值。停用期间的聊天不会写入已有话题。

## 试试青鸟主动闲聊

在 Pi 里输入 `/timer chat` 查看当前规则、下次时间和暂时不能闲聊的原因。想马上试试，输入 `/timer chat now`，然后留空输入框。这会把下一次闲聊提前到现在，之后重新计时。条件满足时，Timer 向 Inbox 提交一条 `smalltalk` 任务。子 Agent 生成一句话，经 Outbox 自动显示在对话里。直接打字就能接着聊。

**Outbox 里还有练习题，也想听青鸟说话？** 先输入 `/timer chat relaxed`，再输入 `/timer chat now`。练习题仍保留为未读，随时可用 `/outbox` 打开。`/timer chat strict` 恢复默认规则，任何未读输出都会挡住闲聊。

用 `/timer chat every 5m` 改成每 5 分钟一次，或用 `/timer chat every 2h` 改成每 2 小时一次。间隔用整数分钟或小时，范围为 1 分钟到 24 小时。`/timer chat every default` 恢复默认频率。日常和演示模式分别保存规则和频率，重启后仍然生效。输入 `/timer chat ` 可逐级按 Tab 补全。

你在输入或答题时，青鸟会跳过本轮闲聊。如果有任务排队、执行或等待审批，或者有其他未读输出，也会跳过。复习出题优先，错过的闲聊不补发。`/timer chat pause` 暂停闲聊并取消尚未展示的闲聊，`/timer chat resume` 恢复并从头计时。两种模式共用暂停状态。`/timer pause` 和 `/timer resume` 只控制复习。

闲聊默认开启，每次生成会使用模型额度。子 Agent 只收到当前时间、昵称、`/remember likes` 保存的兴趣和最近三条闲聊，所有工具均禁用。前台展示卡片不会再次调用模型。用 `/status` 查看任务记录和生成失败的原因。

## 先试一组题

1. 在 Pi 输入 `/name 小明`，再输入 `/remember likes 恐龙`。标题会变成“青鸟 · 小明的常驻智能体”。
2. 输入 `/quiz`。青鸟根据当前词表和进度选出最多 5 个词。在 Inbox 一行看任务号。等到 Outbox 提示有练习题，输入 `/outbox` 打开题卡。
3. 一题一题作答：输入第 1 题的答案按回车，下一题会自动出现，答完最后一题自动交卷。不会的题输入 `/skip` 跳过，`/back` 回到上一题重答，`/quiz` 查看全部题目和已答内容，`/done` 退出答题。
4. 看交卷卡上的任务号，再输入 `/status`。你的答案直接变成 Inbox 的 `grade` 事件。子 Agent 负责判题。在原话题等待时会自动展示结果，切走后可从 Outbox 取回。
5. 输入 `/progress`，对照每个词的轮次、下一次复习时间和上次错误。另开终端运行 `just prompt`，查看最近一次装配的提示词。
6. 在课堂副本中用 `/add demofox: 演示用词` 加一个临时词，再对青鸟说“把 demofox 删掉”。输入 `/approvals` 核对动作，用 `/approve 任务号` 批准，或用 `/deny 任务号` 拒绝。运行 `/words` 检查词表。

## 单词朗读

在 `/words` 里用 ↑ ↓ 选词，按空格朗读，再按一次停止。也可以直接点英文词旁边的 ▶，或点底部播放按钮。用 ← → 翻页，Tab 切换进度和词义，Esc 退出。进度页仍可用空格翻页。

macOS 使用 `edge-tts` 和系统播放器 `afplay`。如果缺少前者，先运行 `uv tool install edge-tts`。首次朗读时把选中的英文词或短语交给微软 Edge 在线合成美式英语语音，使用 Jenny 声音。播放成功后，音频保存在本机 `context/.audio/`，之后可离线重播。不会把释义、笔记或整本词表发给语音服务。鼠标操作需要终端支持鼠标事件，键盘操作始终可用。

## 两处 Tab 补全

**在 Pi 输入框**，斜杠命令自带补全。输入 `/agent `，在空格后用 Tab 选择 `main` 或 `worker`，再选 `model`、`prompt`、`context` 或 `tools`。也可以输入 `/agent wo` 按 Tab，再输入 `to` 按 Tab，回车查看子 Agent 的工具。输入 `/approve ` 或 `/deny ` 后只提示等待审批的任务号。

**在 zsh 终端**，进入仓库根目录，运行 `source just/complete.zsh`。这只影响当前 shell。输入 `just words ` 后按 Tab 选择词表，选好后再加空格按 Tab 补全 `demo`。输入 `just aoa ` 后按 Tab 补全 `demo`。输入 `just main-model ` 或 `just worker-model ` 后按 Tab 可选服务商。无需补全时，直接运行 `just words` 也能查看所有选择。

## 换一套词表

在仓库根目录运行 `just words` 查看菜单。选一套词表并输入 `y`，程序才会替换 `context/words.txt`。先备份自己加的词。

青鸟运行时，可以在另一个终端切换词库。切换后界面会提示新旧书名和词数，底栏常驻当前书名。用 `/words` 查看内容，用 `/progress` 看计划，用 `/quiz` 现在出题。切换本身不会请求模型。

Outbox 显示“5 题待答”表示已备好一组 5 道题。如果看到“5 道旧题”，题目与当前词表不匹配。用 `/outbox list` 预览清单，或用 `/outbox` 打开练习。可以照常作答，也可以用 `/done` 跳过，再用 `/quiz` 练新词。正在批改的题仍按出题时的词表判分。

```sh
just words grade8       # 初二，上下册
just aoa                # 按天学习，进入 Pi 后输入 /quiz
```

| 范围 | 词库名，接在 `just words` 后面 | 正式版词条数，按左列顺序 |
| --- | --- | --- |
| 三、四、五、六年级 | `grade3`、`grade4`、`grade5`、`grade6` | 218、186、283、233 |
| 初一、初二、初三 | `grade7`、`grade8`、`grade9` | 748、1,095、623 |
| 高一必修、高二选择性必修、高三七册总复习 | `grade10`、`grade11`、`grade12` | 1,258、1,456、2,712 |
| 大学英语四级、六级 | `cet4`、`cet6` | 4,125、5,401 |
| 科技、金融、生物医药 | `tech`、`finance`、`biomed` | 每套精选 100 条 |

年级词库覆盖所选教材索引，实际教材版本和教学进度可能不同。六级先学 1,276 个新增词形，再复习四级。专业词库每套分五个主题。详见[版本、来源与计数](data/SOURCES.md)。

**词表大小和复习速度可以分别选。** 每套都有 20 词演示版。`just words grade12 demo` 只换词表，`just aoa demo` 只把定时检查和后续判题间隔改为分钟。加载完整六级词库也能按分钟演示。

## 浏览词表与进度

输入 `/words` 看词义，或用 `/progress` 看每个词的轮次。浏览器随窗口大小调整为一至三栏，词条先从上到下、再从左到右排列。选中词的释义和上次错误显示在底部。

| 按键 | 操作 |
| --- | --- |
| ← / → 或 PageUp / PageDown | 上一页、下一页 |
| ↑ / ↓ | 选择上一个、下一个词 |
| Tab | 在词义与进度之间切换，保留选中的词 |
| Home / End | 选中第一个或最后一个词 |
| 数字 + Enter | 直接跳页，例如按 3 再按回车 |
| Esc | 取消页码输入，再按一次退出。没有输入页码时直接退出 |

页码随窗口大小和视图改变，也可以用 `/words 2` 或 `/progress 2` 直接打开第二页。答题时打开浏览器，按 Esc 可以回到正在做的题。

## 每日计划

每组最多 5 题，先复习最早到期的旧词，再按词表顺序补新词。每天默认最多学 20 个新词。定时器每次只出一组，想继续就用 `/quiz`。输入 `/progress` 看全册进度和下一次复习时间。

`/memory` 能解释当天的数字。例如「全部词库已学 6/20」表示今天首次判分了 6 个词，上限 20 个。如果其中 5 个在生物医药，另 1 个在本册之外，记忆卡会分两行列出这 6 个词。本册学习中、已掌握和到期数量另算。

- 运行 `AOA_DAILY_NEW=10 just aoa` 把本次启动的每日上限改成 10。允许 0–999 的整数，0 表示只复习。
- 新词首次判分时占一个名额，答错也计入。未答、出题失败和重复批改不额外占用名额。每天按本地时间零点重新计数。
- 重启、换书和切换日常或演示模式都共用当天的计数。相同英文拼写忽略大小写，共用进度，即使在另一本书里侧重不同释义。升级前已有记录的词保留进度，视为旧词。
- 聊天任务给子 Agent 全册统计，另附最多 40 条相关词目，优先匹配提问中的英文和中文释义。出题、判题只传本组词。

## 目录结构

```
always-on-agent/
├── justfile                                 # 启动：从下面的目录读配置，拼出 pi 命令
├── just/                                   # 启动检查、词表子命令和 zsh 补全
├── data/
│   ├── wordlists/                           # 年级、考试和专题词库
│   ├── demo/                                # 每套 20 词的课堂样例
│   ├── SOURCES.md                           # 版本、来源与计数
│   ├── ECDICT-LICENSE.txt                   # 字典许可
│   └── cet-corrections.txt                  # 重建四六级词库时优先采用的校订释义
├── models/
│   ├── main-agent.md                        # 主 Agent 用哪个模型
│   └── worker-subagent.md                   # 子 Agent（出题、判题）用哪个模型
├── prompts/
│   ├── main-agent.system.md                 # 主 Agent 的身份（TUI 里陪你聊天的那个）
│   ├── worker-subagent.system.md            # 子 Agent 的身份：单词教练，判题规则
│   ├── worker-subagent.quiz.user.md         # 出题任务的用户提示词模板（动态装配）
│   ├── worker-subagent.smalltalk.user.md    # 主动闲聊模板
│   ├── worker-subagent.grade.user.md        # 判题任务的用户提示词模板（动态装配）
│   └── worker-subagent.chat_task.user.md    # 学生请求（查进度、加词、删词）的用户提示词模板
├── context/
│   ├── words.txt                            # 单词库：能查到的东西
│   ├── memory.db                            # 记忆：查不到的东西（复习进度、学习特点）
│   ├── sessions/                           # 多会话模式按话题保存的 Pi JSONL 历史
│   └── last-prompt.md                       # 最近一次装配好的用户提示词，看得见
├── tools/
│   ├── builtin.md                           # 内置工具：每个工具允许 / 需批准 / 禁用
│   └── custom.md                            # 自定义工具：每个工具允许 / 需批准 / 禁用
├── skills/                                  # 技能：每个技能一个目录，里面是 SKILL.md
└── extensions/                              # 代码：工具实现、命令、钩子、面板
```

| 层次 | 目录 | 谁来改 |
| --- | --- | --- |
| 配置 | `models/`、`prompts/`、`context/`、`tools/` | 学生自己改，不用写代码 |
| 能力 | `skills/`（写给模型看的说明书）、`extensions/`（代码） | `skills/` 学生能写；`extensions/` 交给 Coding Agent |

`tests/` 放离线测试。

## Pi 命令

| 输入 | 效果 |
| --- | --- |
| `/name 小明` | 记录学生昵称。多会话共用昵称，各话题的标题独立 |
| `/memory` | 查看称呼、学习特点、今日新词明细、本册进度和错词摘要 |
| `/remember likes 恐龙` | 记住一个学习特点。可以自定键名 |
| `/add look after: 照顾, 照看` | 直接加词。重复单词合并释义，不调用模型 |
| `/words`、`/progress` | 看词表或每个词的轮次、到期时间和上次错误。可接页码，例如 `/progress 2` |
| `/outbox list` | 预览未读输出，多会话模式还显示会话和输出编号 |
| `/quiz`、`/outbox`、`/done` | 请求一组题或重看题卡、查看最早一项新输出、退出答题 |
| `/skip`、`/back` | 答题时跳过当前这题、回到上一题重答 |
| `/timer`、`/timer pause`、`/timer resume` | 查看两项定时安排、暂停或恢复复习 |
| `/timer chat`、`/timer chat now` | 查看闲聊设置、立即尝试一次闲聊 |
| `/timer chat relaxed`、`/timer chat strict` | 有未读练习时也允许闲聊、恢复严格模式 |
| `/timer chat every 5m`、`/timer chat every default` | 每 5 分钟尝试一次、恢复当前模式的默认频率 |
| `/timer chat pause`、`/timer chat resume` | 暂停或恢复主动闲聊 |
| `/permissions` | 查看主 Agent 的工具和子 Agent 的放行、待批准、禁用规则 |
| `/approvals`、`/approve 5`、`/deny 5` | 查看动作、批准或拒绝编号为 5 的任务 |
| `/identity`、`/app` | 查看登记编号、生效原则与已启用的能力。停用 Words 用 `AOA_WORDS=off just aoa`，保留默认多会话 |
| `/goals`、`/goals G1`、`/history E1` | 管理目标和授权，查反馈、试验和结果。仅创建或采纳目标不会授权 |
| `/status 42`、`/status main`、`/status E1` | 分别回查任务、主会话和规划的模型、提示词版本、上下文来源及工具结果 |
| `/agent`、`/agent main`、`/agent worker tools` | 四大基石的导航、单个 Agent 概览和单项详情。长提示词用 Ctrl+O 展开或收起 |
| `/stats` | 在对话末尾重新显示学习概览，包括本册进度、今日新词和各轮词数 |
| `/status` | 查看最近 8 个任务的来源、执行状态和错误 |
| `/heartbeat` 或 `/hearbeat` | 查看主进程的心跳快照、运行状态、更新频率和超时规则 |
| `/quit` 或连按两次 Ctrl+C | 退出 Pi，停止防休眠和后台循环 |

## 怎样看懂面板

面板底部保留当前操作，旁边提供 `/progress` 复习进度、`/words` 单词本、`/agent` 智能体和 `/stats` 学习概览。宽屏上的心跳表分两栏展示运行状态和心跳规则，窄屏自动合并。

在宽屏上，左上角是单词本进度，右上角按轮次列出词数和复习间隔。新词按当天剩余额度安排，答错的词回到第 0 轮。窗口达到 108 列、37 行时，第二排还会显示下一步和最近三条任务。聊天时输入 `/stats` 就能重新查看顶部统计，不用向上翻。每次查询都保留当时的快照。用 `/progress` 看逐词进度，用 `/status` 查 Inbox 任务。

输入框上方保留五项机制。薄荷色标出活跃任务和可用命令，琥珀色提醒你检查到期词、暂停状态或审批请求。面板和题卡跟随 Pi 的深浅色设置。

始终站在常驻智能体的视角看这五项。Inbox 接收任务，Outbox 向你输出结果。

每个区域都标有查看命令。查看这五项无需调用模型，也不消耗未读输出。

| 机制 | 查看命令 | 可以看到什么 |
| --- | --- | --- |
| Inbox | `/status` | 最近 8 个任务的编号、来源、状态、尝试次数和错误 |
| Timer | `/timer` | 复习与闲聊的时间、间隔规则、本册到期数和可学新词数 |
| Memory | `/memory` | 个人笔记、跨词库的今日学习记录、本册进度和错词摘要 |
| 权限 | `/permissions` | 工具规则和待审批数量。用 `/approvals` 核对具体参数 |
| Outbox → 你 | `/outbox list` | 等待查看的练习、回复、批改和审批通知，按生成时间从早到晚排列。用 `/outbox` 打开下一项。空闲时可自动显示当前话题的教练回复 |

用户请求、定时器和交卷都能产生 Inbox 任务。子 Agent 每次执行一项。定时器错过多次检查只补一次，正在答题或有未读题目时不重复出题。留在原话题等待时，批改结果会自动显示。

**轮次进度**用全册当前轮次之和除以总目标轮次。每词的目标为 5 轮。三个词分别在第 0、1、1 轮时，进度为 2/15，显示 13%。还没有词达到第 5 轮，所以掌握数是 0/3。答错会回到第 0 轮，进度也会相应下降。

| 当前状态 | 下一次复习间隔 |
| --- | --- |
| 新词 | 按当天计划出题，首次判分后开始计时 |
| 答错，回到第 0 轮 | 1 个单位 |
| 连续答对 1、2、3、4 次 | 分别等 2、4、7、15 个单位 |
| 连续答对 5 次 | 已掌握，停止出题 |

**到期时间和检查时间有区别**。按分钟运行时，假如 10:00:20 答错，单词在 10:01:20 到期。若定时器每分钟整点检查，就会在 10:02:00 出题。到期后也可以直接用 `/quiz`。

## 老师演示

**常驻与心跳**。在 Pi 内输入 `/heartbeat` 可以看到查询时的心跳表。底栏的 ♥ 和 ♡ 随心跳交替，查看心跳不调用模型。主进程每 3 秒写一次时间戳，超过 12 秒没有更新时会判为超时。心跳正常表示主事件循环还在运行，任务进度用 `/status` 查看，复习计划用 `/timer` 查看。

**演示心跳超时**。打开第二个终端，进入同一目录。运行 `pmset -g assertions | grep -i caffeinate`，核对 Pi 的 PID。运行 `just freeze`，按输出的 PID 暂停这个 Pi。它自己的画面也会停止刷新。等 13 秒，运行 `just status` 看 😵，再按提示恢复。退出 Pi 后重复检查，确认该 PID 对应的防休眠记录已消失。重新运行 `just aoa` 查看名字和进度。

**四大基石**。输入 `/agent main prompt` 看前台如何使用名字。用 `/agent worker context` 看教练得到哪些学习材料，再用 `/agent worker tools` 对照权限。后台仍通过 `pi --mode json` 逐行接收子 Agent 的事件，界面只展示整理后的任务和结果。

**工具权限**。说“看看我电脑里有什么文件”，教练的答复会自动显示。主模型只能调用 `enqueue_task`。子模型默认拿不到内置文件工具。权限写在 `tools/`，`deny` 从启动名单移除，`allow` 直接放行，`ask` 只放行本任务批准过的同一工具和参数。改完配置后重启，以便主模型和两个系统提示词都采用新的配置。Pi 自带的终端命令仍由操作者控制，课堂工具权限只约束模型。

**任务恢复**。每次任务都启动新的 Pi 子进程，超时上限 3 分钟。普通出题和批改失败后分别等 1 秒和 2 秒重试，第三次失败在 Outbox 留下提示。过期闲聊不重跑。试验或词表操作结果未知时暂停重试，先用 `/history E1` 或 `/status` 核对。判题漏词时补判一次，同一任务不会重复记分。仍有漏判会单独说明。

**词表和记忆**。自编词表可以用首行 `# 我的词库 · 说明` 设置书名。每行按第一个中英文冒号拆开。释义可以用逗号、中文逗号或顿号分开。跳过空行和以 `#` 开头的行。单词和释义来自 `context/words.txt`，进度和学习特点存在 SQLite。删词保留进度，加回时可以继续。

## `just/` 里的辅助脚本

老师和学生运行 `just` 命令，`justfile` 按需调用这些脚本。Coding Agent 负责维护 `justfile` 和 `just/` 目录。

| 文件 | 用途 |
| --- | --- |
| `model.ts` | 查看或切换青鸟、豆芽各自的模型配置 |
| `preflight.ts` | 启动前检查全局 pi 版本、配置和已有进程，读出主模型 |
| `words.ts` | 读取 `data/wordlists/` 或 `data/demo/` 的模板，确认后原子替换当前词表 |
| `build-cet.py` | 维护者从指定的大纲和字典重建四六级词表，日常使用无需安装 Python |
| `status.ts` | 只读查看心跳，输出冻结与恢复命令 |
| `words.just` | 定义 `just words` 的二级命令和选项说明 |
| `complete.zsh` | 在当前 zsh 会话补全命令、演示模式和词表 |

前台由 `caffeinate -i pi -e extensions/main.ts` 启动，和子 Agent 一样使用全局安装的 Pi。Pi 用 `-e` 加载扩展时，会把扩展里对 Pi 包的 import 指向正在运行的这份 Pi，所以运行时只有一份 Pi。`npm ci` 安装的 Pi 只供测试和类型检查使用。preflight 会检查全局 `pi --version` 与 `package.json` 一致。`--models ""` 让教练会话不载入全局的 Ctrl+P 模型轮换列表，主模型仍从 `models/main-agent.md` 读取。子 Agent 调用命令行的 `pi --mode json`。

## 开发检查

`just check` 做类型检查。`just test` 用 Node 的测试器和模拟 Pi 子进程验证流程，不调用真实模型。Pi 1.10.0 支持本仓库使用的全部启动参数，包括 `--no-mcp`。运行时数据和最近一次提示词已加入 Git 忽略列表，`context/words.txt` 会随 Git 提交。分享课堂材料前检查词表是否含有个人信息。

多会话的[设计规格](docs/architecture/session-manager.md)列出了模块边界和验收场景。运行 `node --test tests/session-*.test.ts` 可单独检查会话管理器、Pi SDK 和课程适配器。测试使用临时目录和本地模拟模型。移除功能时，先按上文停用，再移除 `justfile` 和 `extensions/main.ts` 里的接入代码、`extensions/session-host.ts` 和 `extensions/sessions/`。保留本地数据库和历史文件，避免丢失会话。
