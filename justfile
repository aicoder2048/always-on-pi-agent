set positional-arguments
alias aoa := always-on-agent

# 列出常用命令
list:
    @just --unsorted --list-heading '' --list-prefix '  just ' --list

# 启动青鸟和 just apps 选定的应用。just aoa 按天，just aoa demo 按分钟
always-on-agent *args:
    #!/bin/sh
    set -eu
    umask 077
    case "${1:-}" in
        demo) export AOA_UNIT=minute; export AOA_TELEGRAM="${AOA_TELEGRAM:-off}"; shift ;;
        minute) export AOA_UNIT=minute; shift ;;
        day) export AOA_UNIT=day; shift ;;
        *) export AOA_UNIT="${AOA_UNIT:-day}" ;;
    esac
    apps="$(node just/apps.ts env)"
    eval "$apps"
    model="$(node just/preflight.ts)"
    set -- --no-session --no-tools --no-extensions --no-skills --no-context-files \
        --no-prompt-templates --no-mcp --offline --no-approve --model "$model" "$@"
    exec caffeinate -i pi -e extensions/main.ts --models "" "$@"

# 装上 News、应用生成器和开发要用的包，其余链接到本机的 Pi。升级 Pi 后重新运行
setup:
    @npm ci --no-audit --no-fund
    @node just/setup.ts

# 用 list 查看随青鸟启动的应用，用 add / remove 增减，如 just apps remove news words
apps *args:
    @node just/apps.ts "$@"

# 青鸟没开时，装上应用生成器做好的应用，如 just install-app meds。加 --undo 撤销
install-app *args:
    @node apps/app_builder/just/install.ts "$@"

# 设置在手机上装有风险的应用时用的动态验证码，重新运行就换一个
app-code:
    @node apps/app_builder/just/code.ts

# 查看主模型，或切换到 deepseek / openai-codex
main-model provider='':
    @node just/model.ts core/models/main-agent.md "$1"

# 查看子模型，或切换到 deepseek / openai-codex
worker-model provider='':
    @node just/model.ts apps/words/models/worker-subagent.md "$1"

# 选择词表。运行 just words 查看年级、考试和专题
mod? words 'apps/words/just/words.just'

# 打开归雁网页工作台
mod? wildgoose 'apps/wildgoose/just/wildgoose.just'

# 查看最近一次交给教练的提示词
prompt:
    @cat context/apps/words/last-prompt.md

# 查看心跳和当前状态
status:
    @node just/status.ts

# 显示暂停和恢复心跳的演示步骤
freeze:
    @node just/status.ts --freeze

# 默认离线验证 V2。autonomy 调用主模型，autonomy-offline 离线演练，附加 list 查看案例
verify-v2 target='all' example='':
    #!/bin/sh
    set -eu
    unset AOA_IDENTITY AOA_SESSIONS AOA_WORDS AOA_NEWS AOA_NEWS_SOURCE AOA_DAILY_NEW STUB_PI
    case "$1" in
        all)
            if [ -n "$2" ]; then echo '指定案例请用 just verify-v2 autonomy 或 autonomy-offline' >&2; exit 2; fi
            exec node --test tests/identity.test.ts tests/session-entry.test.ts tests/session-host.test.ts apps/words/tests/goals.test.ts tests/v2.test.ts apps/words/tests/autonomy-cases.test.ts ;;
        autonomy|autonomy-offline) exec node apps/words/just/verify-autonomy.ts "$1" ${2:+"$2"} ;;
        *) echo '用法  just verify-v2 [autonomy | autonomy-offline] [案例名 | list | random | all | holdout]' >&2; exit 2 ;;
    esac

# V2.1 默认离线。coexist 验证并发，exploration 使用主模型，live 使用联网数据源与主模型
verify-v21 target='all' example='':
    #!/bin/sh
    set -eu
    unset AOA_IDENTITY AOA_SESSIONS AOA_WORDS AOA_NEWS AOA_DAILY_NEW STUB_PI
    exec node apps/news/just/verify-v21.ts "$1" ${2:+"$2"}

# V2.1.1 离线验收。demo 创建独立样例网页，在 macOS 上用本机语音制作样例音频
verify-v211 target='all':
    #!/bin/sh
    set -eu
    unset AOA_IDENTITY AOA_SESSIONS AOA_WORDS AOA_NEWS AOA_NEWS_SOURCE AOA_DAILY_NEW STUB_PI
    unset AOA_TELEGRAM AOA_TELEGRAM_CHAT AOA_CHANNELS AOA_NEWS_CHANNELS AOA_NEWS_TTS AOA_NEWS_TTS_BACKFILL AOA_NEWS_TELEGRAM TELEGRAM_BOT_TOKEN
    case "$1" in
        all) exec node --test tests/news-*.test.ts apps/news/tests/news-*.test.ts ;;
        demo) exec node apps/news/just/news-demo.ts ;;
        *) echo '用法  just verify-v211 [demo]' >&2; exit 2 ;;
    esac

# 运行离线测试
test:
    @env -u AOA_SESSIONS -u TELEGRAM_BOT_TOKEN -u AOA_TELEGRAM_CHAT -u AOA_CHANNELS -u AOA_NEWS_CHANNELS AOA_TELEGRAM=off node --test 'tests/**/*.test.ts' 'apps/*/tests/**/*.test.ts'

# 检查 TypeScript 类型
check:
    @node_modules/.bin/tsc --noEmit

