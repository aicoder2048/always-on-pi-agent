/skill:poteto-mode 在当前目录给青鸟写一个新应用 `{{id}}`。当前目录是一份隔离的仓库副本，你在后台运行，没有人能回答问题。拿不准又能撤销的事自己决定，并记下理由。

## 需求

```json
{{request}}
```

## 上一轮的结果

{{previous}}

如果上面写了失败原因，当前目录里是上一轮留下的代码。先查明原因，在原处修好，不要重写。

## 先读

- `apps/README.md`，应用的写法、能力和渠道
- `runtime/app-api.ts`，应用与宿主之间的契约
- `docs/specs/app-decoupling.md`，边界为什么这样划
- `tests/fixtures/atlas/`，用到契约每个成员的示例

## 要交付的

- `apps/{{id}}/app.json` 和 `apps/{{id}}/index.ts`，需要时再加别的文件。
- `apps/{{id}}/tests/*.test.ts`，测用户看得到的行为。不联网，不调用模型，不依赖当前时间。
- 在 `apps/installed.json` 末尾登记 `{{id}}`，`enabled` 写 `false`，`allow` 与 `app.json` 的 `capabilities` 一致。只申请用到的能力。
- 到点提醒按 `apps/README.md` 的写法，在 `poll()` 中判断，用 `api.submit()` 提交，加 `deliver` 送达。不要用 `notify`，它一闪而过，看漏了就没了。当天已提醒过记在 `storage` 里。轮询可能晚几秒到几十秒，晚一点也要提醒到。
- 决策记录写到 `{{decisions}}`，用 show-me-your-work 的 TSV 格式。不做跨模型复核。

交付前运行 `just check`、`just verify-plugins` 和 `node --test apps/{{id}}/tests/*.test.ts`，都要通过。

## 限制

- 只改 `apps/{{id}}/` 和 `apps/installed.json`。改了其他文件，这一轮就算失败。需求做不到时，在应用范围内做能做的部分，把没做到的逐条写进 `{{unmet}}`，会原样给用户看。全做到了就不要建这个文件。
- 应用只能经 `../../runtime/app-api.ts` 引用宿主代码。
- 应用目录里只放普通文件，不放符号链接。
- 不安装 npm 包，只用 Node 自带模块和仓库已有的依赖。
- 不要 commit、push、开 PR，不要启动或重启青鸟。playbook 里的 PR 步骤跳过，代码留在当前目录即可。
- 临时文件放 `{{tmp}}`，其他位置写不进去，这是沙箱的规则，不要绕过。
