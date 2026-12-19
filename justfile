set positional-arguments
alias aoa := always-on-agent

# 正式模式，每晚 19 点检查
always-on-agent *args:
    @AOA_UNIT=day just _run "$@"

# 演示模式，每分钟检查
demo *args:
    @AOA_UNIT=minute just _run "$@"

_run *args:
    @umask 077 && model="$(node scripts/preflight.ts)" && exec caffeinate -i pi \
        --no-session --no-extensions --no-skills --no-context-files \
        --no-prompt-templates --no-mcp --offline --no-approve \
        --model "$model" --system-prompt prompts/main-agent.system.md \
        --tools enqueue_task -e extensions/main.ts "$@"

words grade:
    @umask 077 && node scripts/words.ts "$1"

json-demo:
    @umask 077 && node scripts/json-demo.ts

prompt:
    @cat context/last-prompt.md

test:
    @node --test

check:
    @node_modules/.bin/tsc --noEmit

status:
    @node scripts/status.ts

freeze:
    @node scripts/status.ts --freeze
