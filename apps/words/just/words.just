set working-directory := '../../..'
set positional-arguments

[default]
_menu:
    @echo '默认使用正式词库。加 demo 选择 20 词演示版，例如 just words cet4 demo。'
    @echo '确认后替换当前单词本，保留复习进度。'
    @just --unsorted --list-heading '' --list-prefix '  just words ' --list words | sed 's/ \*demo/ [demo]/'

# 三年级
grade3 *demo: (_select "grade3" demo)

# 四年级
grade4 *demo: (_select "grade4" demo)

# 五年级
grade5 *demo: (_select "grade5" demo)

# 六年级
grade6 *demo: (_select "grade6" demo)

# 初一
grade7 *demo: (_select "grade7" demo)

# 初二
grade8 *demo: (_select "grade8" demo)

# 初三
grade9 *demo: (_select "grade9" demo)

# 高一·必修
grade10 *demo: (_select "grade10" demo)

# 高二·选择性必修
grade11 *demo: (_select "grade11" demo)

# 高三·七册总复习
grade12 *demo: (_select "grade12" demo)

# 大学英语四级
cet4 *demo: (_select "cet4" demo)

# 大学英语六级
cet6 *demo: (_select "cet6" demo)

# 科技·精选100词
tech *demo: (_select "tech" demo)

# 金融·精选100词
finance *demo: (_select "finance" demo)

# 生物医药·精选100词
biomed *demo: (_select "biomed" demo)

_select grade mode:
    @umask 077 && node apps/words/just/words.ts "$1" "$2"
