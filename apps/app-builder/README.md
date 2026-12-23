# 应用生成器

对青鸟说「帮我做一个吃药提醒应用」，它问清需求后交给后台的 Pi worker。worker 在隔离的副本里写应用，通过验证后把 patch 和安装命令交给你。装不装由你决定。

## 使用

需要 macOS、git、just、Pi 1.10.0，以及 `pi auth login openai-codex` 登录过的 Codex 订阅。

它还没有登记。`tests/cli.test.ts` 写死了应用清单，多一项就会失败，要先放宽那条断言，再在 `apps/installed.json` 末尾加上：

```json
{ "id": "app_builder", "enabled": false, "allow": ["jobs", "mail", "tools"] }
```

登记后默认停用，开启并重启青鸟。

```sh
just apps add app_builder
just aoa
```

1. 对青鸟说想做什么，回答它的问题，确认标识和名称。青鸟回复任务号。
2. 等十几分钟。worker 每轮最多 30 分钟，没通过验证会再修一轮。
3. 用 `/aoa:app_builder 任务号` 打开结果，用 `/aoa:app_builder list` 查看最近的记录。
4. 看过 patch 后，在仓库目录运行结果里的安装命令，再重启青鸟。

装好一个应用后先提交，再生成下一个。每次生成都从 `HEAD` 开始，两份没提交的 patch 会同时改 `apps/installed.json` 的末尾，后一份套不上。

模型在 [models/worker.md](models/worker.md) 中设置。不要填 `anthropic/*`，那会按 API 用量计费。

## 运行目录

每次生成留下 `~/.cache/always-on-agent/app-builder/<标识>-<时间>/`，失败也保留。不会自动清理，用完可以整个删掉。

| 文件 | 内容 |
|---|---|
| `app.patch` | 交付物 |
| `report.json` | 结果、文件、能力和各项验证 |
| `decisions.tsv` | worker 的决策记录 |
| `worker-1.jsonl` | 第 1 轮 worker 的原始输出 |
| `check-*.log` | 类型检查、守门测试、应用自带的测试、试启动的输出 |
| `repo/`、`check/` | worker 的工作副本，和只套上 patch 的验证副本 |

## 沙箱挡得住什么

worker 和验证都在 `sandbox-exec` 里运行。它们只能写自己的副本和临时目录，worker 另外能更新 Pi 的登录文件。它们读不到正式目录的 `context/` 和 `~/.ssh`。

沙箱防的是误伤，不防蓄意逃逸。worker 能联网，也能读你的其他文件。装好的应用和青鸟同进程运行，不再有沙箱，所以安装前请看一遍 patch。

## 测试

```sh
node --test apps/app-builder/tests/*.test.ts
```

测试用真的 git、just 和 sandbox-exec，Pi 换成脚本，不联网。

[pstack](pstack/README.md) 是固定版本的技能副本，只给 worker 用。目录名是 `app-builder`，而应用标识不能有连字符，所以宿主从 `apps/app_builder/` 加载它，里面只有指向本目录 `app.json` 和各个 `.ts` 的链接。新增 `.ts` 时补一个链接，漏了 `just check` 会报错。

不要把 `apps/app_builder` 整个换成目录链接。宿主测试会复制 `apps/` 并改写副本里的代码，目录链接会让它改到原仓库。
