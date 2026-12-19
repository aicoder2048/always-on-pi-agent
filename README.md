# 第 1 课 · 常驻单词教练

在 Pi 里养一个会记住学习进度的单词教练。先试三道题，再打开提示词和数据库看它记住了什么。

## 启动

在 macOS 上准备 Node.js 24.14 或以上版本、just 和 Pi 1.10.0。第一次在本仓库运行以下命令。已有 Pi 并登录过订阅账号时，跳过对应步骤。

```sh
npm install -g @earendil-works/pi-coding-agent@1.10.0
npm ci
pi auth login openai-codex
pi --offline --list-models openai-codex
just aoa
```

两个模型默认都用 `openai-codex/gpt-6.3-astra:medium`。如果列表里没有这个模型，先改 `models/` 里的两个文件。Pi 的 `--offline` 跳过启动时的联网检查，实际出题和聊天仍需联网并使用订阅额度。名字、学习特点、相关词汇和答案会发给所选模型，课堂上用昵称和虚构例子。

| 终端命令 | 何时检查到期词 | 复习间隔 |
| --- | --- | --- |
| `just aoa` 或 `just always-on-agent` | 每天当地时间 19:00 | 天 |
| `just aoa demo` 或 `just always-on-agent demo` | 每分钟 | 分钟 |

运行 `just list` 查看所有命令。课堂演示用 `just aoa demo`，答错的词 1 分钟后到期，首次答对的词 2 分钟后到期。

切换时先在 Pi 输入 `/quit`，再从终端启动。两种模式共用词表和学习记录，切换只改变检查时间和之后判题的间隔。已经排好的单词到期时间保持不变。若之前暂停过，请用 `/timer resume` 恢复。

如果以前设置过 `AOA_UNIT=minute`，运行 `unset AOA_UNIT` 恢复按天的默认值。`demo` 优先于环境变量。

## 先试三道题

1. 在 Pi 输入 `/name 小明`，再输入 `/remember likes 恐龙`。标题会变成“小明的常驻智能体”。
2. 输入 `/quiz`。在 Inbox 一行看任务号。等到 Outbox 提示有练习题，输入 `/outbox` 打开题卡。
3. 按题号一次提交整组答案，用 `|` 分隔，词组内可以有空格。示例词表可以试 `aple | 图书馆 | walk`，按实际题目调整动词。输入 `/quiz` 可以重看本组题，`/done` 退出答题。
4. 看交卷卡上的任务号，再输入 `/status`。你的答案直接变成 Inbox 的 `grade` 事件。子 Agent 批改后自动展示结果，不经过前台模型判题。
5. 输入 `/progress`，对照每个词的轮次、下一次复习时间和上次错误。另开终端运行 `just prompt`，查看最近一次装配的提示词。
6. 试着对前台说“把 apple 删掉”。输入 `/approvals` 核对动作，用 `/approve 任务号` 批准，或用 `/deny 任务号` 拒绝。运行 `/words` 检查词表。

## 两处 Tab 补全

**在 Pi 输入框**，斜杠命令自带补全。输入 `/agent `，在空格后用 Tab 选择 `main` 或 `worker`，再选 `model`、`prompt`、`context` 或 `tools`。也可以输入 `/agent wo` 按 Tab，再输入 `to` 按 Tab，回车查看子 Agent 的工具。输入 `/approve ` 或 `/deny ` 后只提示等待审批的任务号。

**在 zsh 终端**，进入仓库根目录，运行 `source just/complete.zsh`。这只影响当前 shell。输入 `just words ` 后按 Tab 选择词表，输入 `just aoa ` 后按 Tab 补全 `demo`。无需补全时，直接运行 `just words` 也能查看所有选择。

## 换一套词表

在同一目录的另一个终端运行一条命令。输入 `y` 才会替换现有词表。先备份自己添加的词，替换会保留数据库里的复习进度。

| 学习阶段 | 命令 |
| --- | --- |
| 三年级 | `just words grade3` |
| 初一 | `just words grade7` |
| 大学英语四级 | `just words cet4` |
| 大学英语六级 | `just words cet6` |

