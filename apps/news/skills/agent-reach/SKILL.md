---
name: agent-reach
description: News 的可选公开网页补充检索来源，通过本机 Agent Reach CLI 的 web search 获取搜索结果。
---

# Agent Reach

News 仅使用预先安装在 PATH 中的 `agent-reach` CLI，以 Exa 公开网页检索补充材料。查询由 News 调用端构造，每次执行一次 `agent-reach web search --backend exa --limit 8 --timeout 12 -- <查询>`，最多返回八条可引用的 HTTP(S) 网页结果。

运行使用独立临时 HOME、工作目录和有限环境变量，结束后清除临时目录。最多等待 15 秒，限制输出为 512 KiB，支持任务取消。结果含标题、摘录、公开网页链接及发布日期。已有有效日期的结果限定在任务截止时间前 30 天，缺少发布日期的条目标记为未知。搜索摘录可能不完整。

依赖由使用者自行准备。该能力只执行网页搜索，不读取结果链接，不使用其他站内渠道、浏览器会话、用户密钥或代理，不安装、登录、配置、自动更新或执行平台写操作。CLI 或公开搜索服务不可用时，本次检索失败，由 News 调用端处理。
