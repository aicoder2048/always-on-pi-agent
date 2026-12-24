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

## 代码

- `skills/dual-moving-averages/` 从原项目 DualMovingAveragesTrading 的 `947bf7f` 原样复制，只加了 LICENSE。规则和数字都在这里算，不要直接改。更新时在原项目改好，再运行下面的命令。
- `analysis.ts` 调脚本，`report.ts` 把结果排成手机能看的文字，`telegram.ts` 收发消息和按钮，`state.ts` 管自选股。

```sh
rm -r apps/wildgoose/skills/dual-moving-averages/{scripts,references,tests}
git -C <原项目> archive HEAD:.agents/skills dual-moving-averages | tar -x -C apps/wildgoose/skills
node --test apps/wildgoose/tests/*.test.ts
```

原项目自带的 Python 测试也在里面，要联网装依赖。`test_js_crosscheck_fixture_matches_python` 会失败，因为它要读工作台的对照文件，这里没有搬。

```sh
cd apps/wildgoose/skills/dual-moving-averages
uv run --no-project --with pandas --with pytest --with yfinance python -m pytest -q tests
```

## 没有搬过来的

- **网页工作台**（K 线图、回测、练习、交易日志、长风和鸿雁）仍在原项目，用 `just wildgoose` 打开。它是独立的 Bun 程序，和青鸟的 Node 运行环境、类型检查、测试都不兼容。两边的自选股各存各的。
- **着色插件**是原项目的私有文件，所以规则 P40–P45（黑绿线）在这里不判断。交易计划本来就不用它们。
