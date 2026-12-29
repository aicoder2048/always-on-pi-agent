# 核心架构：四个系统如何衔接

**架构说明 · 2026-12-28 · 对照代码 `44fcb6b`**　[架构蓝图](blueprint.md)（先看这篇：概念和边界） · [多会话管理器设计规格](session-manager.md) · [应用边界](v2.1.2-app-boundaries.md)

**一条消息从终端或手机进来，要经过哪几层，最后怎么回到用户手里？后台任务做完，又在哪里和对话汇合？** 本文说明 always-on-pi-agent 里四个系统各自的职责、关键文件，以及它们之间的上下游关系。

> 本文先依据 `600bdda` 的代码整理，按[代码审查修复](../specs/fix-review-findings.md)更新到 `44e8a17`，并于 2026-12-28 补充 `task_result`、`core/tools/main-agent.md` 扩展工具和图片消息规则。和 [blueprint.md](blueprint.md) 互补：蓝图讲概念与边界，本文讲状态流转、路由阈值和出错规则。会话管理器的设计约定和验收计划见 [session-manager.md](session-manager.md)。

## 1. 总览

系统只有一个常驻的 Pi TUI 进程（`just aoa` 用 `caffeinate -i pi -e extensions/main.ts` 启动）。四个系统都跑在这个进程里，靠同一个 SQLite 数据库 `context/memory.db` 衔接：

1. **消息入口层**：终端输入（TUI）和 Telegram 私聊。两者都把聊天消息写成 `sm_events` 里的一行。
2. **会话管理器**（`runtime/sessions`）：管理会话的创建、排队、合批、暂停（中断）和解除，全局串行地领取一批事件去运行。
3. **Pi SDK `createAgentSession`**：每运行一批，就临时打开一个 Pi 会话对象，调用一次模型，写好完成标记后释放。
4. **inbox/outbox 任务系统**：应用把后台任务放进 `inbox`，结果写进 `outbox`。宿主每秒轮询一次，把结果送达用户，并把源自对话的任务结果作为上下文写回原会话。

前三个系统构成对话主线：**入口 → `sm_events` → 会话管理器 → Pi 会话 → 回复送达**。第四个系统是旁路，只在宿主的每秒轮询里和主线汇合。

## 2. 四个系统

### 2.1 Pi SDK `createAgentSession`：一次模型运行

| 项目 | 说明 |
| --- | --- |
| 关键文件 | [`runtime/sessions/pi-runtime.ts`](../../runtime/sessions/pi-runtime.ts)，由 `createPiRuntime()` 创建执行器 |
| 生命周期 | 每次运行调用一次 `createAgentSession()`，结束时在 `finally` 里 `session.dispose()` |
| 历史文件 | 用 Pi 的 `SessionManager` 打开或新建 `context/sessions/*.jsonl`。新文件通过 `reserve()` 登记到 `sm_sessions` |
| 上下文 | 每次运行都通过 `configure(attempt)` 重新生成系统提示词和工具；尚未写入的 `context` 事件用 `sendCustomMessage`（`sm_context`，不触发回复）插入历史 |
| 输入 | `session.prompt()` 发送的文本前面加上 `[现在 日期 星期 时间 时区]`；上一条被用户停止时，再加一行停止提示；单条的非用户来源标注 `[来源: job]` 等；一批多条时按编号列出，来源写成 `1. [job] 内容` |
| 完成标记 | 模型以 `stop` 正常结束且回复非空时，写入 `sm_complete`。结算只认这个标记 |
| 审计 | `onRequest` 把每次调用记入 `model_calls` |

系统提示词由 [`core/agent.ts`](../../core/agent.ts) 的 `systemPrompt()` 拼成：主提示词、各应用的提示片段、身份文档（[`core/config.ts`](../../core/config.ts) 的 `mainPrompt()`），再加 [`core/memory.ts`](../../core/memory.ts) 的 `loadMemoryBaseline()` 给出的长期记忆。长期记忆里，长期指令、记忆索引、最近已汇报的内容和核心记忆全文加载，笔记（`note`）和进度（`progress`）只加载摘要，其他不加载，需要时用 `memory_read` 查看。

