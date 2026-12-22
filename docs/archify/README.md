# always-on-agent 架构图集（Archify）

> 图 01、02、03、05、07、08 仍画有单会话模式，课堂路线里的 `/quiz` 等命令也是旧写法。单会话和终端作答已经退役，练习改在 Words 网页完成，现行用法以 [README](../../README.md) 为准。图集待应用解耦完成后统一重画。

用浏览器直接打开 HTML。总览图里带角标的节点可以点进子图，子图左上角能返回总览。

**课堂路线**　打开 [01 总览](01-overview.html)，点「会话管理器」进入 [09 切换话题](09-sessions.html)。再用 [06 练习](06-practice-flow.html) 解释何时交卷，用 [07 命令](07-feature-map.html) 查编号和恢复命令。

终端运行 `just aoa demo`。平时直接说话即可。用 `/quiz` 发起一组多题练习，打开题卡，答完第 1 题后问学生「现在说讲个故事会怎样？」普通文字会成为答案。用 `/thread` 查练习号，`/thread new 昆虫故事` 开始聊天，再用 `/thread open 12` 回到第 2 题。12 换成实际会话号。

| # | 图 | 类型 | 对应需求 |
| --- | --- | --- | --- |
| 01 | [整体技术架构](01-overview.html) | architecture | 总览：主进程、会话管理器、子进程、SQLite、配置文件 |
| 02 | [多 Agent 协作](02-multi-agent.html) | sequence | (1) 青鸟主 Agent 派活 → 豆芽子 Agent 执行 → 审批 → 交付 |
| 03 | [四大基石的配置与动态构建](03-four-pillars.html) | dataflow | (2) LLM / Prompts / Context / Tools·Skills |
| 04 | [5 个原语](04-five-primitives.html) | architecture | (4) Inbox · Timer · Memory · 权限 · Outbox |
| 04b | [Inbox 任务生命周期](04b-inbox-lifecycle.html) | lifecycle | (4) 重试、审批、取消等状态 |
| 05 | [justfile 启动系统](05-launch.html) | workflow | (5) just aoa → preflight（含 Pi 版本检查）→ caffeinate → 全局 pi -e main.ts，以及配置文件 |
| 06 | [使用流程：一次完整练习](06-practice-flow.html) | workflow | 出题 → 逐题作答、自动交卷 → 判题 → 复习 |
| 07 | [功能地图](07-feature-map.html) | tree | 常用 just 命令、Pi 斜杠命令与多会话控制 |
| 08 | [最佳实践](08-best-practices.html) | tree | (3) 提示词工程 · 上下文工程 · Harness 工程 |
| 09 | [多会话切换](09-sessions.html) | sequence | 保存第 1 题 → 另开故事话题 → 回到第 2 题 |

### 从图追到代码

- [启动开关](../../justfile) 和 [Pi 扩展](../../extensions/main.ts) 负责启动和装配。`demo` 只控制计时。
- `just` 或 `just list` 列出命令。`just main-model` 和 `just worker-model` 查看各自的模型，加 `deepseek` 或 `openai-codex` 切换[模型配置](../../models/)。
- [课程适配器](../../extensions/session-host.ts) 处理题卡、任务归属与输出交付。[会话管理器](../../extensions/sessions/index.ts) 负责选择话题、排队和恢复。
- [SQLite 索引](../../extensions/sessions/store.ts) 保存选择和事件，[Pi SDK 适配器](../../extensions/sessions/pi-runtime.ts) 管理每个话题的 JSONL。图 09 的源码链接固定到实现提交，远端有该提交后才能在线打开。

### 重新生成

修改 [src/](src/) 下对应的 JSON 后，在仓库根目录运行。以下以图 09 为例，检查记录写入新目录，避免覆盖之前的浏览器检查结果。

```sh
review=$(mktemp -d)
node ~/.agents/skills/archify/bin/archify.mjs finalize sequence \
  docs/archify/src/sessions.sequence.json docs/archify/09-sessions.html \
  --quality showcase --repo-root . --json --out-dir "$review"
```

确认四项检查均为 `pass`，再把本次生成的检查记录和 HTML 一起更新。
