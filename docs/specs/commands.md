# 按概念整理命令

**状态**　用户已确认（2026-12-22）　｜　**范围**　终端 `/aoa:` 命令与 Telegram 命令

## 1. 问题

- 终端有 14 个平铺的命令，Telegram 另有一套，看不出哪个命令属于哪个概念。
- 同一个词两边意思不同：终端 `news` 是看统计，Telegram `/news` 会直接发起调研，耗模型额度。
- 同一份简报有三个编号：输出 292、任务 335、简报 R6。
- 写错或不支持的命令，Telegram 没有任何回应。

## 2. 命令表

终端加 `/aoa:`，Telegram 只加 `/`，其余一样。例如 `/aoa:alwayson timer` 和 `/alwayson timer`。

| 一级 | 二级 | 三级和参数 |
|---|---|---|
| `bot` 本体 | `identity` | |
| | `goal` | `G1`、`new 目标`、`pause G1`、`resume G1`、`cancel G1`、`grant G1 应用 …`、`revoke G1 应用`、`history [G1]` |
| | `thread` | `12`、`new [标题]`、`stop [12]`、`resolve 事件号` |
| `alwayson` 常驻 | `heartbeat` | |
| | `timer` | 只读，时段在应用网页里改 |
| | `inbox` | `335`、`stop 335`、`approve 335`、`deny 335`、`resolve 335 confirm` |
| | `outbox` | `335`，不带参数时只列未读 |
| | `memory` | `set likes 恐龙` |
| | `permission` | 只读，审批在 `inbox` |
| `agent` 四大基石 | `main`、`worker` 等角色 | `model`、`prompt`、`context`、`tools`、`last` |
| | `last` | 汇总所有角色最近一次调用 |
| | `log` | `335` 看任务的调用，`main` 看主智能体的历次调用 |
| `news` | `机器人`、`335`、`open` | |
| | `add`、`remove` | `机器人` |
| `words` | `quiz`、`335`、`open` | |
| `help` | `menu`、`version` | |

心跳说明程序此刻还在运行，是「常驻」的前提，所以归 `alwayson`。它不算在五大机制之内。

## 3. 规则

1. **停在任何一级都只是查看**。不花额度，也不改东西。`help` 等于 `help menu`。
2. **动词在前，对象在后**。`stop 335`、`pause G1`、`add 机器人`。
3. **只写编号就是打开**。任务只用任务号，输出号和简报号不再显示。话题用话题号，目标用 G 编号。
4. **做不到就说明原因**。只对管理私聊说明，其他账号仍不回应。

`news 机器人` 先对照已保存的兴趣，忽略大小写。是兴趣就出简报，不是就调研这个主题。

## 4. Telegram

青鸟自身的内容，在 Telegram 上能看，不能改。下列命令只回复「请在本机使用」：

| 只能在本机做 | 命令 | 原因 |
|---|---|---|
| 审批 | `inbox approve`、`deny`、`resolve` | 放行智能体申请的危险操作 |
| 授权 | `goal grant`、`revoke` | 允许应用在限额内自己运行，会花模型额度 |
| 修改本体 | `goal new`、`pause`、`resume`、`cancel`，`memory set` | 改变目标和记忆 |
| 操作话题 | `thread 12`、`new`、`stop`、`resolve` | 操作的是终端里的聊天，Telegram 有自己固定的话题 |
| 看聊天原文 | `agent last`、`agent 角色 last`、`agent log` | 会把本机的聊天内容发到 Telegram |

`inbox stop 335` 和应用命令照常可用。

## 5. 旧命令

旧命令名和旧参数顺序全部去掉，不保留兼容。两套并存会混淆。

| 原来 | 现在 |
|---|---|
| `identity`、`goals`、`thread` | `bot` 的二级命令 |
| `heartbeat`、`timer`、`inbox`、`outbox`、`memory`、`permissions` | `alwayson` 的二级命令 |
| `approvals` | `alwayson inbox` |
| `inbox 335 log`、`inbox main` | `agent log 335`、`agent log main` |
| `inbox E1` | 去掉。Words 试验已冻结，数据不动 |
| `app` | 去掉。`help` 列已启用的应用，`news` 等命令说明自己为何没启动，`alwayson` 显示 Telegram 连接，`just apps list` 列全部应用 |
| Telegram 的 `/reports`、`/interest`、`/timer` | `news`。时段在网页改，或直接说「每 2 小时调研一次」 |
| Telegram 的 `/quiz` | `/words quiz` |

## 6. 怎么改

- 宿主维护一张命令表，终端、Telegram 菜单和 `help` 都从它生成。
- 宿主不认识具体应用。应用运行时的 `command` 处理自己的参数，`usage` 列出用法，`stop` 停止自己的任务。`open` 和任务号由宿主统一处理。
- 每个应用只有一个入口，就是应用标识。
- 不改数据库。

## 7. 步骤

每步先写失败测试，再实现，单独提交。

| 步骤 | 内容 | 状态 |
|---|---|---|
| 1 | `news`、`inbox`、`words` 两边统一，不认识的命令有回应 | 已完成 |
| 2 | 改成上面的两级、三级命令，去掉旧命令。加测试守住两边一致。更新面板和文档 | 已完成 |
| 3 | 常用命令设 alias，例如 `inbox` | 暂缓。用户决定先用一段时间，真有需要再做（2026-12-22） |