工具按会话类型分配，逻辑在 [`runtime/session-host.ts`](../../runtime/session-host.ts) 的 `configure()` 和 `equip()`：

- **本机会话**：提供各应用登记的全部工具，长期记忆可写，`task_result` 只读（用于列出最近任务或按任务号读结果，不改未读状态；应用清单 `app.json` 写了 `privateResults: true` 的只给名称和状态，如信使），并加上 [`core/tools/main-agent.md`](../../core/tools/main-agent.md) 里标记了 `terminal` 的扩展工具（如 `web_search`、`fetch_content`）。
- **远程私聊**（`kind='remote'`）：只提供应用声明为远程可用的工具（`remoteTools`），长期记忆只读，`task_result` 只读，并加上 [`core/tools/main-agent.md`](../../core/tools/main-agent.md) 里标记了 `telegram` 的扩展工具。
- **每日检查**（`kind='morning'`）：只给 `memory_list`、`memory_read` 和 `morning_report`。这类会话只能查看，不能切进去说话。启动时如果发现终端正选中一个，会自动退出。
- **带图片的消息**：`configure()` 直接传空工具表，不给应用工具、记忆工具、`task_result` 或扩展工具。
- 扩展工具在启动时由 [`runtime/extension-tools.ts`](../../runtime/extension-tools.ts) 试加载；加载失败或与已有工具重名的会被跳过并报错，不影响聊天。应用实际提供的工具和登记不一致时，本次不提供该应用的工具。

### 2.2 会话管理器：会话生命周期与调度

| 文件 | 职责 |
| --- | --- |
| [`runtime/sessions/index.ts`](../../runtime/sessions/index.ts) | `openSessionManager()`：对外接口、`drain()` 串行循环、`settle()` 结算 |
| [`runtime/sessions/store.ts`](../../runtime/sessions/store.ts) | `sm_` 表的建表与迁移、`accept()`、`claim()` 合批、`finish()`、`resolve()` |
| [`runtime/sessions/types.ts`](../../runtime/sessions/types.ts) | 事件来源（`user`、`remote`、`job`、`timer`、`system`）、运行与通知类型 |
| [`runtime/session-host.ts`](../../runtime/session-host.ts) | 把管理器接到 TUI、Telegram、应用和每日检查上 |

**主要的表**

| 表 | 内容 |
| --- | --- |
| `sm_sessions` | 会话本身：标题、类型、历史文件、存储状态（`draft`、`reserved`、`ready`、`unavailable`）、已读位置、停止提示 |
| `sm_events` | 队列兼事件记录。`kind='input'` 的状态有 `queued`、`running`、`completed`、`interrupted`、`resolved`、`failed`、`stopped`；`kind='context'` 的状态有 `pending`、`applied` |
| `sm_refs` | 外部引用到会话编号的映射，例如 `topic:…`、`remote:<binding>`、`morning:<runKey>` |
| `sm_selection` | TUI 当前选中的会话 |
| `sm_wakes` | 每次运行（唤醒）一行：来源、条数、会话、用时和结果，用 `/aoa:alwayson wake` 查看 |

**生命周期规则**

