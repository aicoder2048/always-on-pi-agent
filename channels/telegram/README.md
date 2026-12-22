# 在 Telegram 上使用青鸟

Telegram 和 TUI 共同连接到青鸟宿主。停用或移走 News 后，管理私聊仍能查看宿主状态、与青鸟对话和使用已启用的应用。Pi 退出时停止收发。

## 已有机器人

先退出使用同一个机器人的其他程序，并确认机器人未使用 Webhook。一个 Bot 只由一个宿主轮询。升级前在停机状态下备份工作区的 `context/`。

1. 将原来的 `channels.json` 放在项目的 `context/channels.json`，或用 `AOA_CHANNELS` 指定路径。保留原 macOS 钥匙串项目，无需重复录入 Token。
2. 在项目目录执行 `AOA_TELEGRAM=on just aoa`。
3. 在终端输入 `/aoa:app`。等渠道显示「Telegram 收件与回执已开启」，再从管理私聊发 `/help` 和 `/apps`。首次接入新工作区会跳过积压消息。
4. 要单独验证宿主，退出 Pi 后运行 `AOA_TELEGRAM=on AOA_NEWS=off AOA_WORDS=off just aoa`。此时 `/apps` 会回复「暂无启用的应用」，`/help` 只列宿主功能。

**开启文字对话**　运行 `AOA_TELEGRAM=on AOA_TELEGRAM_CHAT=on just aoa`，使用默认多会话模式。管理员直接发文字会使用主模型额度，文字和该话题历史交给配置的模型，回复经 Telegram 发回原私聊。每个机器人和管理私聊有独立会话，重启后可继续。本机用 `/aoa:thread` 查找「远程私聊」，再用 `/aoa:thread open 编号` 只读预览，终端继续向原话题发送输入。远程聊天不开放模型工具，未知斜杠命令不会进入模型。

## 私聊命令

| 使用者 | 在 Telegram 发送 | 效果 |
| --- | --- | --- |
| 管理员 | `/help` 或 `/start`、`/apps` | 查看当前入口和启用的应用 |
| 管理员 | `/inbox`、`/approvals` | 查看最近 8 项任务和最多 10 个待审批编号。核对参数、批准和拒绝请回本机使用 `/aoa:approvals` |
| 管理员 | `/words`、`/quiz` | 查看学习统计、发起一次出题。就绪后收到通知，在本机用 `/aoa:words open` 作答。需开启多会话和对应网页 |
| 白名单私聊 | `/news 人形机器人` | 发起一次调研，可能消耗模型额度 |
| 管理员 | `/interest list`、`/news`、`/news 1` | 查看兴趣、轮换兴趣、按兴趣编号 1 调研 |
| 管理员 | `/status`、`/timer list`、`/reports` | 查看 News 状态、调研时段、简报入口。定时授权和手机阅读见 [News 指南](../../docs/v2.1.1-quickstart.md#4-简报朗读和-telegram) |

应用停用后，对应指令不再处理。终端的 `/aoa:` 命令保留在终端。Telegram 回执不会把本机 Outbox 标为已读。

## 新建配置

把 [示例](channels.example.json) 复制到 `context/channels.json`，仅允许本机账户读写。不要提交此文件或把 Token 写入文件。所有编号都用带引号的数字。

- `chatIds` 是允许使用机器人的私聊账号列表。只接受本人直接发送的私聊文本。
- `interestChatId` 指定管理者，必须在白名单内。只有一个账号时可以省略。多账号未指定时没有管理者。
- `notify: true` 开启回执、通知和管理权限。省略或设为 `false` 时仅接收白名单的指定主题调研，不回信。
- `keychainBotId` 填 Token 冒号前的机器人编号，运行 `just telegram-token` 写入钥匙串。也可移除这个字段并从环境提供 `TELEGRAM_BOT_TOKEN`。
- `tailscaleReports` 可选。仅在 News 和通知都开启时尝试启动简报私有站点。网页和录音地址不授予管理权限。

## 兼容和排查

默认关闭。显式的 `AOA_TELEGRAM=off` 可覆盖旧开关。只设置旧 `AOA_NEWS_TELEGRAM=on` 时仅接入 News，保留旧机器人的权限范围。文件查找顺序为 `AOA_CHANNELS`、`AOA_NEWS_CHANNELS`、`context/channels.json`。启动后修改开关或文件需重启。

第一次成功打开渠道时，宿主在同一数据库事务中将旧表 `news_telegram_offsets` 和 `news_telegram` 迁移到 `telegram_offsets` 和 `telegram_events`。保留游标、原消息编号、投递状态和定时绑定。旧的无任务即时回执不补发。第三方应用的成功回执在限流后可跨重启重试，发送结果未知的消息不自动重发。回退旧程序前请恢复整份备份。单独复制渠道配置不会导入其他工作区的数据。

如果 `/aoa:app` 提示未启动，核对文件路径、白名单和钥匙串。若轮询或投递失败，检查网络、Webhook 和旧程序是否仍在运行。运行 `just verify-telegram` 可用模拟 Bot 离线检查迁移、收发和权限。
