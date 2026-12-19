set working-directory := '..'
set positional-arguments

[default]
_menu:
    @echo '选择词表，确认后替换当前单词本，保留复习进度。'
    @just --unsorted --list-heading '' --list-prefix '  just words ' --list words

# 三年级
grade3: (_select "grade3")

# 初一
grade7: (_select "grade7")

# 大学英语四级
cet4: (_select "cet4")

# 大学英语六级
cet6: (_select "cet6")

_select grade:
    @umask 077 && node just/words.ts "$1"
