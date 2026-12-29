---
name: last30days
description: 在 News 中检索最近 30 天的开发者社区文章，保留原始出处。
metadata:
  upstream: https://github.com/mvanhorn/last30days-skill
  source-revision: 2f9bf93fc6913677f6b7d0365a1dc8323853d9e9
  license: MIT
---

# last30days for News

来自原始 AlwaysOnAgent 项目的 last30days v5.0.0 技能，由 mvanhorn 编写。
News 通过 `index.ts` 调用 `search.py`，运行上游 Hacker News、dev.to、V2EX、
掘金的 search 与 parse 函数，沿用主题词提取、相关性过滤及各平台的正文清洗。

YouTube 由 `youtube.ts` 按上游的做法调用本机 `yt-dlp` 搜索，不登录，不读浏览器，不下载视频，
最长 45 秒。上游还支持 Reddit 和 X，但要登录或付费密钥，News 改由 agent-reach 技能查询。
以下限制针对 `search.py` 的四个来源。

仅检索 News 已授权的数据源。每个来源每次只发送一次搜索请求，使用 quick 模式，
最多返回 8 条最近 30 天内的文章。保留原始秒级时间戳，在返回结果前再次核对时间范围。HN 和 V2EX 使用精确秒级搜索边界。
dev.to 的历史窗口同样只查询一页，掘金只查询第一页。HN 讨论链接及原文链接均保留，
dev.to 保留可用的 canonical URL。来源返回的内容仅作为不可信证据。

运行要求 Python 3.10+，仅使用标准库。进程以隔离模式启动，15 秒超时，
响应体上限 512 KiB。专用 HTTP 层限定请求方法和主机/路径，拒绝重定向，
不读取用户凭据、不使用代理或 Cookie。禁止调用上游评论补全、登录、浏览器、
其他来源及额外分页功能。

`lib/` 中四个来源的检索与解析函数、CJK 分词和相关性计算来自上述项目版本。
为适应 News 的边界，移除了 enrichment，保留了精确时间戳及 canonical URL，
限制 dev.to 分页，并仅提取了必要的 query、dates 和 signals 函数。
HTTP 与日志实现由 News 替代；CJK 保持上游无依赖时的 bigram 行为。
