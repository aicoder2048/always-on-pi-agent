if ! (( $+functions[compdef] )); then
  autoload -Uz compinit
  compinit -D
fi
source <(just --completions zsh)

_aoa_just() {
  if [[ ! -f apps/words/just/words.just || $words[2] == -* ]]; then
    _clap_dynamic_completer_just "$@"
    return
  fi

  local -a choices
  local line
  if (( CURRENT == 2 )); then
    choices=('aoa:启动常驻单词教练')
    for line in "${(@f)$(just --unsorted --list-heading '' --list-prefix '' --no-aliases --list)}"; do
      choices+=("${line%% *}:${line#*\# }")
    done
    _describe '教练命令' choices
  elif (( CURRENT == 3 )) && [[ $words[2] == words ]]; then
    for line in "${(@f)$(just --unsorted --list-heading '' --list-prefix '' --list words)}"; do
      choices+=("${line%% *}:${line#*\# }")
    done
    _describe '选择词表' choices
  elif (( CURRENT == 4 )) && [[ $words[2] == words && -f "apps/words/data/demo/${words[3]}.txt" ]]; then
    choices=('demo:选择 20 词演示版（默认正式词库）')
    _describe '词表版本' choices
  elif (( CURRENT == 3 )) && [[ $words[2] == aoa || $words[2] == always-on-agent ]]; then
    choices=('demo:按分钟演示（默认按天复习）')
    _describe '启动模式' choices
  elif (( CURRENT == 3 )) && [[ $words[2] == apps ]]; then
    choices=('list:查看当前选择' 'add:随青鸟启动' 'remove:不再启动，保留数据')
    _describe '增减应用' choices
  elif (( CURRENT > 3 )) && [[ $words[2] == apps && $words[3] == (add|remove) ]]; then
    choices=(${(f)"$(node just/apps.ts ids)"})
    _describe '应用' choices
  elif (( CURRENT == 3 )) && [[ $words[2] == main-model || $words[2] == worker-model ]]; then
    choices=(deepseek openai-codex)
    _describe '模型服务商' choices
  else
    _clap_dynamic_completer_just "$@"
  fi
}
compdef _aoa_just just
