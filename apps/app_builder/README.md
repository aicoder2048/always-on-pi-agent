# 应用生成器

做新应用，也改已有的应用。青鸟问清需求后交给后台的 Pi worker，worker 在隔离的副本里写代码，通过验证后交给你。装不装由你决定。

## 使用

先运行一次 `just setup`。需要 macOS、git、just、Pi 1.10.0，以及 `pi auth login openai-codex` 登录过的 Codex 订阅。

已登记，默认停用。开启并重启青鸟：

```sh
just apps add app_builder
just aoa
```

1. 对青鸟说想做什么或想改什么，回答它的问题。青鸟回复任务号。
2. 简单的几分钟就好。worker 每轮最多 30 分钟，没通过验证会再修一轮。
3. 用 `/aoa:app_builder 任务号` 打开结果。里面用大白话写了能做什么、怎么用、要给什么权限，以及自动检查的发现。
4. 想装就点 Telegram 卡片上的「安装」，或在终端里的青鸟输入 `/aoa:app_builder install meds`。几秒后就能用，不用重启。不想要了点「退回上一版」，或输入 `/aoa:app_builder undo meds`，数据会留着。

更换时会等这个应用手上的任务做完，其他应用和对话照常，只有 Telegram 收发停一小会儿，消息不丢。新版起不来就自动换回旧版。青鸟没开时，在仓库目录运行 `just install-app meds`，加 `--undo` 撤销。

装上的代码留在 `apps/` 里，不会自动提交到 Git。

不同应用最多同时做两个，同一个应用的按先后做。控制台和 `/app_builder` 会写明在做什么、谁在等。做到一半重启青鸟，会从头重做被打断的那个，最多做三次。

可以连着提几个修改。还没装的修改会带进下一份，装最近一份就包含全部，并列出有哪几项。不想要之前那份，告诉青鸟即可。撤销过的不会再带上。

做好之后代码又变过就装不上，它会说明并且什么都不改，让青鸟重做一次即可。
修改应用时，副本带上 `apps/` 下还没提交的内容，刚装上的应用不用先提交。应用生成器不能修改自己。

## 改进建议从哪里来

| 来源 | 怎么发生 |
|---|---|
| 你 | 直接对青鸟说要改什么 |
| 青鸟，聊天时 | 发现应用不顺手，主动提出来。没当场决定的，记进建议清单 |
| 青鸟，自查 | 它做过的应用，每个版本自己看一遍代码，每次最多提两条，结果主动送到终端 |

青鸟提的建议都要你同意才动手：

```text
/aoa:app_builder suggestions     看等你决定的建议
/aoa:app_builder yes 1           同意，开始修改
/aoa:app_builder no 1            不做，以后不再提
/aoa:app_builder review meds     现在就看看这个应用
/aoa:app_builder review off      关闭自动自查，on 开启
```

自动自查每天最多一次，待定的建议满三条就停。它只能读副本和写建议，没有修改工具。它看的是代码、生成记录和以前的建议，看不到运行中的失败记录和聊天内容。

## 在 Telegram 里

管理私聊开启通知后，做好、没做成和新建议都会推送过来。命令菜单里有 `/app_builder`：

```text
/app_builder                看进度和最近的结果
/app_builder change meds 稍后提醒改成 20 分钟    照原话修改，马上开始
/app_builder suggestions    看等你决定的建议
/app_builder yes 1          同意，开始修改
/app_builder no 1           不做
/app_builder review meds    检查一个应用
/app_builder install meds   看做好的那一份，点按钮安装或更新
/app_builder undo meds      退回上一版，新装的就是卸载
```

也可以直接跟青鸟聊，做新应用、改应用都行，它会先问清楚。`change` 不会追问，要一次说清。

### 哪些能在手机上装

都能。装上的代码直接在青鸟里运行，没有沙箱，所以每次都要你点，青鸟自己没有安装工具。新增或改过的文件里有下面这些时，按钮前是 🔐，点了还要发动态验证码：

- 运行其他程序、读写电脑上的文件、读环境变量、直接打开数据库、运行时才决定执行什么代码
- 引用没见过的模块、宿主的其他代码或其他应用的代码，或者有 Python 等别的语言写的程序
- 改了 `tools/` 里的工具权限说明
- 新要 `apps`（更换其他应用）或 `sessions`（操作任何会话）能力

