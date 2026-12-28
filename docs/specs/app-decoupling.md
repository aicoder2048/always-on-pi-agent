# 应用解耦：让青鸟不认识任何一个应用

**状态**　五个阶段全部完成，真实工作区已升级　｜　**更新**　2026-12-22　｜　**代码基线**　见下表

**目标**　宿主只认一份应用契约。装上、停用、移走或换成第三方应用，都不改宿主代码。Words 和 News 与示例应用走同一条路。

相关文档：[应用边界 V2.1.2](../architecture/v2.1.2-app-boundaries.md) · [接入应用](../../apps/README.md) · [路线图](../architecture/roadmap-handoff.md)

## 实施进度

| 阶段 | 状态 | 提交 |
|---|---|---|
| 1 收尾与瘦身 | 已完成 | `54735ab`、`d666f05`、`681eaba`、`4948487`、`8d69c27` |
| 2 目标系统通用化 | 已完成，Words 试验已冻结 | `1767698`、`67dc0ae`、`4d1d409`、`5b60480`、`b2a2932` |
| 3 契约与只读贡献 | 已完成 | `93b9aec`、`fd69108`、`5972c94`、`0f76188`、`02b43c5`、`e2b0b7c` |
| 4 取消特权通道 | 已完成 | `2942578`、`2117788`、`5733c76`、`76a3e08`、`0600cf3` |
| 5 清单、守门与验收 | 已完成 | `bee3eab`、`b1947cb`、`c0f5fc1`、`eb4cbbf`、`aa10787`、`ed109c0`、`68de95d` |

提交都已推送到 `main`，随标签 `V2.1` 发布。真实数据库已在 2026-12-22 首次启动时升级，完整性和外键检查正常，进度、简报、目标与会话条数和备份一致。其他工作区首次用新代码启动时才会迁移。

