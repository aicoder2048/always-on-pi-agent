set positional-arguments
alias aoa := always-on-agent

# 启动教练。just aoa 默认按天，just aoa demo 按分钟
always-on-agent *args:
    #!/bin/sh
    set -eu
    umask 077
    case "${1:-}" in
        demo|minute) export AOA_UNIT=minute; shift ;;
        day) export AOA_UNIT=day; shift ;;
        *) export AOA_UNIT="${AOA_UNIT:-day}" ;;
    esac
    model="$(node just/preflight.ts)"
    if [ "${AOA_SESSIONS:-}" = on ]; then
        set -- --no-tools "$@"
    else
        if [ -f context/memory.db ]; then node extensions/session-host.ts; fi
        set -- --tools enqueue_task "$@"
    fi
    set -- --no-session --no-extensions --no-skills --no-context-files \
        --no-prompt-templates --no-mcp --offline --no-approve --model "$model" "$@"
    if [ "${AOA_SESSIONS:-}" != on ]; then
        set -- --system-prompt prompts/main-agent.system.md "$@"
    fi
    exec caffeinate -i pi -e extensions/main.ts --models "" "$@"

# 列出常用命令
list:
    @just --unsorted --list-heading '' --list-prefix '  just ' --list

# 选择词表。运行 just words 查看年级、考试和专题
mod words 'just/words.just'

# 查看最近一次交给教练的提示词
prompt:
    @cat context/last-prompt.md

# 查看心跳和当前状态
status:
    @node just/status.ts

# 显示暂停和恢复心跳的演示步骤
freeze:
    @node just/status.ts --freeze

# 运行离线测试
test:
    @node --test

# 检查 TypeScript 类型
check:
    @node_modules/.bin/tsc --noEmit