- **创建**：`ensure(ref, title, kind)` 按引用查找或新建会话，重复调用不会新建。
- **入队**：`accept()` 按 `source_key` 幂等。键相同、内容相同，返回原事件编号；键相同但内容不同则拒绝。`input` 入队后触发 `wake()` 开始调度，`context` 只等待下一次运行。
- **合批**：`claim()` 取全局最早一条可运行的 `queued` 输入作为主事件，再把同一会话里紧接着排队、且排在下一条 `pending` 上下文之前的输入并入同一批，共用一个 `batch_id`。跟随事件的 `run_id` 为空，可用 `isFollower()` 判断。
- **不能领取的情况**：所在会话里有 `running` 或 `interrupted` 事件，或者历史文件不可用。
- **全局串行**：`drain()` 一次只运行一批，跑完再领下一批。不同会话之间也排队执行。
- **领取失败**：领取时数据库出错，过 0.5 秒自动再试，每次加倍，最长 30 秒。不需要等下一条消息。
- **暂停（中断）**：结算时，如果历史里没有这批的 `sm_complete`，就看有没有用过工具。没用过工具的普通模型错误标为 `failed`，会话不暂停，后面的输入继续运行。用过工具、回复中断或读不出历史的标为 `interrupted`。用户主动停止时分两种：本次没调用过工具的标 `stopped`，并在会话上记下停止提示；调用过工具的标 `interrupted`。界面对用户把 `interrupted` 显示为“已暂停”。
- **解除暂停**：`/aoa:bot thread resolve <事件>` 调用 `resolve()`，把整批中断事件改为 `resolved`。原请求不会自动重试，之后排队的输入才会继续运行。
- **启动恢复**：打开管理器时逐个核对历史文件，损坏的标为 `unavailable`；上次仍是 `running` 的批次，历史里已有 `sm_complete` 的记为 `completed`，其余记为 `interrupted`，不自动重新派发。
- **结算**：`settle()` 以历史文件中的 `sm_complete` 为准，找到就记为 `completed`。整批事件一起更新，并写入 `sm_wakes` 的结束状态。

### 2.3 消息入口层：TUI 与 Telegram

**TUI**

- [`runtime/host.ts`](../../runtime/host.ts) 监听 Pi 的 `input` 事件，交给会话宿主的 `input()`。
- 以 `/` 开头的输入不会交给模型：已登记的 `/aoa:*` 命令由 Pi 先执行，其余提示“未识别的命令”。
- 目标会话依次取：应用指定的下一条目标、TUI 当前选中的会话；都没有时新建一个“聊天”会话。
- 消息以 `input:<uuid>` 为键、`source='user'` 写入 `sm_events`。
- 如果目标会话已暂停，界面提示消息已排队，并给出 `resolve` 命令。

**Telegram**

- [`channels/telegram/index.ts`](../../channels/telegram/index.ts) 的 `poll()` 用 `getUpdates` 拉取新消息，读取位置记在 `telegram_offsets`。
- **出错隔离**：每条更新单独处理。一条更新第一次出错时，整批下一轮重试。同一条再出错就跳过，后面的消息照常处理。数据库被占用、磁盘写满这类临时错误不算这条消息的错，整批等下一轮。
- **鉴权**：[`channels/telegram/config.ts`](../../channels/telegram/config.ts) 的 `authenticate()` 只接受私聊，聊天 ID 必须在 `chatIds` 白名单里，并且忽略经机器人转发、编辑过和转发来的消息。只有管理私聊（`manager`）能和青鸟聊天。
- **去重**：按 `telegram:<bot>:<chat>:<message_id>` 在 `telegram_events` 里查重。发送成功后只清空正文，记录保留，用来防止重复发送。
- **路由**：[`runtime/telegram-router.ts`](../../runtime/telegram-router.ts) 的 `accept()` 按顺序判断：
  1. 先处理等待中的“确认”“取消”或编号回复。
  2. 拦下只能在本机做的操作。
  3. 以 `/` 开头的一律当命令处理，不进入聊天。
  4. 用规则把常见说法匹配成命令，需要时先弹确认卡片。
  5. 模型意图分类。前面几步都没匹配上时，用主模型问一次，不带工具和历史，也不开思考，最长 15 秒。把握不小于 0.85、不带参数的只读动作直接执行，不小于 0.55 的请用户确认，其余交给第 6 步。超时、报错或答非所问也交给第 6 步。只用于已开启远程对话的管理私聊。一次收到几句的不逐句判断，直接交给第 6 步，合成一次回答。没判断完就换话题的，先交给原来的话题。判断时收发照常，进程中途退出则重启后重新判断。
  6. 其余消息交给 `submitChat()`，由 `remote.submit()` 写入会话队列。