安装和逐封发信共用平台验证器。已有绑定继续有效。点按钮后，用 Telegram 的「回复」功能回复平台授权提示，输入当前六位数字。不要把数字单独发到聊天中。

**首次设置验证码**：在电脑的仓库目录里运行一次 `just app-code`，把显示的密钥加进手机的验证器（苹果「密码」、Google Authenticator 等），再输入一次 6 位数字确认。换手机或怀疑泄露时重新运行，旧的随即作废。连错 5 次锁 1 小时，重新运行也能解锁。密钥存在 `context/apps/app_builder/code.json`，不进 Git，做应用的 worker 读不到，但装上的应用读得到。

在终端里安装不用验证码。

联网不用验证码，会写在卡片上。这次没改过的文件不查。按钮只认卡片上那一份，安装时还会对实际文件再查一遍，并核对它和通过验证的那份一样。有 `database` 能力的应用拿得到青鸟的整个数据库，这一点只写在卡片上，不用验证码。这些检查防误伤，防不住刻意隐藏的代码。

只能从最近一份开始退。装了新的一份后，旧卡片和旧消息上的按钮不会去掉后来的修改。

你在 Telegram 里提的要求会交给 worker，而 worker 能联网，也能读你电脑上的大部分文件。能用你绑定的 Telegram 私聊的人，就能让它做事，所以要保管好手机和 Telegram 账号。

建议存在 `context/apps/app_builder/suggestions.json`。

模型在 [models/worker-subagent.md](models/worker-subagent.md) 中设置。不要填 `anthropic/*`，那会按 API 用量计费。

## 运行目录

每次生成留下 `~/.cache/always-on-agent/app_builder/<标识>-<时间>/`，失败也保留。自查记录在 `reviews/`。不会自动清理，用完可以整个删掉。

| 文件 | 内容 |
|---|---|
| `app.patch` | 交付物，验证通过才有，安装时使用 |
| `summary.md` | worker 写的大白话说明 |
| `unmet.md` | 没做到的需求，有才写，结果里也会列出 |
| `report.json` | 结果、文件、能力和各项验证 |
| `decisions.tsv` | worker 的决策记录 |
| `worker-1.jsonl` | 第 1 轮 worker 的原始输出 |
| `check-*.log` | 类型检查、守门测试、应用自带的测试、试启动的输出 |
| `repo/`、`check/` | worker 的工作副本，和只套上 patch 的验证副本 |

## 沙箱挡得住什么

worker 和验证都在 `sandbox-exec` 里运行。它们只能写自己的副本和临时目录，worker 另外能更新 Pi 的登录文件。它们读不到正式目录的 `context/` 和 `~/.ssh`。

沙箱防的是误伤，不防蓄意逃逸。worker 能联网，也能读你的其他文件。装好的应用和青鸟同进程运行，不再有沙箱，安装前请看结果里的说明、权限和自动检查。自动检查只认常见写法，没发现不等于安全。

## 测试

```sh
node --test apps/app_builder/tests/*.test.ts
```

测试用真的 git、just 和 sandbox-exec，Pi 换成脚本，不联网。

## worker 的提示词和技能

| 文件 | 怎么用 |
|---|---|
| [worker-subagent.system.md](prompts/worker-subagent.system.md) | 系统提示词，身份、规则和交付要求。用 `--system-prompt` 传入，替换 Pi 默认的 |
| [worker-subagent.build.user.md](prompts/worker-subagent.build.user.md) | 用户消息模板，每次的需求、位置和上一轮结果。开头的 `/skill:poteto-mode` 启用技能，Pi 只在用户消息里展开它 |
| [worker-subagent.change.user.md](prompts/worker-subagent.change.user.md) | 修改应用时的用户消息模板 |
| [reviewer.system.md](prompts/reviewer.system.md)、[reviewer.user.md](prompts/reviewer.user.md) | 自查时用的提示词 |
| [skills/pstack](skills/pstack/README.md) | 固定版本的技能副本，用 `--skill` 加载，只给 worker 用 |
