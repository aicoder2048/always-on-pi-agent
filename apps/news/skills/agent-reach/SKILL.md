---
name: agent-reach
description: News 的可选检索来源，通过本机 Agent Reach CLI 搜索公开网页，以及登录后的 Reddit、X 和小红书。
---

# Agent Reach

## 公开网页（`index.ts`）

News 仅使用预先安装在 PATH 中的 `agent-reach` CLI，以 Exa 公开网页检索补充材料。查询由 News 调用端构造，每次执行一次 `agent-reach web search --backend exa --limit 8 --timeout 12 -- <查询>`，最多返回八条可引用的 HTTP(S) 网页结果。

运行使用独立临时 HOME、工作目录和有限环境变量，结束后清除临时目录。最多等待 15 秒，限制输出为 512 KiB，支持任务取消。结果含标题、摘录、公开网页链接及发布日期。已有有效日期的结果限定在任务截止时间前 30 天，缺少发布日期的条目标记为未知。搜索摘录可能不完整。

依赖由使用者自行准备。该能力只执行网页搜索，不读取结果链接，不使用其他站内渠道、浏览器会话、用户密钥或代理，不安装、登录、配置、自动更新或执行平台写操作。CLI 或公开搜索服务不可用时，本次检索失败，由 News 调用端处理。

## 要登录的网站（`sites.ts`）

Reddit、X 和小红书用 `agent-reach <渠道> search --backend opencli` 查询，每次最多八条，最长 100 秒，三个网站排队使用同一个浏览器。登录状态存在用户主目录的 `~/.agent-reach`，所以这里保留真实 HOME，其余环境变量、密钥和代理都不传。X 的结果因 opencli 的缺陷被整页丢掉时，改为直接运行一次 `opencli twitter search --coverage true`，用同一个浏览器取回已读到的推文。只搜索，不发帖、不点赞。安装和登录由用户自己运行 `agent-reach add` 和 `agent-reach login`。没装好、没登录或限流时，本轮不再重试。