- **确定会话**：[`runtime/routing.ts`](../../runtime/routing.ts) 的 `resolveRemoteSession()` 决定消息进哪个远程会话。第一次来时新建 `kind='remote'` 的会话；之后沿用 `sm_routes` 里手机当前的话题；`/bot new` 强制开新话题。空闲超时自动开新话题的逻辑存在，但 `host.ts` 没有传入 `remoteIdleMs`，所以现在不会触发。
- 消息以 `remote:<key>` 为键、`source='remote'` 写入 `sm_events`。同一条消息重复提交时，仍回到原来的会话。
- **话题命令**：手机上的 `/bot thread` 只涉及这个聊天自己的话题，由 `remoteThread()` 处理。它不改变 `sm_selection`，手机上也不显示本机会话的标题。

**网页**：[`channels/web`](../../channels/web) 是本机的应用页面，用于查看状态和操作应用，不是聊天入口。

### 2.4 inbox/outbox 任务系统：应用的后台任务

| 文件 | 职责 |
| --- | --- |
| [`runtime/db.ts`](../../runtime/db.ts) | `inbox`、`outbox` 表；`enqueue()` 写入任务，`claim()`、`claimJob()` 领取任务，`mail()` 写入结果 |
| [`runtime/session-host.ts`](../../runtime/session-host.ts) | `reportFinishedJobs()` 把任务结果写回原会话，`deliver()` 送达未读结果 |
| [`runtime/inbox.ts`](../../runtime/inbox.ts) | 只负责列出任务清单，供 `/aoa:alwayson inbox` 查看，不负责投递 |

- **入队**：应用调用 `enqueue()`，任务以 `pending` 写入 `inbox`。如果调用发生在某次会话运行的工具里（由 `withOriginSession()` 标记），`origin_session_id` 记下这次运行所属的会话。在终端执行 `/aoa:*` 命令时标记当前选中的会话，执行 Telegram 命令时标记当前远程会话。
- **执行**：应用在自己的 `poll()` 里领取任务并执行，需要审批的任务进入 `waiting`，只能在本机批准或拒绝。
- **结果**：应用用 `mail()` 把结果以 `unread` 写入 `outbox`。
- **送达**：TUI 空闲时，`deliver()` 展示声明了 `deliver` 能力的应用的未读结果，自带 `mail.deliver` 的应用（如 Words）用自己的方式展示。Telegram 在拉取消息后，用 `queuePushes()` 把宿主自己的，以及同时声明 `deliver` 和 `telegram` 能力并接入 Telegram 渠道的应用的新 `outbox`，推送到管理私聊。News 和 Words 的结果由各自的接收器发送。
- **回写**：`reportFinishedJobs()` 找出源自对话、已到终态（`done`、`failed`、`cancelled`、`denied`、`unknown`）且尚未汇报的任务，以 `kind='context'`、`source='job'` 写回原会话，内容以 `[系统记录，非用户输入]` 开头。这类事件不会唤醒模型，只在该会话下次运行时作为背景插入。应用用 `followUp` 声明了要跟进、且由青鸟在对话里用工具派出的任务除外：它们做完或失败后以 `kind='input'` 写回，叫醒青鸟一次，并提示它“请用 `task_result` 看结果，再简短告诉用户，需要时接着做”。同一次回写里的几项合成一次运行；两次回写之间夹了背景记录的，会分成两次。用户停止、拒绝和结果未知的不叫醒，用命令派出的不叫醒，会话已暂停时不叫醒，青鸟被叫醒后自己派的任务也不再叫醒它。手机话题里叫醒后的回复会发到手机。写回失败时，过 5 秒、30 秒、2 分钟再试，之后每 10 分钟一次。不是临时错误的，第 5 次失败后放弃并提示。
- **停止**：应用报错时，只有任务仍在执行才记为 `failed`。已经停止的任务不会被迟来的错误改掉。

## 3. 上下游关系