第 5 节已实现，其中 Words 的授权、反馈和规划随后冻结。第 4 节的契约已接通，以 [app-api.ts](../../runtime/app-api.ts) 为准，与最初设计的差异见 [Stage 4](#stage-4-取消特权通道) 和 [Stage 5](#stage-5-清单守门与验收) 的出入。

## 1. 开工前的情况

裸启动已经干净，宿主源码还没有。以下结果是开工前在临时副本实测的，其中裸启动提示词的残留已在 Stage 3 去掉，类型检查一项要等 Stage 5。

| 检查 | 结果 |
|---|---|
| 两个应用都停用时加载的应用文件 | 0 个（仅 Words 24 个，仅 News 38 个） |
| 两个应用都停用时的应用数据表 | 0 张 |
| 删除两个应用目录后启动 | 正常 |
| 删除两个应用目录后做类型检查 | 失败。`bridge.ts`、`host.ts`、`registry.ts`、`session-host.ts` 引用了应用类型，`just/` 下两个验收脚本也会失败 |
| 裸启动时主模型的提示词 | 残留「Words 已停用……收到单词练习或改词请求时……」 |

根因是有两套接入方式。第三方应用走 [capabilities.ts](../../runtime/capabilities.ts) 的通用契约，Words 和 News 由 [host.ts](../../runtime/host.ts) 按名字单独接线。通用契约又太窄：清单可以写 `model`、`tools`、`tts`、`web`，`AppApi` 却没有对应接口。

## 2. 范围

**要做**

- 所有应用使用同一份契约，宿主删除按应用名写的分支。
- 目标、授权和反馈归青鸟，具体动作归应用。
- 退役单会话模式（已完成）。
- News 一起改造。网页改动已收尾并提交，接入方式随后续阶段改造。

**不做**

- 热插拔。增减应用仍在下次启动生效。
- 沙箱、插件市场、远程安装。只装可信代码，应用与宿主同进程。
- 分库。继续共用 `context/memory.db`，保留跨表事务。
- 改动用户可见功能。除第 5 节的目标命令和第 7 节列出的项目外，命令、网页和数据保持原样。

## 3. 分工

| 归属 | 青鸟（core、runtime、channels、services） | 应用（`apps/<id>/`） |
|---|---|---|
| 对话 | 会话、历史、主模型调用 | 提示词片段、给主模型的工具 |
| 任务 | Inbox、Outbox、审批、去重、重试状态 | 任务种类、执行方法、结果展示 |
| 目标 | 目标树、授权、撤权、反馈原话与编号 | 可申请的动作、规划、试验、判断结果 |
| 界面 | 控制台布局、网页会话、Telegram 收发 | 摘要、页面、命令、动作 |
| 数据 | 公共表 | 自己的表与 `context/apps/<id>/` |

### 三种决定分开保存

| 问题 | 谁决定 | 存在哪里 |
|---|---|---|
| 应用想用什么能力 | 应用作者 | `apps/<id>/app.json` 的 `capabilities` |
| 宿主准许什么能力 | 安装者 | [installed.json](../../apps/installed.json) 的 `allow` |
| 这台机器要不要启动 | 使用者 | `context/apps.json`，由 `just apps` 管理 |

应用不能给自己授权。`apps/` 下没有登记的目录不会自动加载。宿主先比对清单和准许范围，再执行应用代码。

## 4. 应用契约

`app.json` 只放静态信息，应用停用时也能读取，不必执行应用代码。

```json
{ "id": "words", "name": "Words", "version": 1,
  "capabilities": ["jobs", "mail", "tools", "web"], "channels": ["tui", "web"] }
```

五项都必填，只写在这里，`index.ts` 不重复。入口 `index.ts` 导出命令、任务和 `start` 等，与清单合成一个模块（`AppModule`），`start(host)` 返回运行接口（`AppRuntime`），都可以省略。完整类型与说明只写在 [app-api.ts](../../runtime/app-api.ts)，这里不再抄一份。

| 类别 | `AppRuntime` 的成员 |
|---|---|
| 生命周期 | `poll`、`close` |
| 界面 | `summary`、`stats`、`status`、`run`、`timers`、`permissions`、`web` |
| 对话 | `prompt`、`tools`、`agents`、`created` |
| 任务与输出 | `mail`（清单说明、卡片、打开、归属会话、自动展示）、`decided`、`resolve` |
| 记忆、目标、渠道 | `notes`、`goals`、`goalsChanged`、`telegram`、`channelReady` |

`AppHost` 向应用提供：`api`（任务、输出、存储、文件）、`db`（限定到本应用的数据库句柄）、`sessions`（主会话）、`models`、`signal`、`show`、`notify`、`report`、`unit`、`tui`、`identityVersion`、`channelStatus`、`hasWeb`。需要能力的成员，未获准时一取就报错。

规则：

1. **简单应用保持简单。** 现有 `commands`、`tasks`、`summary` 写法继续可用，由适配层转成上述结构。[接入文档](../../apps/README.md)里的 hello 应用只需补一份 `app.json`，代码不变。
2. **宿主只遍历，不点名。** 需要应用参与时，遍历已启动的 `AppRuntime`。
3. **命令先登记，后启用。** Pi 命令在挂载扩展时登记，那时应用还没启动，所以命令名和说明必须是静态的。宿主为每个应用自动登记 `/aoa:<id>` 和 `open`。
4. **坏应用不拖垮青鸟。** 单个应用启动失败时回滚它的事务，青鸟继续启动，`/aoa:app` 和该应用的命令都说明失败原因。与宿主或其他应用重名的命令、未获准的能力，也只停用这个应用，不覆盖已有命令。运行中 `poll` 报错只提示。
5. **应用只从一处引用宿主。** `runtime/app-api.ts` 汇总公开的类型和函数，宿主内部重构不再牵动应用。

## 5. 目标系统

本节已在 Stage 2 实现。Words 的授权、反馈、规划与更正随后[冻结](#目标功能的去留已定)，下文涉及 Words 的写法只在离线验收中可用。

### 开工前的问题

- [goals.ts](../../core/goals.ts) 的授权默认值是 `words` + `reduceHint` + `due-review`。`grant G1 7 3` 只能授权给 Words，未启用 Words 也能成功。
- `feedback`、`history`、`E1` 和规划直接找 Words。News 的授权另走 `news_grants` 再同步。
- `goals.evidence` 指向 Words 的反馈表。旧库（含当前真实库和 [v211 样本](../../tests/fixtures/v211.sql)）带外键 `REFERENCES goal_feedback`，新库没有。News 若写入自己的反馈编号，旧库会被外键拒绝，新库会与 Words 撞号。这直接挡着 V2.2。

### 数据迁移：只增不改

新增公共反馈表，由青鸟统一发放 `E` 编号。

```sql
CREATE TABLE goal_evidence(
  id INTEGER PRIMARY KEY, app TEXT NOT NULL, goal INTEGER NOT NULL REFERENCES goals,
  body TEXT, revision INTEGER UNIQUE REFERENCES goal_evidence, created INTEGER NOT NULL
);
INSERT INTO goal_evidence SELECT id,'words',goal,body,revision,created FROM goal_feedback ORDER BY id;
ALTER TABLE goals ADD COLUMN source INTEGER REFERENCES goal_evidence;
UPDATE goals SET source=evidence WHERE evidence IS NOT NULL;
CREATE UNIQUE INDEX goal_source ON goals(source);
```

- **编号不变。** `E7` 还是 `E7`，历史记录和模型调用里的引用仍然有效。
- **不重建 `goals`。** 旧列 `evidence` 保留但不再写入。新旧两种表结构走同一段迁移。
- **没有 `goal_feedback` 的新库**跳过回填。
- `goal_feedback` 继续由 Words 保存批改号、单词和试验阶段，编号取自 `goal_evidence`。反馈原话以公共表为准，撤回时两处一起清空。
- Words 的 `trial_rights` 视图改用 `goals.source`。Words 停用时不碰它，下次启用时重建。
- `goal_grants` 的旧列默认值无法直接去掉，也不重建。代码写入授权时必须写明应用、动作和范围，由测试守住。
- `goal_schema` 从 1 升到 2。旧代码会拒绝打开新库，回退要连同备份一起恢复。

已在 v211 样本的内存副本上演练：补入一条 `E7` 后迁移，新写入的 News 反馈得到 `E8`，目标写入成功，外键检查为空。

### 命令

| 命令 | 改动 |
|---|---|
| `/aoa:goals grant G1 words 7 3` | 必须写应用名，参数由应用解析（Words 授权随后冻结）。旧写法 `grant G1 7 3` 报错并给出新写法 |
| `/aoa:goals grant G1 news 7 3 1 flex` | 不变 |
| `/aoa:goals revoke G1 <应用>` | 必须写应用名。应用停用或移走后仍可撤权 |
| `/aoa:goals feedback <应用> …` | 新增应用名，后续参数由应用解析 |
| `plan E1`、`correct E1`、`retract E1`、`resolve E1`、`history E1` | 写法不变，按编号找到所属应用 |

未启用的应用不能获得新授权。News 继续保存自己的轮数、来源和时段，公共表记录授权是否有效。V2.2 的 News 反馈功能不在本次范围内，本次只保证它有地方可写。

## 6. 耦合清单

改造时逐项划掉。「阶段」对应第 8 节。

| 位置 | 现在写死的内容 | 改成 | 阶段 |
|---|---|---|---|
| `justfile`、`core/config.ts`、`runtime/registry.ts` | `AOA_SESSIONS`、`requiresSessions` | 已完成 · 删除 | 1 |
| `runtime/host.ts`、`apps/words/index.ts` | `coach.legacy`、单会话事件与工具 | 已完成 · 删除 | 1 |
| `runtime/session-host.ts` | `assertCanDisable`、`checkLegacyWorkspace` | 已完成 · 删除 | 1 |
| `runtime/telegram.ts` | `AOA_NEWS_TELEGRAM` 仅 News 模式、`AOA_NEWS_CHANNELS` | 已完成 · 删除（决定 2、3），旧变量给出提示 | 1 |
| `core/goals.ts` | 默认 Words、`history`、`evidence`、`wordsEnabled`、撤权时特判 News | 已完成 · `GoalApp` 与 `goal_evidence` | 2 |
| `runtime/host.ts` 目标命令 | 直接调用 Words 规划器和 News 授权 | 已完成 · `GoalApp.grant`，宿主不再传递规划器（Words 试验现已冻结）。命令后的 `interrupt` 已在 Stage 4 改成 `goalsChanged()` | 2 |
| `core/config.ts` | `newsEnabled`、`wordsEnabled`、豆芽名字、Words 提示词、教练模型路径 | 已完成 · `prompt()`，其余移到 `apps/words/config.ts` | 3 |
| `core/prompts/main-agent.system.md` | `<!-- Words -->` | 已完成 · `<!-- Apps -->` | 3 |
| `core/agent.ts` | `worker`、`researcher` 特判，工具与交卷文案 | 已完成 · `agents()`，工具名与用途静态登记 | 3 |
| `core/notes.ts`、`/aoa:memory` | `words`、`news` 前缀 | 已完成 · 已登记的应用标识（含停用的）、`notes` | 3 |
| `core/identity.ts` | 用两个应用的旧文件判断残留历史 | 已完成 · `context/apps/<id>/` 下有子目录或 `last-prompt.md` 才算 | 3 |
| `runtime/db.ts` | `enqueue`、`claim`、`mail` 默认 `"words"` | 已完成 · 应用名必填 | 3 |
| `runtime/db.ts` | `takeMail`、`expireSmalltalk`、`decide` | 已完成 · 移到 `apps/words/database/jobs.ts` | 3 |
| `runtime/heartbeat.ts` | 闲聊计时、任务来源文案 | 已完成 · `timers()`、`jobLabels` | 3 |
| `/aoa:timer`、`/aoa:permissions`、Telegram 定时概览 | 两个应用各写一段 | 已完成 · `timers()`、`permissions()` | 3 |
| `just/preflight.ts`、`just/model.ts` | 检查词表、教练模型 | 已完成 · `preflight()`，模型文件路径由 `justfile` 传入 | 3 |
| `runtime/session-host.ts` | 工具、未读、会话归属、网页、停用提示都调用 Words | 已完成 · `tools()`、`created()`、`mail`、`web`、`status()` | 4 |
| `runtime/host.ts` | 启动、轮询、关闭、审批、摘要、网页的专用分支 | 已完成 · 同一段循环遍历 `AppRuntime` | 4 |
| `/aoa:inbox resolve` | News 与 Words 各写一段核对逻辑 | 已完成 · `resolve()`，省略时由宿主核对 | 4 |
| `runtime/bridge.ts` | `statsSnapshot`（`round`、`quiz`、`skip`、`back`、`done` 已在 Stage 1 删除） | 已完成 · 通用 `Display` | 4 |
| `runtime/host.ts` 渲染器 | `renderStats` 识别词表统计 | 已完成 · 通用卡片，或 `{ app, view }` 加应用的 `render` | 4 |
| `mountHost(pi, provider)` | News 的测试替身作为宿主参数 | 已完成 · `doubles` 按应用标识注入，应用从 `host.double` 取 | 4 |
| `channels/tui/views.ts` | `newsOutboxCard`、`readBrief` | 已完成 · News 的 `mail.card`；没有人用的 `brief-panel.ts` 一并删除 | 4 |
| `channels/tui/command-editor.ts` | 命令正则里的应用名 | 已完成 · 由已登记且有补全的命令生成 | 4 |
| `runtime/telegram.ts`、`telegram-router.ts` | 保留词、`progressIds`、`startSite` | 已完成 · 保留词取自其他接收器，动作声明 `progress`，`channelReady()` | 4 |
| `apps/news/database/schema.ts` | 在公共 `outbox` 上建 `one_news_delivery` 索引 | 已完成 · 加上 `app='news'` 条件，由 News 保留 | 4 |
| `runtime/registry.ts` | `loadApp` 的 Words、News 类型重载 | 已完成 · 统一返回 `AppModule` | 5 |
| `just/verify-autonomy.ts`、`verify-v21.ts`、`justfile` | 应用专用脚本 | 已完成 · 移到 `apps/<id>/just/`，原命令名保留 | 5 |

**允许保留应用名的地方**：旧库迁移（`runtime/db.ts` 的归属回填、`runtime/migrate.ts`、`channels/telegram/index.ts` 的旧表搬迁、第 5 节的反馈回填）、测试、文档、`justfile` 中转发到应用目录的命令。

## 7. 已确认的决定

2026-12-22 用户确认全部按建议执行。决定 1、2、3、6、7 已在 Stage 1 落实，决定 5 已在 Stage 2 落实，决定 4 和 8 已在 Stage 4 落实，决定 9 已在 Stage 5 落实。

| # | 问题 | 决定 | 理由 |
|---|---|---|---|
| 1 | 终端逐题作答要不要一起删除 | 删除 | 当时 `host.ts` 固定 `webOnly: true`，正式启动已经只能在网页作答，这条路径只有测试会走到。代价是改写一批测试，见 Stage 1。删除后契约不需要「应用接管终端输入」 |
| 2 | 旧开关 `AOA_NEWS_TELEGRAM=on`（仅 News 使用 Telegram） | 退役，启动时提示改用 `context/channels.json` | 它要求宿主认识 News |
| 3 | 旧变量 `AOA_NEWS_CHANNELS` | 退役，改用 `AOA_CHANNELS` | 同上 |
| 4 | 单个应用启动失败时 | 停用该应用，青鸟继续启动 | 青鸟不应因应用而倒下。现有两项测试要求整体拒绝启动，需要改写 |
| 5 | 目标命令必须写应用名，旧写法 `grant G1 7 3`、`revoke G1`、`feedback …` 失效 | 接受，报错时给出新写法 | 默认指向 Words 正是耦合所在 |
| 6 | News 网页还有哪些没做完 | 用户未另列遗留项，按 Stage 1 的通用核对项收尾 | 从差异里看不出原计划 |
| 7 | 工作区里其他未提交改动（`just apps list`、Words 提示词、`context/words.txt`、路线图） | 开工前分别提交。`context/words.txt` 是用户用 `just words tech` 选的词库，属有意改动 | 避免与改造混在一起 |
| 8 | 第三方应用的主动送达（Stage 4 开工前追加） | 纳入，按应用单独准许，默认关闭 | 没有它，提醒类应用只能让人自己来翻未读 |
| 9 | 应用自己的 `preflight()` 没通过时（Stage 4 结束时追加） | 放宽，只停用该应用，青鸟继续启动，Stage 5 实施 | 与决定 4 一致。代价是词表缺失时不再拦住启动，所以原因要在启动提示和 `/aoa:app` 里写清楚 |

闲聊到达后「把下一次输入导向该会话」是正在使用的功能，保留为通用会话接口。

## 8. 实施计划

共五个阶段，依次进行。每个阶段分成若干小提交，每次提交前 `just check` 和 `just test` 必须通过。阶段结束时再跑全部 `verify-*` 离线验收。

**开始前**　退出 Pi，备份整个 `context/` 与模型配置。迁移只在临时副本演练，全部验收通过后才用于真实工作区。

### Stage 1: 收尾与瘦身

**Goal**: 提交 News 网页改动，退役单会话，先减代码再设计接口。

1. News 收尾。核对工作台、归档首页、简报页的三种配色和手机宽度，以及筛选、朗读、导出、设置、断线恢复。修完发现的问题后单独提交。
2. 删除单会话。`AOA_SESSIONS=off` 启动时报错，说明已退役；设为 `on` 或不设都正常启动。
3. 按决定 1 删除终端作答路径。
4. 按决定 2、3 删除 News 专用的 Telegram 开关。
5. 更新 README 和相关 quickstart。

**Success Criteria**: 工作区没有未提交的 News 改动；`runtime/` 与 `apps/words/` 中不再有单会话、`webOnly` 和仅 News 使用 Telegram 的分支。
**Tests**（动手前的估计）: 在副本中同时停掉单会话、终端作答和停用检查后，330 项测试有 26 项失败：`session-host` 19 项、`cli` 3 项、`session-entry` 2 项、`news-host` 与 `v2` 各 1 项。其中单会话入口本身只影响 2 项，其余多数借用旧路径验证恢复、去重和审批，要改从网页入口验证，不能直接删除。只验证单会话的用例才删除。`news-skills` 中切换 `AOA_SESSIONS` 的用例和 `telegram-host` 的仅 News 用例不在这 26 项里，也要改。保留「旧单会话留下的任务由多会话接管」用例。
**Status**: Complete（2026-12-22）

**结果**

- 五项都已完成，非测试代码净减约 600 行。没有改表结构，不需要迁移数据。
- `just check`、`just test`（329 项）和全部离线 `verify-*` 通过。在临时副本用真实 Pi 验证了启动、查看应用、新建会话、打开输出和退出，`AOA_SESSIONS=off` 会报退役并拒绝启动。
- 只设旧 Telegram 变量时，青鸟照常启动但不连接，并提示改法。「仅 News」没有等价开关：改用 `AOA_CHANNELS` 后，管理私聊也能使用宿主和 Words 的指令。
- 原先没有「旧单会话留下的任务由多会话接管」用例，已补上，从没有任何会话表的旧库出发。

**遗留**

- News 断线补读只在浏览器里核对过，仓库内没有自动测试。
- [架构图集](../archify/README.md)仍画有单会话，已在图集 README 注明，全部阶段完成后统一重画。
- `apps/words/ui/dashboard.ts` 的 `dashboard()` 与 `dashboard-view.ts` 的旧面板在控制台改版后只剩测试使用，仍含 `/skip`、`/done` 等旧提示，用户看不到。已在 Stage 3 删除，保留仍在使用的 `statsSnapshot` 与 `renderStats`。

### Stage 2: 目标系统通用化

**Goal**: 授权和反馈不再默认属于 Words，解除 V2.2 的阻塞。

1. 先为第 5 节的迁移写失败测试，再加 `goal_evidence` 与 `goals.source`。
2. 扩展 `GoalApp`，授权、反馈、历史和规划都经过它。Words 与 News 分别适配。
3. 修改命令与补全，旧写法给出提示。同步更新 `tests/v2.test.ts`、`tests/goals-boundary.test.ts`、Words 目标测试、自主性测试夹具、`docs/v2-quickstart.md` 中的旧写法。

**Success Criteria**: `core/goals.ts` 除反馈回填外不含应用名；示例应用能申请授权、保存反馈、提出子目标。
**Tests**: v211 样本与新库都能迁移，重复执行无变化，中途失败整体回滚；两个应用都停用时也能迁移；`E` 编号不变；两个应用的反馈不撞号；停用期间撤权，恢复后仍然有效；未启用的应用不能获得授权。`just verify-v2` 与 `autonomy-offline` 通过。
**Status**: Complete（2026-12-22）

**结果**

- `goal_schema` 升到 2。旧代码会拒绝打开新库，**首次用新代码启动青鸟就会迁移真实库**，启动前先退出并备份整个 `context/`。
- `just check`、`just test`（冻结试验后为 347 项）和全部离线 `verify-*` 通过。在 v211 样本（补入跳号反馈、修订、子目标）、新库和真实库的临时副本上演练过迁移，外键与完整性检查正常。
- 规划器、模型调用记录和中断都移出宿主。Words 试验随后冻结，见下文。
- 示例应用只用公开接口就能申请授权、保存反馈、提出子目标，见 `tests/goals-boundary.test.ts`。它在测试里直接登记，通过 `apps/` 安装的应用要等 Stage 4 接通 `goals` 才能接入。
- 「不点名」已有守门测试，按文件记录宿主里剩余的应用标识次数，只减不增。

**与原计划的出入**

- `core/goals.ts` 除反馈回填外还留有一处 `words`：旧库升级到版本 1 时授权列的默认值。删掉会让旧库无法升级，按迁移代码处理。
- 新反馈的原话只写公共表，不再写入 `goal_feedback.body`。旧行仍有一份，撤回时两处都清空。
- `/aoa:goals history` 现在同时列出反馈和目标事件。原来启用 Words 时只列反馈。
- 撤权时，已登记但从未导入过授权的应用先记下撤权，启用时再核对。未登记的名字直接报错。

#### 目标功能的去留（已定）

2026-12-22 用户决定**保留小核心，冻结 Words 试验**。长期目标不是用户主动提出的需求，真实库里也只有 1 个已暂停的目标，授权和反馈都是 0 条。

- **保留**：目标、暂停与取消、按应用授权与撤权、公共反馈表和 `GoalApp` 接口。News 定时调研照常使用。
- **冻结**：Words 不再接受授权、反馈、规划和更正。升级时未完成的试验停下，恢复普通复习。旧记录仍可查看、撤回、核对和撤权。
- **做法**：正式启动时 `installWordsGoals` 不传规划器即为冻结，没有新增开关。代码、数据表和离线验收都保留，验收自带规划器。要恢复，需在 `apps/words/index.ts` 重新接上规划器，写法见 `67dc0ae`。
- **对后续的影响**：Stage 3、4 不为试验设计接口，也不迁移它的入口。

让青鸟聊天时知道当前目标并定期回顾，是可能的下一步，属于新功能，不在解耦范围内。

### Stage 3: 契约与只读贡献

**Goal**: 定下 `AppModule`、`AppRuntime`、`AppHost`，先迁移不影响会话的部分。

1. 新增 `runtime/app-api.ts`，把现有简单应用写法接到适配层。
2. 迁移提示词、子智能体、定时概览、权限、记忆、任务文案和启动检查。
3. 去掉数据库函数的默认应用名，把 Words 专用函数移走。
4. 删除 Words 旧面板（见 Stage 1 遗留）。

不迁移已冻结的 Words 试验入口。每去掉一处应用名，同步改小 `tests/dependencies.test.ts` 里的例外名单。

**Success Criteria**: 裸启动的提示词不含任何应用名；两个应用的定时、权限和子智能体信息都由应用自己提供。
**Tests**: 四种启用组合下的提示词、`/aoa:agent`、`/aoa:timer`、`/aoa:permissions`、`/aoa:memory` 输出；原有 hello 应用用例不改即通过。
**Status**: Complete（2026-12-22）

**结果**

- `just check`、`just test`（356 项）和全部离线 `verify-*` 通过。测试从 347 项变为 356 项：删去 2 项只测旧面板的用例，新增 4 项启用组合、1 项第三方应用、1 项残留历史判断、2 项应用轮询与关闭报错、1 项返回值检查、2 项「实际发给主模型的提示词与卡片一致」。
- 示例应用 garden 只靠契约就提供了提示词、子智能体、定时、权限、记忆、任务文案和启动检查，宿主代码零改动，见 `tests/app-boundaries.test.ts`。
- 真实库的临时副本依次用四种组合启动，内容正确，外键与完整性检查正常，`goal_schema` 升到 2。真实 Pi 只验证了裸启动，两次演练都没有模型调用。
- 例外名单从 18 个文件减到 12 个，`host.ts` 从 76 处减到 46 处。剩余多数属于 Stage 4。

**用户看得到的变化**

- 裸启动的提示词不再提 Words，改为说明当前没有可调用的工具。
- 心跳卡列出全部应用的定时，行名为「应用定时」，原来只有「主动闲聊」一行。`/aoa:permissions` 每个应用一节，标题统一为「应用权限 · Words」，并新增 News。
- 查看停用应用的子智能体时，统一提示「没有子智能体 worker，所属应用可能已停用」。Inbox 里停用应用的旧任务只写应用名，如「words · 任务」。
- 主提示词模板不再支持 `{教练名字}`，它只在 `apps/words/prompts/words.system.md` 中有效。

**与原计划的出入**

- `AppHost` 目前只有 `api` 和 `signal`。会话、模型、语音、刷新等接口留到 Stage 4，随 Words、News 的迁移一起定，避免先写没有人用的接口。
- `tools` 目前只登记名称和用途，供提示词与卡片显示，不会让第三方应用得到真实工具。`openApp` 不转发它，以免提示词声称有工具而实际没有。接通留到 Stage 4。`goals` 同样留到 Stage 4。
- `jobLabels` 的键支持 `种类:来源`，用来区分定时、命令和聊天触发的同类任务。`timers()` 多了可选的 `page`，指出在应用网页的哪个栏目调整。
- 残留历史不能按「有内容就算」判断：首次启动前用 `just words` 选好的词库也在 `context/apps/words/`，会挡住新用户。
- 启动检查当时会加载已启用应用的入口。2026-12-27 起改由宿主在 Pi 里加载，启动检查不再需要 `node_modules`。
- `/aoa:agent` 的补全改为读取应用的 `agents()`，每次按键都会读提示词文件并查库。目前数据量小，感觉不到，Stage 4 若变慢再缓存。
- Words 和 News 仍由 `mount()` 接线，只读信息已按契约命名。生命周期和会话属于 Stage 4。

### Stage 4: 取消特权通道

**Goal**: Words 与 News 改走 `AppRuntime`，宿主删除专用分支。

1. 先迁移 News，它不占用会话，用来检验生命周期、网页、输出和 Telegram 接口。
2. 再迁移 Words 的工具、任务归属、未读展示、网页和审批收尾。
3. 加入应用启动失败时的隔离。

**Success Criteria**: `host.ts` 与 `session-host.ts` 不含应用名；两个应用由同一段循环启动、轮询和关闭。
**Tests**: 调研等待时完成批改；交卷去重、删词审批、重启恢复原题；简报只增加未读；Telegram 重放不重复投递；某个应用启动失败时，青鸟和另一个应用照常工作，失败应用的数据不变。
**Status**: Complete（2026-12-22）

**结果**

- `host.ts` 与 `session-host.ts` 不含应用标识。所有应用由 `startApps` 的同一段循环启动，轮询、关闭、审批、核对、网页和 Telegram 都只遍历。
- `just check`、`just test`（390 项，原 356 项）和全部离线 `verify-*` 通过。动 Words 之前，先从终端、网页和 Telegram 入口固定了串话、去重、审批与重启恢复（`tests/words-host.test.ts`）。
- 真实库的临时副本依次用四种组合启动，另装一个故意报错的应用：外键与完整性正常，练习、进度、简报、任务和未读的条数不变，坏应用没有留下数据，没有模型调用。真实 Pi 验证了裸启动加坏应用。
- 例外名单从 12 个文件减到 5 个，其中 4 个是旧库升级代码，另一个是 `registry.ts` 的类型重载，留给 Stage 5。

**主动送达**

- 应用声明 `deliver` 并在安装清单获准才生效，还需要 `mail`。News 没有声明，简报仍只增加未读。Words 也没有声明，它凭 `sessions` 能力自行在终端展示，内容不推到 Telegram。因此 `deliver` 只控制宿主代为展示和推送。
- 终端：空闲时逐条展示并标为已读，打字或对话时等着。画不出来的留在未读，不挡住后面的。
- Telegram：另需 `telegram` 渠道与能力，且配置开启 `notify`。每条输出推给管理私聊一次，本机未读不变。推送位置与发送队列同一事务保存，重启和重放都不重复。首次连接不推历史，离线期间只补推一天内仍未读的。

**启动失败隔离**

- 代码加载、越权、命令重名、工具重名、Telegram 动作不属于自己、缺少配套能力、`start` 报错、首屏要用的摘要读不出，都只停用这个应用：撤回数据库写入、目标与任务说明的登记，中止它的信号。
- `/aoa:app`、`/aoa:<标识>`、`F2` 总览和启动提示都说明原因。它的审批、核对和偏好暂不处理，数据保持原样，修好重启后继续。
- 对话时某个应用的提示词或工具读不出，只让它本次缺席，聊天照常。

**用户看得到的变化**

- 没有待批准任务时，启用 Words 也统一显示「暂无待审批任务。」
- 停用应用留下的会话，标记由「练习只读」改为「Words 已停用 · 只读」。
- 空会话提示统一为「输入消息开始聊天。」，不再提示用 `/aoa:words open`。
- 升级前保存在 Pi 会话里的统计卡片显示为「旧版统计记录，请重新打开查看。」
- Telegram 帮助按安装顺序列出应用，Words 在 News 之前。
- 对停用应用的任务执行 `/aoa:inbox resolve`，提示先启用该应用。
- 身份打不开时，显示真正的原因。
- 应用停用后，中断的对话提示用 `/aoa:inbox` 核对已建任务，原来是「请启用 Words 查看」。

**与原计划的出入**

- `/aoa:<标识>` 由宿主自动登记，应用有同名命令时以应用的为准。只有声明了 `tui` 渠道的应用才有命令。
- `status()` 返回文字、会话和细节，会话清单也用它。新增 `created()`，用来说明中断的对话派过哪些任务。
- 没有加语音接口。Words 与 News 仍直接使用 `services/`，第三方需要时再定。
- `sessions` 能力交出的会话接口没有逐项限定范围，获准的应用能操作任何会话。与「只装可信代码」的前提一致，只应准给确实需要的应用。
- `just aoa` 的启动前检查遇到加载不了的应用只提示并继续；应用自己的 `preflight()` 报错仍会拒绝启动，例如词表缺失。决定 4 只覆盖启动之后。用户随后确认放宽，见决定 9，在 Stage 5 实施。
- Words 与 News 自己在数据库层登记目标，没有改用 `goals` 成员。失败时由宿主统一撤回，效果相同。

**留给 Stage 5**

- `start` 已经返回、随后才在检查中失败的应用，宿主只中止它的 `signal`，不调用 `close()`。目前没有实际泄漏，应用需按约定监听 `signal`。
- 契约中的 `models`、`report` 和自定义 `resolve` 还没有第三方测试应用用到，补上后「接得上」才算完成。
- 真实库的演练关掉了 Telegram，真实 Pi 只验证了裸启动。真实库上的 Telegram 和真实 Pi 的其余组合留到 Stage 5 第 4 项。

### Stage 5: 清单、守门与验收

**Goal**: 让解耦由测试守住，不再靠自觉。

1. 加入 `app.json`，启动前核对能力；去掉 `loadApp` 的类型重载；迁移应用专用脚本。
2. 新增 `just verify-plugins`，收纳下节的守门测试。
3. 更新 `apps/README.md`、项目 README、应用边界文档和路线图。
4. 在真实工作区的副本上演练升级与回退，再用真实 Pi 验证四种组合。
5. 落实决定 9。`preflight()` 报错只停用该应用，`just aoa` 与宿主启动后都说明原因，数据不变。先改写要求整体拒绝启动的现有测试。身份、主模型和重复启动等宿主自己的检查仍然拦住启动。Pi 版本不同自 2026-12-28 起只提醒。
6. 处理 Stage 4 留下的三项，见[留给 Stage 5](#stage-4-取消特权通道)。

**Success Criteria**: 第 9 节全部通过。
**Tests**: 见第 9 节。
**Status**: Complete（2026-12-22）

**结果**

- `just check`、`just test`（408 项，原 390 项）和全部离线 `verify-*` 通过，其中新增的 `just verify-plugins` 有 87 项。
- 例外名单剩 4 个文件，都是第 6 节允许的旧库升级代码。
- [示例应用](../../tests/fixtures/atlas/index.ts)用到契约的每个成员，参与类型检查。以后契约加了成员而示例没用到，测试会失败。
- 应用没通过启动前检查，或在 `start` 返回后才失败，都只停用它自己。后一种情况会调用它的 `close()`，退出时等它收尾。
- 真实库副本演练：四种组合依次启动，身份、目标、进度、练习记录、简报、任务、未读和记忆都不变，外键与完整性正常。Telegram 沿用旧游标和回执，网络全部用替身，没有重发。
- 回退演练：旧代码拒绝打开升级后的库，提示「目标数据库版本不兼容」。代码连同 `context/` 备份一起恢复后正常。
- 真实 Pi 在真实库副本上跑通四种组合，另加「启用 Words 但词表缺失」：青鸟和 News 照常，启动提示与 `/aoa:app` 都写明原因。没有触发模型调用。

**与原计划的出入**

- 缺 `app.json` 的应用不会加载，也不回退到执行代码再看能力。第三方应用升级时要补这份文件。
- 清单里的 `name` 用在所有显示应用名的地方，停用的应用也一样。
- 应用原先直接引用约 20 个宿主文件，现在全部经过 `runtime/app-api.ts`，它因此转出函数，不再只有类型。代价是每次启动子智能体多约 0.05 秒。
- `apps/<id>/tests` 与 `apps/<id>/just` 不受「只经契约引用」的限制，它们要搭建宿主环境。
- Words 不再自己查启停开关。没启用时宿主本来就不会启动它。

**没有验证**

- 真实 Telegram 机器人、真实模型回复和线上检索。
- Stage 1 遗留的 News 断线补读自动测试和架构图集重画仍未做，不影响使用。

## 9. 完成标准

下列检查都写成自动测试，用 `just verify-plugins` 运行。

- [x] **删得掉。** 副本中删除 `apps/words` 与 `apps/news` 后，对 `core`、`runtime`、`channels`、`services`、`extensions`、`just` 做类型检查并通过，青鸟正常启动和聊天。顶层 `tests/` 中的跨应用测试不在检查范围内。
- [x] **不加载。** 裸启动加载的应用文件为 0，不建应用数据表，提示词不含应用名。
- [x] **不点名。** 扫描 `core`、`runtime`、`channels`、`services`、`extensions`，除第 6 节允许的迁移代码外没有应用标识。这项从 Stage 2 起使用逐阶段缩短的例外名单，不允许新增。名单在 Stage 2 建立，现余 4 个旧库升级文件。
- [x] **不偷引。** [依赖测试](../../tests/dependencies.test.ts) 把宿主对应用的任何引用都算违规，仅类型引用也不例外。反向也检查：应用引用宿主只能经过 `runtime/app-api.ts`。
- [x] **接得上。** 一个测试用应用用到契约中的每个接口，包括工具、网页、定时概览、未读展示、Telegram 和目标授权，宿主代码零改动。
- [x] **越不了权。** 应用声明了未获准的能力时，在执行其代码前拒绝；未登记的目录不会加载。
- [x] **不丢数据。** 旧库升级后，身份、目标、授权、未读、练习进度和简报编号保持不变；停用再启用后仍可继续。

## 10. 风险与回退

| 风险 | 应对 |
|---|---|
| 目标功能很少使用，继续投入不值得 | 只保留小核心，Words 试验已冻结 |
| Words 与会话交织最深，迁移时可能串话或重复计分 | 放在 News 之后；先把相关行为固定成网页入口的测试再动代码 |
| 目标迁移损坏授权关系 | 迁移在一个事务内完成；用 v211 样本、新库、含反馈和子目标的样本分别演练 |
| 契约按两个应用量身定做，第三方仍用不上 | 测试用应用与契约同步编写，不等到最后 |
| 改动面大，和其他会话冲突 | 实施期间只在一个会话里改 `core/`、`runtime/` 与两个应用 |

代码按提交回退。Stage 2 之后的数据库不能给旧代码使用，回退时须把代码与 `context/` 备份一起恢复。
