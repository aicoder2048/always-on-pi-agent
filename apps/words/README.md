# Words 单词教练

在项目根目录运行 `AOA_WORDS=on AOA_NEWS=off just aoa`。在 Pi 输入 `/aoa:words` 查看学习统计，或用 [`/aoa:words open`](../../docs/v2.1.5-quickstart.md) 打开本机网页。生成和批改会调用[教练模型](models/worker-subagent.md)。

- 「词库」支持搜索、朗读、添加单词、申请删除和切换词表。也可在终端用 `just words` 查看和切换[词库](data/SOURCES.md)。网页发音使用浏览器的朗读功能。
- 「练习」用于请求出题、打开题单、逐题作答、跳过、重答、交卷与退出练习。TUI 可继续与青鸟聊天，未交卷的练习进度保留。
- 「学习进度」查看本册轮次、今日新词、最近批改和错题。`/aoa:alwayson memory set words.likes 恐龙` 保存 Words 学习偏好，`/aoa:alwayson memory` 查看长期记忆。
- 「设置」管理定时复习与主动闲聊，可暂停、恢复、调整闲聊触发条件和间隔、立即试聊。TUI 的 `/aoa:alwayson timer` 提供全局定时计划概览。
- `/aoa:alwayson permission` 查看[工具规则](tools/custom.md)。申请删除词条后，回到 TUI 用 `/aoa:alwayson inbox` 核对任务和参数，再用 `/aoa:alwayson inbox approve 任务号` 或 `/aoa:alwayson inbox deny 任务号`。只有批改任务可以记分。
- 停用后保留进度，重新启用即可继续练习。首次启用从旧路径复制词表、发音缓存和最近的提示词，之后使用 `context/apps/words/`。成绩、试验与答题记录由 [database](database/) 管理。

[使用细节](guide.md) · [课堂操作](guide.md#先试一组题) · [离线验收](../../docs/v2.1.5-quickstart.md)
