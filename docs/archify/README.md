# always-on-agent 架构图集（Archify）

基线：`main` @ `552e607`。用浏览器直接打开 HTML。总览图里带角标的节点可以点进子图，子图左上角能返回总览。

| # | 图 | 类型 | 对应需求 |
| --- | --- | --- | --- |
| 01 | [整体技术架构](01-overview.html) | architecture | 总览：主进程、子进程、SQLite、配置文件 |
| 02 | [多 Agent 协作](02-multi-agent.html) | sequence | (1) 青鸟主 Agent 派活 → 豆芽子 Agent 执行 → 审批 → 交付 |
| 03 | [四大基石的配置与动态构建](03-four-pillars.html) | dataflow | (2) LLM / Prompts / Context / Tools·Skills |
| 04 | [5 个原语](04-five-primitives.html) | architecture | (4) Inbox · Timer · Memory · 权限 · Outbox |
| 04b | [Inbox 任务生命周期](04b-inbox-lifecycle.html) | lifecycle | (4) 重试、审批、取消等状态 |
| 05 | [justfile 启动系统](05-launch.html) | workflow | (5) just aoa → preflight（含 Pi 版本检查）→ caffeinate → 全局 pi -e main.ts，以及配置文件 |
| 06 | [使用流程：一次完整练习](06-practice-flow.html) | workflow | 出题 → 逐题作答、自动交卷 → 判题 → 复习 |
| 07 | [功能地图](07-feature-map.html) | tree | 全部 just 命令与 Pi 斜杠命令 |
| 08 | [最佳实践](08-best-practices.html) | tree | (3) 提示词工程 · 上下文工程 · Harness 工程（叶子 detail 标了文件和行号） |

源 JSON 在 `src/`。改完后在仓库根目录运行：

```sh
node ~/.claude/skills/archify/bin/archify.mjs finalize <type> docs/archify/src/<name>.json docs/archify/<NN-name>.html --quality showcase --json --out-dir docs/archify/.review/<run>
```