# 在 macOS 钥匙串中保存或更新已绑定机器人的 Token
telegram-token:
    #!/bin/sh
    set -eu
    if [ -n "${AOA_NEWS_CHANNELS:-}" ] && [ -z "${AOA_CHANNELS:-}" ]; then
        echo "AOA_NEWS_CHANNELS 已退役，请改用 AOA_CHANNELS" >&2; exit 1
    fi
    bot_id=$(/usr/bin/plutil -extract telegram.keychainBotId raw -o - "${AOA_CHANNELS:-context/channels.json}")
    case "$bot_id" in
        ""|0*|*[!0-9]*) echo "请检查渠道配置中的 telegram.keychainBotId" >&2; exit 1 ;;
    esac
    exec /usr/bin/security add-generic-password -U -s AlwaysOnAgent.Telegram -a "$bot_id" -w

# V2.1.2 离线验收。用临时工作区移除应用，复测授权、恢复、并发与投递
verify-v212:
    #!/bin/sh
    set -eu
    unset AOA_IDENTITY AOA_SESSIONS AOA_WORDS AOA_NEWS AOA_NEWS_SOURCE AOA_DAILY_NEW STUB_PI
    unset AOA_TELEGRAM AOA_TELEGRAM_CHAT AOA_CHANNELS AOA_NEWS_CHANNELS AOA_NEWS_TTS AOA_NEWS_TTS_BACKFILL AOA_NEWS_TELEGRAM TELEGRAM_BOT_TOKEN
    exec node --test tests/app-boundaries.test.ts tests/dependencies.test.ts tests/cli.test.ts tests/goals-boundary.test.ts tests/heartbeat.test.ts \
        tests/news-coexist.test.ts tests/news-host.test.ts tests/session-host.test.ts tests/v2.test.ts \
        apps/news/tests/news-boundaries.test.ts apps/news/tests/news-site.test.ts apps/news/tests/news-delivery.test.ts apps/news/tests/news-telegram.test.ts apps/words/tests/pronunciation.test.ts

# V2.1.3 离线验收。青鸟控制台、窄屏、四种启用组合和第三个应用
verify-v213:
    @env -u AOA_IDENTITY -u AOA_DAILY_NEW -u AOA_NEWS_SOURCE -u AOA_WEB -u STUB_PI -u AOA_SESSIONS AOA_NEWS=off AOA_WORDS=on AOA_TELEGRAM=off AOA_NEWS_TTS=off node --test tests/app-boundaries.test.ts tests/heartbeat.test.ts tests/agent.test.ts tests/command-editor.test.ts tests/session-entry.test.ts

# V2.1.4 离线验收。网页会话、跨端续答、批改去重、删词审批和到期授权
verify-v214:
    @env -u AOA_IDENTITY -u AOA_DAILY_NEW -u AOA_NEWS_SOURCE -u AOA_WEB -u STUB_PI -u AOA_SESSIONS AOA_NEWS=off AOA_WORDS=on AOA_TELEGRAM=off AOA_NEWS_TTS=off node --test tests/web-local.test.ts apps/words/tests/web.test.ts tests/v2.test.ts

# News 技能离线验收。运行真实 Python 四源解析，模拟网络、Agent Reach CLI 和模型
verify-news-skills:
    @env -u AOA_NEWS_SOURCE -u AOA_NEWS -u AOA_IDENTITY -u AOA_SESSIONS AOA_TELEGRAM=off AOA_NEWS_TTS=off node --test apps/news/tests/news-skills.test.ts apps/news/tests/news-agent-reach.test.ts apps/news/tests/news-last30days.test.ts apps/news/tests/news-sources.test.ts

# V2.1.5 离线验收。含控制台和 Words，另测调研并发、时段授权与只读简报
verify-v215: verify-v213 verify-v214
    @env -u AOA_IDENTITY -u AOA_DAILY_NEW -u AOA_NEWS_SOURCE -u AOA_WEB -u STUB_PI -u AOA_SESSIONS AOA_NEWS=off AOA_WORDS=on AOA_TELEGRAM=off AOA_NEWS_TTS=off node --test tests/news-host.test.ts apps/news/tests/news-skills.test.ts apps/news/tests/news-agent-reach.test.ts apps/news/tests/news-last30days.test.ts apps/news/tests/news-provider.test.ts apps/news/tests/news-web.test.ts apps/news/tests/news-settings.test.ts apps/news/tests/news-site.test.ts apps/news/tests/news-telegram.test.ts

# 应用解耦离线守门。删得掉、不加载、不点名、不偷引、接得上、越不了权、不丢数据
verify-plugins:
    @env -u AOA_IDENTITY -u AOA_DAILY_NEW -u AOA_NEWS_SOURCE -u AOA_WEB -u STUB_PI -u AOA_SESSIONS -u AOA_WORDS -u AOA_NEWS -u AOA_CHANNELS -u AOA_NEWS_CHANNELS -u AOA_TELEGRAM_CHAT -u TELEGRAM_BOT_TOKEN AOA_TELEGRAM=off AOA_NEWS_TTS=off node --test tests/plugins.test.ts tests/dependencies.test.ts tests/app-boundaries.test.ts tests/app-contract.test.ts tests/app-deliver.test.ts tests/app-failure.test.ts tests/goals-boundary.test.ts tests/goals-migration.test.ts

# 在临时工作区模拟 Bot，验证宿主、应用接入、旧记录迁移和退出
verify-telegram:
    @env -u AOA_SESSIONS -u AOA_CHANNELS -u AOA_NEWS_CHANNELS -u AOA_TELEGRAM_CHAT -u TELEGRAM_BOT_TOKEN -u AOA_WORDS -u AOA_NEWS AOA_TELEGRAM=off AOA_NEWS_TTS=off node --test tests/telegram*.test.ts tests/session-entry.test.ts tests/session-host.test.ts apps/news/tests/news-telegram.test.ts apps/news/tests/news-delivery.test.ts
