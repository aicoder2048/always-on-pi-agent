# 归雁

用双均线规则看美股和 ETF：现在是什么趋势、该用哪种打法、什么价位会改变判断。终端和 Telegram 都能用。只读行情，不能下单。

> 原项目的历史回测没找到这套方法可验证的优势。只当参考，不是投资建议。

## 开启

需要 [uv](https://docs.astral.sh/uv/)。第一次分析时，uv 会自动下载 pandas 等依赖。

```sh
just apps add wildgoose
just aoa
```

## 使用

| Telegram | 终端 | 作用 |
|---|---|---|
| `/wildgoose` | `/aoa:wildgoose` | 自选股和最近一次判断。Telegram 里点代码就看 |
| `/wildgoose NVDA` | `/aoa:wildgoose NVDA` | 看一只股票，几秒到十几秒出结果 |
| `/wildgoose NVDA 2024-04-19` | 同左 | 回放过去某天 |
| `/wildgoose all` | `/aoa:wildgoose all` | 自选股全部看一遍，判断变了的标 🔔 |
| `/wildgoose add AMD`、`remove AMD` | 同左 | 增减自选股，最多 30 只 |
| `/wildgoose daily on`、`daily off` | 同左 | 收盘播报，默认关闭 |

- 在管理私聊里说「看看自选股」「NVDA 趋势怎么样」也行，后一种只认自选股里的代码。问「英伟达现在能加仓吗」时，青鸟会自己调用归雁再回答。
- Telegram 只听管理私聊。终端里的结果用 `/aoa:wildgoose 任务号` 打开。
- 收盘播报在美东 16:30 后看一遍自选股，推到管理私聊。电脑当时睡着，醒来后补最近一次。归雁不认识节假日，休市日会照常播报并注明没有新数据。

## 行情和数据

先用 Polygon，没有 key 或失败时改用 yfinance，结果里写明来源。`POLYGON_API_KEY` 的查找顺序：环境变量、`context/apps/wildgoose/.env`、当前目录及上级目录的 `.env`、原项目的 `.env`。

自选股和最近判断存在 `context/apps/wildgoose/state.json`，不进 Git。

## 网页工作台

K 线图、回测、练习、交易日志，以及长风和鸿雁两位智能体，都在电脑上的网页里用。需要 [bun](https://bun.sh)，依赖沿用青鸟的 `node_modules`，先在仓库根目录运行一次 `just setup`。

```sh
just wildgoose              # http://localhost:5178
just wildgoose open 5179    # 换端口
```

工作台是单独的程序，不随青鸟启动，也不能从 Telegram 打开。长风和鸿雁默认用 `openai-codex/*`，走 Codex 订阅。换模型前先看清计费方式。

工作台的自选股、设置、练习和日志存在 `workbench/data/`，和 Telegram 的自选股各存各的。

## 代码

- `analysis.ts` 调分析脚本，`report.ts` 把结果排成手机能看的文字，`telegram.ts` 收发消息和按钮，`state.ts` 管自选股。
- `workbench/` 是原项目 DualMovingAveragesTrading 在 `947bf7f` 的全部已跟踪文件，原样复制，目录结构不变。分析规则和脚本在 `workbench/.agents/skills/dual-moving-averages/`，手机和网页用同一份。

工作台不参加青鸟的类型检查和 `just test`，它有自己的测试。

```sh
node --test apps/wildgoose/tests/*.test.ts
just wildgoose test
cd apps/wildgoose/workbench/.agents/skills/dual-moving-averages
uv run --no-project --with pandas --with pytest --with yfinance python -m pytest -q tests
```

## 不进 Git 的内容

`workbench/.gitignore` 沿用原项目的规则，个人数据 `data/`、`private/` 和转载的学习资料 `chat/`、`memo/`、`study-notes/`、`docs/moving-averages/` 都不提交。没有这些文件也能用：引用改指公开的同主题片段，黑绿线规则 P40–P45 不判断。

手机上的结论始终不用着色插件，所以不含 P40–P45。交易计划本来就不用它们。
