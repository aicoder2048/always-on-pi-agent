# 第 1 课 · 常驻单词教练

在 Pi 里养一个会记住学习进度的单词教练。先试三道题，再打开提示词和数据库看它记住了什么。

## 启动

在 macOS 上准备 Node.js 24.14 或以上版本、just 和 Pi 1.10.0。第一次在本仓库运行以下命令。已有 Pi 并登录过订阅账号时，跳过对应步骤。

```sh
npm install -g @earendil-works/pi-coding-agent@1.10.0
npm ci
pi auth login openai-codex
pi --offline --list-models openai-codex
just demo
```

两个模型默认都用 `openai-codex/gpt-6.3-astra:medium`。如果列表里没有这个模型，先改 `models/` 里的两个文件。Pi 的 `--offline` 跳过启动时的联网检查，实际出题和聊天仍需联网并使用订阅额度。名字、学习特点、相关词汇和答案会发给所选模型，课堂上用昵称和虚构例子。

- `just demo` 每分钟检查一次，复习间隔按分钟算。
- `just aoa` 每天当地时间 19 点检查，复习间隔按天算。完整命令是 `just always-on-agent`。
- 两种模式共用词表和记忆。切换模式会重排检查时间，已经写入的单词到期时间保持不变。每个目录同时开一个主窗口。

## 先试三道题

1. 输入 `/name 小明`，再输入 `/remember likes 恐龙`。标题会变成“小明的常驻智能体”。
2. 输入 `/quiz`。看到 📮 后输入 `/mail`。按题号一次答完整组，短语可带空格。想退出就输入 `/done`。
3. 用示例词表试试 `aple 图书馆 walk`。按实际题目调整动词。看看教练有没有发现少了一个 p。
4. 输入 `/progress`。在另一个终端进入同一目录，运行 `just prompt`，对照原题、答案和本轮词义。
5. 答错的词一分钟后到期。等下一次定时检查，收到一封只考错词的信。到期和检查是两个时间点，刚错过一次检查时还要再等一轮。
6. 输入 `/done`，再说“把 apple 删掉”。输入 `/approvals` 查看动作，核对参数后输入 `/approve 任务号`。用 `/words` 检查结果。拒绝时用 `/deny 任务号`。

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
my-agent/
├── justfile                                 # 启动：从下面的目录读配置，拼出 pi 命令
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

树里的 `my-agent/` 指本仓库 `always-on-agent/`。另有 `data/wordlists/` 放词表模板，`just/` 放命令行脚本，`tests/` 放离线测试。

## Pi 命令

| 输入 | 效果 |
| --- | --- |
| `/name 小明` | Pi 给会话命名，扩展监听名称变化，把名字存进记忆并更新标题 |
| `/remember likes 恐龙` | 记住一个学习特点。可以自定键名 |
| `/add look after: 照顾, 照看` | 直接加词。重复单词合并释义，不调用模型 |
| `/words`、`/progress` | 查看词表或每个词的轮次、到期时间、掌握情况和最近错误 |
| `/quiz`、`/mail`、`/done` | 立即请求到期题、读最早的未读信、退出答题 |
| `/timer`、`/timer pause`、`/timer resume` | 查看下次检查、暂停、恢复 |
| `/approvals`、`/approve 5`、`/deny 5` | 查看动作、批准或拒绝编号为 5 的任务 |
| `/pillars`、`/基石` | 显示模型、提示词、上下文、工具权限和技能 |
| `/status` | 查看最近 8 个任务及错误 |
| `/quit` 或连按两次 Ctrl+C | 退出 Pi，停止防休眠和后台循环 |

## 老师演示

**常驻与心跳**。打开第二个终端，进入同一目录。运行 `pmset -g assertions | grep -i caffeinate`，核对 Pi 的 PID。运行 `just freeze`，按输出的 PID 暂停这个 Pi。它自己的画面也会停止刷新。等 13 秒，运行 `just status` 看 😵，再按提示恢复。心跳每 3 秒写一次数据库，不调用模型。退出 Pi 后重复检查，确认该 PID 对应的防休眠记录已消失。重新运行 `just demo` 查看名字和进度。

**四种消息**。有到期词时运行 `just json-demo > /tmp/lesson1.jsonl`。终端用颜色显示角色，文件保留逐行原始 JSON。在 `message_end` 里找 `system`，系统提示词位于 `message.sections.preamble`。接着找 `user`、含 `toolCall` 的 `assistant`、`toolResult` 和最终答复。演示只启用只读的 `demo_hint`，不发信、不记分。要查看完整提示词，用 `just prompt`。

**工具权限**。说“看看我电脑里有什么文件”，收信查看答复。主模型只能调用 `enqueue_task`。子模型默认拿不到内置文件工具。权限写在 `tools/`，`deny` 从启动名单移除，`allow` 直接放行，`ask` 只放行本任务批准过的同一工具和参数。改完配置后重启，以便主模型和两个系统提示词都采用新的配置。Pi 自带的终端命令仍由操作者控制，课堂工具权限只约束模型。

**收件箱和发件箱**。常驻代码按顺序领任务。每次启动全新的 Pi 子进程，通过 JSONL 收取工具事件、审批动作和最终回复。任务超时上限 3 分钟。失败后分别等 1 秒和 2 秒重试，第三次失败会发信。重启后接着处理未完成的任务。每次定时检查最多创建一组题，睡眠错过多轮也只补一次。读题后一次交卷，批改结果自动显示。漏判会补判一次，仍没判到的词会单独发信。

**记忆**。单词和释义保存在 `context/words.txt`，按第一个中英文冒号拆开。释义能用逗号、中文逗号或顿号分开，空行和以 `#` 开头的行会跳过。文件里查不到的名字、学习特点和进度放进 SQLite。答错回第 0 轮，等 1 个单位。连续答对前 4 次分别等 2、4、7、15 个单位。第 5 次答对就毕业 🎓。删词会保留进度，加回时可以继续。

## `just/` 里的辅助脚本

老师和学生运行 `just` 命令，`justfile` 按需调用这些脚本。Coding Agent 负责维护 `justfile` 和 `just/` 目录。

| 文件 | 用途 |
| --- | --- |
| `preflight.ts` | 启动前检查配置和已有进程，读出主模型 |
| `words.ts` | 读取 `data/wordlists/` 的模板，确认后原子替换当前词表 |
| `status.ts` | 只读查看心跳，输出冻结与恢复命令 |
| `json-demo.ts` | 使用到期词出题，保留原始 JSONL，按角色着色 |
| `demo-hint.ts` | 只在 JSON 演示中提供只读工具，返回出题场景 |

## 开发检查

`just check` 做类型检查。`just test` 用 Node 的测试器和模拟 Pi 子进程验证流程，不调用真实模型。Pi 1.10.0 支持本仓库使用的全部启动参数，包括 `--no-mcp`。运行时数据和最近一次提示词已加入 Git 忽略列表，`context/words.txt` 会随 Git 提交。分享课堂材料前检查词表是否含有个人信息。
