# pstack 固定副本

来源 https://github.com/backnotprop/pstack ，提交 `8dc8b6a4d148e04599f0f09ea5043e7a8f87a343`，MIT 许可见 [LICENSE](LICENSE)。

只供生成应用的 worker 用 `--skill` 加载，内容不改。去掉了两处用不到、又会被本仓库的类型检查和 `node --test` 扫到的代码：

- `skills/statechart/`
- `skills/poteto-mode/scripts/`（盯 PR 的脚本，worker 不开 PR）