每份模板选了 20 个练习词，供课堂演示。四级和六级按难度选词，未覆盖完整考试词汇。换成大词表后，每次最多考 5 个到期词。尚未考过的词也会出现在下一组。

## 目录结构

```
always-on-agent/
├── justfile                                 # 启动：从下面的目录读配置，拼出 pi 命令
├── just/                                   # 启动检查、词表子命令和 zsh 补全
├── data/wordlists/                         # 老师准备的四套练习词表
├── models/
│   ├── main-agent.md                        # 主 Agent 用哪个模型
│   └── worker-subagent.md                   # 子 Agent（出题、判题）用哪个模型
├── prompts/
│   ├── main-agent.system.md                 # 主 Agent 的身份（TUI 里陪你聊天的那个）
│   ├── worker-subagent.system.md            # 子 Agent 的身份：单词教练，判题规则
│   ├── worker-subagent.quiz.user.md         # 出题任务的用户提示词模板（动态装配）
│   └── worker-subagent.grade.user.md        # 判题任务的用户提示词模板（动态装配）
├── context/
│   ├── words.txt                            # 单词库：能查到的东西
│   ├── memory.db                            # 记忆：查不到的东西（复习进度、学习特点）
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
| `/name 小明` | Pi 给会话命名，扩展监听名称变化，把名字存进记忆并更新标题 |
| `/remember likes 恐龙` | 记住一个学习特点。可以自定键名 |
| `/add look after: 照顾, 照看` | 直接加词。重复单词合并释义，不调用模型 |
| `/words`、`/progress` | 看词表或每个词的轮次、到期时间和上次错误。可接页码，例如 `/progress 2` |
| `/quiz`、`/outbox`、`/done` | 请求到期题或重看题卡、查看最早一项新输出、退出答题 |
| `/timer`、`/timer pause`、`/timer resume` | 查看下次检查、暂停、恢复 |
| `/approvals`、`/approve 5`、`/deny 5` | 查看动作、批准或拒绝编号为 5 的任务 |
| `/agent`、`/agent main`、`/agent worker tools` | 四大基石的导航、单个 Agent 概览和单项详情。长提示词用 Ctrl+O 展开或收起 |
| `/status` | 查看最近 8 个任务的来源、执行状态和错误 |
| `/quit` 或连按两次 Ctrl+C | 退出 Pi，停止防休眠和后台循环 |

## 怎样看懂面板

在宽屏上，左上角是单词本进度，右上角按轮次列出词数和复习间隔。新词立即可练，答错的词回到第 0 轮。窗口达到 108 列、37 行时，第二排还会显示下一步和最近三条任务。窗口缩小时面板会收起部分细节，用 `/progress` 和 `/status` 看完整记录。

输入框上方保留五项机制。薄荷色标出活跃任务和可用命令，琥珀色提醒你检查到期词、暂停状态或审批请求。面板和题卡跟随 Pi 的深浅色设置。

始终站在常驻智能体的视角看这五项。Inbox 接收任务，Outbox 向你输出结果。

| 机制 | 观察什么 |
| --- | --- |
| Inbox | 用户请求、定时器、学生交卷都能产生任务。每次只交给一个子 Agent 处理 |
| Timer | 定期检查到期词。错过多次只补一次，正在答题或还有未查看的题目时不重复出题 |
| Memory | 保存姓名、学习特点、每个词的轮次和上次错误，每轮判题后计算到期时间 |
| 权限 | 删除前展示具体动作。批准只对这个任务的同一组参数有效 |
| Outbox → 你 | 题目、审批请求、回复在这里等待查看。批改结果也经过这里，答题模式下自动显示 |

**轮次进度**用全册当前轮次之和除以总目标轮次。每词的目标为 5 轮。三个词分别在第 0、1、1 轮时，进度为 2/15，显示 13%。还没有词达到第 5 轮，所以掌握数是 0/3。答错会回到第 0 轮，进度也会相应下降。

| 本次判题后的状态 | 下一次复习间隔 |
| --- | --- |
| 新词 | 立即到期 |
| 答错，回到第 0 轮 | 1 个单位 |
| 连续答对 1、2、3、4 次 | 分别等 2、4、7、15 个单位 |
| 连续答对 5 次 | 已掌握，停止出题 |

**到期时间和检查时间有区别**。按分钟运行时，假如 10:00:20 答错，单词在 10:01:20 到期。若定时器每分钟整点检查，就会在 10:02:00 出题。到期后也可以直接用 `/quiz`。

## 老师演示

**常驻与心跳**。打开第二个终端，进入同一目录。运行 `pmset -g assertions | grep -i caffeinate`，核对 Pi 的 PID。运行 `just freeze`，按输出的 PID 暂停这个 Pi。它自己的画面也会停止刷新。等 13 秒，运行 `just status` 看 😵，再按提示恢复。心跳每 3 秒写一次数据库，不调用模型。退出 Pi 后重复检查，确认该 PID 对应的防休眠记录已消失。重新运行 `just aoa` 查看名字和进度。

**四大基石**。输入 `/agent main prompt` 看前台如何使用名字。用 `/agent worker context` 看教练得到哪些学习材料，再用 `/agent worker tools` 对照权限。后台仍通过 `pi --mode json` 逐行接收子 Agent 的事件，界面只展示整理后的任务和结果。

**工具权限**。说“看看我电脑里有什么文件”，用 `/outbox` 查看答复。主模型只能调用 `enqueue_task`。子模型默认拿不到内置文件工具。权限写在 `tools/`，`deny` 从启动名单移除，`allow` 直接放行，`ask` 只放行本任务批准过的同一工具和参数。改完配置后重启，以便主模型和两个系统提示词都采用新的配置。Pi 自带的终端命令仍由操作者控制，课堂工具权限只约束模型。

**任务恢复**。每次任务都启动新的 Pi 子进程，超时上限 3 分钟。失败后分别等 1 秒和 2 秒重试，第三次失败在 Outbox 留下提示。重启会恢复正在执行的任务。判题漏词时补判一次，同一任务不会重复记分。仍有漏判会单独说明。

**词表和记忆**。每行按第一个中英文冒号拆开。释义可以用逗号、中文逗号或顿号分开。跳过空行和以 `#` 开头的行。单词和释义来自 `context/words.txt`，进度和学习特点存在 SQLite。删词保留进度，加回时可以继续。

