set positional-arguments
alias aoa := always-on-agent

# 列出常用命令
list:
    @just --unsorted --list-heading '' --list-prefix '  just ' --list

# 默认多会话。just aoa 按天，just aoa demo 按分钟，AOA_SESSIONS=off just aoa 用单会话
always-on-agent *args:
    #!/bin/sh
    set -eu
    umask 077
    case "${1:-}" in
        demo|minute) export AOA_UNIT=minute; shift ;;
        day) export AOA_UNIT=day; shift ;;
        *) export AOA_UNIT="${AOA_UNIT:-day}" ;;
    esac
    export AOA_SESSIONS="${AOA_SESSIONS:-on}"
    model="$(node just/preflight.ts)"
    case "$AOA_SESSIONS" in
        on) set -- --no-tools "$@" ;;
        off)
            if [ -f context/memory.db ]; then node extensions/session-host.ts; fi
            set -- --system-prompt prompts/main-agent.system.md --tools enqueue_task "$@" ;;
        *) echo 'AOA_SESSIONS 只能设置为 on 或 off。' >&2; exit 1 ;;
    esac
    set -- --no-session --no-extensions --no-skills --no-context-files \
        --no-prompt-templates --no-mcp --offline --no-approve --model "$model" "$@"
    exec caffeinate -i pi -e extensions/main.ts --models "" "$@"

# 查看主模型，或切换到 deepseek / openai-codex
main-model provider='':
    @node just/model.ts main-agent "$1"

# 查看子模型，或切换到 deepseek / openai-codex
worker-model provider='':
    @node just/model.ts worker-subagent "$1"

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
