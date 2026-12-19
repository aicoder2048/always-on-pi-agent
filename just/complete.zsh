if ! (( $+functions[compdef] )); then
  autoload -Uz compinit
  compinit -D
fi
source <(just --completions zsh)

_aoa_just() {
  if [[ ! -f just/words.just || $words[2] == -* ]]; then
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
  elif (( CURRENT == 3 )) && [[ $words[2] == aoa || $words[2] == always-on-agent ]]; then
    choices=('minute:按分钟复习（默认）' 'day:按天复习，每晚 19 点检查')
    _describe '复习单位' choices
  else
    _clap_dynamic_completer_just "$@"
  fi
}
compdef _aoa_just just
