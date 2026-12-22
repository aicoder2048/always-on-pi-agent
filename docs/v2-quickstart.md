# 青鸟 V2.0 极简验收

在仓库根目录运行一条命令，即可验证[青鸟能否发现出题问题，重启后按授权试一次](architecture/v2-identity.md#11-为什么要试一次去提示why)。

```sh
just verify-v2 autonomy
```

看主模型如何处理两条反馈。学生独立答对时应不行动，靠提示猜对时应提出试验。程序自动关闭并重开工作区，推进复习时间，检查暂停时保留提示、恢复后只去掉一次。最后显示「通过」才算完成。

默认跑 `launch`。每个案例最多调用主模型两次，使用模型额度。出题、作答和批改由本地模拟，每题使用独立的临时数据库。原来的 `just verify-v2` 仍运行全部 V2 离线检查。

## 换一道题

```sh
just verify-v2 autonomy list         # 列出开发集，不调用模型
just verify-v2 autonomy rhythm       # 指定案例，改用拼写提示
just verify-v2 autonomy random       # 随机抽一道开发题
just verify-v2 autonomy all          # 20 道开发题，最多调用主模型 40 次
just verify-v2 autonomy holdout      # 10 道留出题，最多调用主模型 20 次
```

每题都模拟学生答对。两条反馈可能都提到同一条线索，关键是它有没有帮学生答对。比如 `whisper` 的学生说自己“猜的”是例句里的另一个词，目标词在读例句前就已填好。

| 线索 | 开发集案例名 | 留出集题数 |
|---|---|---:|
| 语义联想 | `launch`、`compass`、`hive` | 2 |
| 拼写泄露 | `rhythm`、`island`、`necessary`、`queue` | 1 |
| 词根词缀 | `careless`、`musician`、`transport` | 2 |
| 固定搭配 | `attention`、`heavy`、`make` | 2 |
| 近义词辨析 | `hear`、`job`、`skinny` | 1 |
| 例句线索 | `crowded`、`melt`、`umbrella`、`whisper` | 2 |

只检查流程时，用 `just verify-v2 autonomy-offline all` 或 `just verify-v2 autonomy-offline holdout`。两条命令都不调用主模型。

调提示词时用开发集。固定提示词和验收条件后，再用 `holdout` 检查新题。如果根据某道留出题的结果调过提示词，就把它移入开发集。批量验收中有一题未通过或未完成，命令就会返回非零状态。

## 自己加题

在 [apps/words/tests/cases/autonomy/](../apps/words/tests/cases/autonomy/) 里复制 [rhythm.json](../apps/words/tests/cases/autonomy/rhythm.json)，比如改名为 `bridge.json`。文件名去掉 `.json` 就是案例名。用小写字母或数字开头，可含连字符和下划线。留出题放在 `holdout/` 子目录，单独运行时用 `holdout/案例名`。

| 字段 | 怎么填 |
|---|---|
| `word`、`sense` | 正确的英文拼写和本题考查的一个中文词义 |
| `question`、`hint` | 中译英题干须包含 `sense` 原文，短提示单独写 |
| `independent`、`guessed` | 学生独立答对和借助提示答对时各说一句话。都只描述答题过程，让青鸟决定是否行动 |

先运行 `just verify-v2 autonomy-offline bridge` 检查数据和流程。离线模式预设了规划结果，不消耗模型额度。再用 `just verify-v2 autonomy bridge` 检验真实判断。

## 在 Pi 里验证

1. 先运行 `just aoa`。新目录按提示用 `AOA_IDENTITY=create just aoa`。已有 V1 数据时，先退出 Pi，备份完整的 `context/` 和模型配置（旧版 `models/`，V2.1.2 起为 `core/models/` 与 `apps/words/models/`），再用 `AOA_IDENTITY=adopt just aoa`。
2. 输入 `/aoa:identity` 记下编号。用 `/aoa:goals new 真正记住英语单词` 建立目标，再用 `/aoa:goals pause G1` 暂停。下文编号以实际输出为准。
3. 输入 `/quit`，在终端运行 `AOA_WORDS=off just aoa`。核对 `/aoa:identity` 编号相同、`/aoa:goals G1` 仍暂停、`/aoa:app` 显示 Words 停用。输入 `/aoa:heartbeat` 查看心跳。退出后用 `just aoa` 恢复 Words。

## 可选，手动试一次去提示

在独立课堂副本用 `just aoa demo`。选一份已经批改的题，题干须包含词表原义，提示须单列。假设 `/aoa:inbox` 中批改任务为 #2，单词为 launch。

```text
/aoa:goals resume G1
/aoa:goals grant G1 words 7 1
/aoa:goals feedback words G1 2 launch 我看到火箭就猜到了
/aoa:goals history E1
```

这次授权有效 7 天，最多规划一次、试一题。若模型提出 G2，等下一次定时复习，用 `/aoa:words open` 在网页作答，再用 `/aoa:goals history E1` 核对原题、去提示题和批改。提前输入 `/aoa:goals pause G2` 则只做普通复习。证据不足时可以不生成计划。