```mermaid
flowchart LR
  TUI["TUI 输入<br/>runtime/host.ts → session-host.ts input()"]
  TG["Telegram 私聊<br/>channels/telegram → telegram-router.ts → routing.ts"]
  Q[("sm_events 队列")]
  SM["会话管理器<br/>runtime/sessions/index.ts + store.ts<br/>合批 · 全局串行 · 结算"]
  PI["Pi SDK createAgentSession<br/>runtime/sessions/pi-runtime.ts"]
  H[("context/sessions/*.jsonl")]
  RT["回复送达<br/>TUI 卡片 / Telegram done"]
  APP["应用后台任务"]
  IB[("inbox")]
  OB[("outbox")]
  POLL["宿主每秒 poll()<br/>runtime/host.ts"]

  TUI --> Q
  TG --> Q
  Q --> SM
  SM --> PI
  PI --> H
  H -- "sm_complete 结算" --> SM
  SM -- "通知" --> RT
  H -- "读取回复" --> RT
  PI -- "工具入队任务" --> IB
  APP --> IB
  IB --> APP
  APP -- "结果" --> OB
  POLL -- "reportFinishedJobs：context 事件" --> Q
  POLL -- "deliver / Telegram 推送" --> OB
```

- **入口层 → 会话管理器**：只通过 `sm_events` 交接。入口层不调用模型，也不关心何时运行。
- **会话管理器 → Pi 会话**：管理器决定运行哪一批，通过 `runtime.run()` 交给执行器；执行器只负责一次运行，写历史和完成标记。
- **Pi 会话 → 会话管理器**：运行结束后，管理器读历史文件里的 `sm_complete` 来结算。
- **inbox/outbox → 主线**：任务结果一是经 `outbox` 直接送达用户，二是作为 `context` 事件写回 `sm_events`，等该会话下次运行时带给青鸟。

## 4. 端到端消息流程

1. **接收**
   - TUI：Pi 的 `input` 事件进入 `host.input()`，再到会话宿主的 `input()`。
   - Telegram：每秒拉取一次新消息，先鉴权、去重，再交给路由。
2. **路由**：Telegram 先处理确认回复、本机专用操作和命令，再做规则匹配，最后才进入聊天。TUI 只拦下斜杠输入。
3. **定位会话并入队**：确定目标会话后，以幂等的来源键写入 `sm_events`（`kind='input'`，状态 `queued`）。`input` 入队会触发调度。
4. **领取一批**：`claim()` 取全局最早可运行的输入并合批，把这一批标为 `running`，同时在 `sm_wakes` 记一行。
5. **准备运行**：`execute()` 核对会话历史，取出本条之前尚未写入的 `context` 事件，通知界面开始。
6. **Pi 会话运行**：`pi-runtime.ts` 打开历史文件，按会话类型配置提示词和工具，调用 `createAgentSession()`，插入上下文，写入 `sm_start`，再调用 `session.prompt()`。TUI 上会流式显示输出。
7. **写完成标记**：模型正常结束时写入 `sm_complete`，然后释放会话对象。
8. **结算**：`settle()` 按 `sm_complete` 判定 `completed`，否则按情况记为 `interrupted`、`stopped` 或 `failed`，整批一起更新。
9. **回复送达**
   - **TUI**：如果是当前选中的会话，显示“青鸟”卡片并标记已读；其他会话只弹通知“会话 N 有新回复”。
   - **Telegram**：收到消息时先给它加 👀 表情并显示“正在输入”。之后拉取消息时，`queueResults()` 发现对应事件已结束（`remote.finished()`），就排一条 `done`。发送时从会话历史读取回复（`remote.result()`），回复来自别的话题时前面加上 `〔来自 #N 标题〕`。同一批的跟随事件不会重复发送回复。
   - **Telegram 发送状态**：发送前先把状态记为 `sending`。没连上时自动重试，连第一次在内最多发 3 次；结果不明时不自动重发，用户可以发 `/bot resend` 手动重发。某个应用生成不出内容时，只有它自己的这条消息记为失败，其他应用照常发送。
