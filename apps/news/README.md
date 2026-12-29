# News 调研与简报

先运行一次 `just setup`。需要 Python 3.10 或以上版本和[主模型凭据](../../README.md#启动)，朗读还要 [uv](https://docs.astral.sh/uv/)。

新克隆的仓库默认开着 News。用 `just apps add news` 开启，`just apps remove news` 停用，数据保留。选择会保存在本机，重启青鸟后生效。只想临时停用一次，用 `AOA_NEWS=off just aoa`。

## 简报和调研

| | 简报 | 调研 |
|---|---|---|
| 怎么发起 | 选一个兴趣，或按时段轮换 | 自己填主题，或点简报里的「深入调研」 |
| 看重 | 话题的热度，最近 7 天的新内容 | 一个主题的深度，最近 30 天的材料 |
| 做法 | 主模型把兴趣拓展成 3 至 4 组搜索词，再从结果里选 1 至 5 个主题 | 只查这一个主题 |

简报逐个列出主题，写明发生了什么、大家怎么看、为什么值得看，附日期和热度。主题按热度排。互动最多的一条（至少 20 次）一定会出现，主模型没写时由程序补进快讯。只拿到标题的主题放在文末「快讯」，只留一句话和链接。没有相关的新内容，或内容都写过了，就不出简报。

## 立即调研

在 Pi 中输入 `/aoa:news` 查看调研统计，输入 `/aoa:news open` 打开本机管理网页。

- 「兴趣」页保存“人形机器人”等兴趣，也可以暂停、恢复、移除。保存兴趣不会发起调研。
- 「调研」页可填主题并点「核对并委托」，或轮换下一项已保存的兴趣、跟进已有建议。核对公开来源和主题后确认提交，每次委托生成独立任务号。轮换兴趣会出一份简报，填主题会做一次调研。可在「最近任务」查看检索、模型执行记录、任务结果并停止尚未完成的调研。
- TUI 用 `/aoa:alwayson inbox 12` 回查任务 12 的检索结果和模型调用。任务结束后控制台的排队和执行数会归零，`/aoa:alwayson inbox` 保留最近八项任务。没有出简报时，调研页会写明原因。
- 「简报」页管理历史简报、引用、朗读和归档。网页阅读保留终端未读状态。
- `just verify-news-skills` 在临时工作区运行离线验收。四个来源运行实际 Python 解析，网络、模型和 Agent Reach CLI 由测试模拟。

## 定时调研

先在 News 网页添加兴趣，记下兴趣编号。在 TUI 输入 `/aoa:bot goal new 关注人形机器人` 创建长期目标，查看 `/aoa:bot goal` 确认目标编号后，用 `/aoa:bot goal grant G1 news 7 3 1 flex` 授权目标 G1 在 7 天内最多调研 3 轮兴趣 1。示例中的目标、兴趣、期限和轮数可按实际情况调整。撤权用 `/aoa:bot goal revoke G1 news`。

回到 News 网页「定时计划」，选择有效的 flex 授权，填写时段后点「保存时段」。例如 `daily 09:00,17:00` 为每天两个时段，`weekdays 08:00-17:00 30m` 为工作日每半小时，`every 2h` 为每两小时。可调整、暂停、恢复、移除时段。同一授权的各时段共享剩余轮数。TUI 的 `/aoa:alwayson timer` 查看全局定时计划。

定时简报没有新内容时，Telegram 不发消息。失败仍会通知，手动发起的照常回复。

## 检索和语音配置

时事类主题请打开 Agent Reach 和 YouTube。Hacker News、DEV、V2EX、掘金都是技术社区，查不到多少时事。

News 网页的「设置」可调整检索引擎、公开数据源、Agent Reach、语音开关与音色，保存后重启青鸟生效。该页还可查看当前来源、主模型、配置问题和交付状态。

[应用默认配置](config.json) 随项目提供。优先级从高到低为环境变量、本机 `context/apps/news/config.json`、应用 `apps/news/config.json`。字段逐项覆盖，`sources` 数组整体替换。旧版三字段配置仍可用。修改后重启 Pi。

```json
{
  "engine": "last30days",
  "sources": ["hn", "devto", "v2ex", "juejin"],
  "agentReach": false,
  "tts": {
    "enabled": true,
    "engine": "edge-tts",
    "voice": "zh-CN-XiaoxiaoNeural",
    "newOnly": true
  }
}
```

- [last30days](skills/last30days/SKILL.md) 使用原项目的四源搜索与解析代码。只使用 Python 标准库，每组词每源查询一页，简报取最近 7 天的材料，调研取最近 30 天。来源可选 Hacker News、DEV、V2EX 的 SOV2EX 索引和掘金的任意非空子集。
- `sources` 还可以加入下面四个。它们和 `engine` 无关。

  | 来源 | 要准备什么 |
  |---|---|
  | `youtube` | `brew install yt-dlp`。不用登录，每次约十几秒 |
  | `reddit` | `agent-reach add reddit`，再 `agent-reach login reddit` |
  | `x` | `agent-reach add twitter`，再 `agent-reach login twitter`。Agent Reach 把它标为试验性。opencli 2.2.0 有时会把整页推文丢掉，News 遇到时会直接向 opencli 取回已读到的部分 |
  | `xiaohongshu` | `agent-reach add xiaohongshu`，再 `agent-reach login xiaohongshu`。搜索只有标题，没有正文。人在海外时会跳到 rednote.com，opencli 2.2.0 搜不了，要等它修复 |

  `add` 提示 opencli 版本太旧时，先运行 `opencli daemon stop`，再给 `add` 加上 `--allow-upgrade`。

  登录要你自己在 Agent Reach 打开的专用浏览器里完成，青鸟不会替你登录，只用它搜索。登录时，Agent Reach 会先试着沿用你本机浏览器里已有的登录。News 会用你的账号搜索，次数多了可能被网站限制。浏览器第一次启动要四十多秒。没装好或没登录的来源，本轮跳过并写明原因，不影响其他来源。Reddit 会按网络拦截一部分请求（403），和登录无关。opencli 2.2.0 起，英文搜索大多能直接用搜索页上的结果，中文搜索仍常失败。旧版用 `npm install -g @jackwener/opencli@2.2.0` 升级。
- 将 `agentReach` 设为 `true`，会额外把检索词交给本机 [Agent Reach](skills/agent-reach/SKILL.md) 的 Exa 公开搜索。需要 PATH 中可用的 `agent-reach`。日期未知的材料会明确标注。未启用付费后备服务。某一路限流时，其他来源仍可用于简报。
- `engine` 设为 `native` 可使用原有 TypeScript 直连接口。旧环境变量 `AOA_NEWS_SOURCE=hn` 等优先于两个文件，指定直连来源并关闭 Agent Reach。若以前导出过，运行 `unset AOA_NEWS_SOURCE` 后重启即可使用文件配置。显式空值或非法配置会阻止检索。
- 中文主题会先用主模型译成英文搜索词，拿去搜 Reddit、Hacker News 和 DEV，其他来源仍用原文，每次多用一次主模型。译不出来就都用原文。用了什么英文词写在任务的检索记录里。没有选这三个来源时不翻译。
- 主题和拓展出的搜索词会发往所选来源。指定主题每源查询一次，合计最多选入八条，来源超过四个时每个来源两条。简报每源最多查询四次，合计最多选入 24 条，拓展和撰写各最多一次。材料、写过的主题和用过的搜索词按任务发给主模型。
- 简报检索后，给最热的 Hacker News 帖子补材料，摘要和评论各最多 10 帖。只有标题的，读取帖子链接的网页自带的摘要。有评论的，取页面最前面 3 条，每条最多 300 字。只访问公开的 https 网址，拒绝本机和内网地址，不带登录信息，不读正文，网站拒绝就跳过，最多等 5 秒。这些网站会看到来自本机的访问。指定主题的调研不补材料。
- 目标内容不会发给来源或主模型。News 的技能只由 News 调用。

## 文章和卡片

简报按概览、本期主题和讨论范围组织，文末可点「深入调研」。调研文章按概览、热点、观点与争议、新进展、值得关注和讨论范围组织。没有依据的栏目可省略。卡片模式按正文要点编号，点「要点速览」跳到相应段落。点文中的材料编号可打开对应出处，文末可展开引用材料。浏览器会记住阅读模式。旧版简报保留原文与已有音频。

## 简报朗读

本机文件只需填写想调整的字段。例如只改音色时，保留其他配置并合并下面一项。

```json
{ "tts": { "voice": "zh-CN-XiaoxiaoNeural" } }
```

`enabled` 控制在线合成，`engine` 当前只支持 `edge-tts`。`newOnly` 默认是 `true`，切换音色不会替换已有的完整录音。改为 `false` 也会处理符合条件的历史简报，可能重新合成与当前音色不同的录音。

`just aoa` 默认用 Microsoft Edge TTS 晓晓（`zh-CN-XiaoxiaoNeural`）。需要 `uvx`。新简报的朗读文本会发送给微软，生成的 MP3 和 SRT 保存在本机。在 News 网页「设置」查看简报交付状态，在「简报」页打开报告后点「Edge · 晓晓」。如果提前打开，点「合成中 · 刷新」。失败一小时后重试，期间可以手动选择浏览器朗读。

`AOA_NEWS_TTS=off just aoa` 关闭合成并保留已有录音。重新启用时只处理新简报。需要补录历史时显式设置 `AOA_NEWS_TTS_BACKFILL=on`，仍会检查来源和授权。`AOA_NEWS_VOICE` 可覆盖默认音色。

## 旧授权和数据

启动会恢复有效计划。News 数据库升到版本 4 时会撤回旧的定时授权，因为简报会访问帖子链接到的网站，需要重新授权。升级后不能直接退回旧代码，升级前请先备份 `context/`。授权绑定检索方式、来源、兴趣、期限和轮数。切换检索方式或增加 Agent Reach 后，旧授权不会自动扩大。在 News 网页「定时计划」核对授权，在 TUI 用 `/aoa:bot goal revoke G1 news` 撤回原授权，再按[定时调研](#定时调研)重新授权。将 G1 换成实际目标号。News 停用时也可用 `/aoa:bot goal pause G1` 或 `/aoa:bot goal revoke G1 news`。

首次启用从旧路径复制网页和音频到 `context/apps/news/reports/`，保留报告号和相对链接。私有站点和 Telegram 均需另外启用。普通私聊不能管理时段。

[课堂操作](../../docs/v2.1.5-quickstart.md) · [渠道配置](../../docs/v2.1.1-quickstart.md) · [配置样例](../../channels/telegram/channels.example.json) · [数据库与迁移](database/)
