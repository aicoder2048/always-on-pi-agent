# app-builder 实现计划

Spec: `docs/specs/app-builder-app-by-zoe-122226-2015.md`。代码在 `apps/app-builder/`，标识 `app_builder`，经 `apps/app_builder/` 里的文件链接加载。不能用目录链接：`plugins.test.ts` 复制 `apps/` 后会顺着它改写正式目录里的源码。

## 已定的事（均已实测或由 spec 默认推荐）

- 宿主代码（core runtime channels services extensions just justfile 现有 tests）零改动。应用只经 `../../runtime/app-api.ts` 引用宿主。
- 登记一律 `enabled: false`，用 `just apps add <id>` 开启。`enabled: true` 会让守门测试挂 9 个。
- 方案乙：用户本机手工安装。builder 不碰正式目录，只交出 patch 和命令。
- 能力只要 `jobs` `mail` `tools`，渠道 `tui`。运行状态只存在运行目录里，不用 storage。Telegram 提交暂不做。
- worker 模型单独配置 `models/worker.md`，默认 `openai-codex/gpt-6.3-astra:medium`（订阅）。文件注释写明不要用按量计费的 `anthropic/*`。

## 数据形状

`Request`（request.ts，typebox schema，工具参数与任务文本共用）
  id, name, goal, details: string[], channels: ("tui"|"telegram"|"web")[], constraints: string[]
  `parseRequest(text)` 校验形状和标识（`^[a-z][a-z0-9_]*$`，非保留名 bot/alwayson/agent/help，apps/ 与 installed.json 中没有同名）。在工具里先查一次让青鸟马上知道，任务里再查一次。

运行目录 `~/.cache/always-on-agent/app-builder/<id>-<时间戳>/`（仓库外，否则裸 `node --test` 会扫到）
  request.json      需求
  repo/             正式仓库 HEAD 的 `git clone --no-hardlinks`，去掉 origin，node_modules 为链接。worker 只在这里写
  tmp/              worker 与验证的 TMPDIR
  decisions.tsv     worker 按 show-me-your-work 写
  worker-N.jsonl    第 N 轮 worker 的原始输出
  check/            另一份干净 clone，只套上最终 patch，验证在这里跑
  check-<名称>.log  各项验证输出
  app.patch         交付物，含 apps/<id>/ 和 installed.json 一项
  report.json       { id, name, ok, reason?, base, files, allow, checks: [{name, ok}], created }

## 流水线 build.ts：`build(text, signal, options?)` 返回交付摘要文字

1. parseRequest，建运行目录，clone。base = HEAD sha。
2. 第 N 轮（最多 2 轮，第 2 轮把上轮失败原因和日志尾部交给新 worker，在同一 repo/ 上修）：
   a. 沙箱里跑 Pi worker，单轮超时 30 分钟。命令见 spec 5.2，另加 `--no-approve`。
   b. 范围检查：repo/ 里 `git status --porcelain -uall` 的改动只能在 `apps/<id>/` 和 `apps/installed.json`；应用目录内不许符号链接；app.json 须合法且 id 一致。
   c. 建全新 check/：拷入 apps/<id>/，由 builder 自己（不信 worker 的登记）在 installed.json 末尾加 `{ id, enabled: false, allow: 清单声明的 capabilities }`，保持文件原有格式。`git add apps`，`git diff --cached --binary` 写成 app.patch。
   d. 沙箱里并行跑验证表：`just check`、`just verify-plugins`、`node --test apps/<id>/tests/*.test.ts`（没有测试算失败）、`just/smoke.ts <id>`。
3. 写 report.json。通过则返回摘要：文件清单、建议 allow、各项验证、运行目录、安装命令（`git apply --check` 后 `git apply <patch>`，`just apps add <id>`，重启 `just aoa`）和撤销命令（`just apps remove <id>`，`git apply -R <patch>`）。
   不通过则抛错，任务记为 failed，消息含原因和运行目录，目录保留。
4. 正式目录前后各取一次 `git status --porcelain`，不同只在摘要里提示，不判失败：沙箱已让 worker 写不到那里，期间的变化多半是用户自己改的。

## 沙箱 sandbox.ts

macOS `/usr/bin/sandbox-exec -p <profile>`，已实测可用。`(allow default)(deny file-write*)`，再放行 worker：repo/、tmp/、decisions.tsv、/dev、`~/.pi/agent/auth.json*`（刷新登录要用，含 .lock 目录）；再拒绝写 `repo/.git`（否则可借 git 配置让外面的 git 执行代码）；拒绝读正式目录 `context/` 和 `~/.ssh`。验证时只放行 check/ 和 tmp/。规则后写的优先，路径须先 realpath。
`run()` 统一起子进程：detached 进程组，signal 中止或超时即杀整组，输出写日志，返回退出码和尾部。环境去掉 TELEGRAM_BOT_TOKEN 和所有 AOA_*，TMPDIR 指向 tmp/。全程异步，不能阻塞宿主。
沙箱防误伤，不防蓄意逃逸，README 要写明。非 macOS 时 `preflight()` 报错停用。

## just/smoke.ts

在 check/ 里以 cwd 动态导入 `runtime/registry.ts`、`runtime/capabilities.ts`、`runtime/db.ts`，设 `AOA_<ID>=on`，loadApp → checkApp → openApp(内存库) → poll 一次 → close。证明应用真的能被宿主启动。注意 abort signal 收尾。

## index.ts

- `tools = { build_app }`，`start().tools()` 返回 defineTool，参数即 Request schema，校验后 submit，回「任务 #N」。
- `tasks.build`，`jobLabels`，`preflight`（darwin、git、just、pi、sandbox-exec 存在，模型文件可读）。
- `prompt()`：先问清提醒时间、内容、渠道等关键信息，与用户确认标识和名称后再调 build_app；说明生成要十几分钟、结果进 Inbox、安装由用户在本机做；不要声称已装好。
- `summary` / `command("list")`：读各运行目录的 report.json 列出最近记录。打开某次结果由宿主自带的 `/aoa:app_builder 任务号` 提供，不重做。

## prompts/worker.md（用户模板，`fillTemplate` 填 {{…}}）

以 `/skill:poteto-mode ` 开头。含：需求 JSON、必读 `apps/README.md` `runtime/app-api.ts` `docs/specs/app-decoupling.md` `tests/fixtures/atlas/`；只改 `apps/<id>/` 和 `apps/installed.json`（登记 enabled: false）；应用自带 `apps/<id>/tests/*.test.ts` 测行为；只申请用到的能力；跑 `just check`、`just verify-plugins` 和自己的测试；决策写进 decisions.tsv（show-me-your-work 格式，不做跨模型复核）；后台运行，不提问；禁止 commit、push、PR、重启、改宿主；没有 PR 步骤；不装 npm 包。

## Stage 1: pstack 副本与链接加载
**Goal**: worker 有固定版本的技能。**Success Criteria**: 类型检查和测试不扫到它。**Tests**: just check。**Status**: Complete
## Stage 2: 应用实现与测试
**Goal**: 上述文件。**Success Criteria**: 端到端测试用假 `pi` 走完整流水线。**Tests**: `apps/app-builder/tests/`。**Status**: In Progress，只差登记。`installed.json` 多一项会让 `tests/cli.test.ts` 第 308 行的断言失败，等确认怎么改
## Stage 3: 真实生成 meds
**Goal**: spec 第九节走查。**Success Criteria**: patch 可在干净副本套用，启用后能启动并提醒。**Status**: Not Started