## `just/` 里的辅助脚本

老师和学生运行 `just` 命令，`justfile` 按需调用这些脚本。Coding Agent 负责维护 `justfile` 和 `just/` 目录。

| 文件 | 用途 |
| --- | --- |
| `preflight.ts` | 启动前检查配置和已有进程，读出主模型 |
| `pi.ts` | 调用本项目安装的 Pi 主入口，内联加载教练和提示词，收起启动清单，保留运行警告 |
| `words.ts` | 读取 `data/wordlists/` 的模板，确认后原子替换当前词表 |
| `status.ts` | 只读查看心跳，输出冻结与恢复命令 |
| `words.just` | 定义 `just words` 的二级命令和选项说明 |
| `complete.zsh` | 在当前 zsh 会话补全命令、演示模式和词表 |

前台由 `caffeinate -i node just/pi.ts` 启动，使用 `npm ci` 安装的 Pi。教练会话默认不载入全局的 Ctrl+P 模型轮换列表，主模型仍从 `models/main-agent.md` 读取。子 Agent 继续调用命令行的 `pi --mode json`。

## 开发检查

`just check` 做类型检查。`just test` 用 Node 的测试器和模拟 Pi 子进程验证流程，不调用真实模型。Pi 1.10.0 支持本仓库使用的全部启动参数，包括 `--no-mcp`。运行时数据和最近一次提示词已加入 Git 忽略列表，`context/words.txt` 会随 Git 提交。分享课堂材料前检查词表是否含有个人信息。