10. **继续调度**：`drain()` 接着领取下一批，直到没有可运行的输入。

## 5. inbox/outbox 旁路如何汇合

宿主的 [`runtime/host.ts`](../../runtime/host.ts) 每秒执行一次 `poll()`，顺序固定：

1. 各应用的 `poll()`：领取并执行 `inbox` 任务，把结果写进 `outbox`。
2. `telegram?.poll()`：拉取新消息，把聊天写入 `sm_events`，并发送待发的回复和推送。
3. `host.reportFinishedJobs()`：把源自对话的任务终态作为 `context` 事件写回原会话。
4. `host.runMorningCheck()`：判断是否该跑每日检查。
5. `host.deliver()`：TUI 空闲时展示未读的 `outbox` 结果。
6. `paint()`：刷新界面。

第 1 步按应用隔离，一个应用出错不影响其他应用。第 2 步在后台收发，出错由 Telegram 渠道自己处理。第 3 到第 6 步中有一步出错时，这一秒剩下的步骤跳过，下一秒重来，进程不会退出。

汇合点有两个：

- **写回会话**：`reportFinishedJobs()` 写入的 `context` 事件排在 `sm_events` 里，但不会触发运行。该会话下次因用户消息而运行时，这些记录会插在用户输入之前交给青鸟。如果一条 `context` 事件夹在两条排队输入之间，它还会把这两条输入分开成两批。
- **送达用户**：`deliver()` 在 TUI 展示未读结果，Telegram 把符合条件的新 `outbox` 推送到管理私聊，条件见 2.4 节。每日检查的通知也写进 `outbox`（`app='core'`、`kind='morning'`），同样会被推送。

## 6. 心跳与每日检查

- **心跳**（[`runtime/heartbeat.ts`](../../runtime/heartbeat.ts)）：另一个定时器每 3 秒把时间写进 `heartbeat` 表，超过 12 秒没更新就显示“😵 晕倒了”。心跳只判断进程是否还活着，不调用模型，也不参与消息调度。用 `just status` 查看。
- **每日检查**（[`runtime/morning.ts`](../../runtime/morning.ts)）：默认关闭，默认每天 08:00。到点后，只有在没有运行中的会话、没有可运行的排队输入、前台也不忙时，`runMorningCheck()` 才会新建一个 `morning` 会话，并写入一条 `source='timer'` 的输入。它和普通消息走同一条串行队列。结论为 `notify` 时写入 `outbox`，并作为 `context` 写进手机当前的话题；结论为 `silent` 时只在终端显示“看过了，没事”。零点前开始、零点后结束的检查照常送达，日期记开始那天。用户主动停止时，终端显示“每日检查已停止。”，手机不推送。隔天才失败的，提示里写明是哪一天。
- **补跑期限**：设在 12:00 以前的，过了 12:00 就跳过。设在 12:00 或以后的，期限是 4 小时后，最晚 23:59。设为 23:59 的，这一分钟内都可以运行。
- **崩溃与重启**：仓库里没有自动重启配置。进程退出后需要手动重新运行 `just aoa`，状态从 SQLite 和会话文件恢复。

## 7. 尚未确认的地方

- **模型意图分类的准确度**：第 5 步已启用，但只用替身模型测过。真实模型判得准不准、要等多久，还没有实测。每次判断记在 `model_calls`，用 `/aoa:agent log classifier` 查看。
- **Telegram 上的扩展上网工具与兜底**：终端上的搜索和读网页已用真实模型试过，Telegram 路径和 DeepSeek 兜底还没有实测。
- **应用主动唤醒会话**：会话宿主向应用提供了 `wake()`，可以投递 `job`、`timer`、`system` 来源的事件。当前 `apps/` 下没有找到调用它的代码，与 [session-manager.md](session-manager.md) 中“还没有应用直接调用”的说明一致。应用要在任务做完后让青鸟跟进，应声明 `followUp`（见第 2 节的“回写”），目前也还没有应用声明。
