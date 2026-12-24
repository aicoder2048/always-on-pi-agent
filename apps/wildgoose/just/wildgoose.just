set working-directory := '../workbench/app'

# 打开网页工作台。换端口写 just wildgoose open 5179
[default]
open port="5178":
    @command -v bun >/dev/null || { echo '缺少命令 bun。安装见 https://bun.sh' >&2; exit 1; }
    @echo '归雁工作台 http://localhost:{{port}}，按 Ctrl+C 退出'
    @PORT={{port}} exec bun --watch src/server.ts

# 运行工作台的测试
test:
    @bun test
