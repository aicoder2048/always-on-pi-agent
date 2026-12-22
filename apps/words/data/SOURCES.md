# 词库来源与计数

`wordlists/` 存放可直接练习的正式词库，`demo/` 存放对应的 15 套课堂样例，每套 20 词，其中三年级、初一、四级和六级保留原来的选词。样例独立选词，不要求是正式库的前 20 条。程序按英文拼写忽略大小写去重，一个短语算一条。相同拼写在不同词库间共用复习进度。

## 年级词库

### 三年级和七年级

教育部[《义务教育英语课程标准（2022 年版）》附录 3](https://www.moe.gov.cn/srcsite/A26/s8001/202204/W020220420582349487953.pdf#page=105)按学段规定词汇范围。这里按人教版上下册组织年级练习，采用社区整理的词目，中文释义按学生使用场景编写。学校使用其他教材或不同印次时，单元顺序、收词和释义可能有出入。本项目整理的各年级学习词表均未经出版社审定。

| 文件 | 练习词条 | 选词依据 |
| --- | ---: | --- |
| `grade3.txt` | 218 | 人教版小学英语三年级起点，[Qwerty Learner #1044](https://github.com/RealKai42/qwerty-learner/issues/1044) 分享的 2024 版[上册](https://github.com/user-attachments/files/24341427/PEP.2024.json)和[下册](https://github.com/user-attachments/files/24341426/PEP.2024.json)词目。主题分组由本项目整理。 |
| `grade7.txt` | 748 | 人教版初中英语七年级，[Qwerty Learner PR #1090](https://github.com/RealKai42/qwerty-learner/pull/1090) 中的[上册](https://github.com/RealKai42/qwerty-learner/blob/f62522a6614bbe051a0a4b954a2ba11aed2a641f/public/dicts/PEPChuZhong7_1_T.json)和[下册](https://github.com/RealKai42/qwerty-learner/blob/f62522a6614bbe051a0a4b954a2ba11aed2a641f/public/dicts/PEPChuZhong7_2_T.json)，另据[七下核对表 #961](https://github.com/RealKai42/qwerty-learner/issues/961)补入 believe。 |

三年级上册 106 条、下册 113 条，合并 orange 的水果义与颜色义。七年级以单元标题作为注释，过滤大部分示例人名等专名，保留地名和文化词。把 a lot of 与 lots of 分开练，合并 work out、screen 等重复词目，展开部分缩写和短语占位符。词目只用于定位练习范围，未导入教材正文、例句、音标或音频。上述社区材料未提供出版社的数据再分发授权，公开分发和商用前请核对授权范围。

### 四至六年级

按 [cyforkk/pep-english-words 的小学英语索引](https://github.com/cyforkk/pep-english-words/tree/5eb4e643c7bebe504317ecb133eaa182252d40bd/public/data/textbooks) 选词，文件为 `pep-primary-g{4,5,6}-s{1,2}.json`。采用人教版三年级起点的传统编排，四上以 classroom 开篇，五上以 old 开篇，六上以 science 开篇。与三年级的 2024 版存在版本差异。按上下册保留短语、词形和地名，中文释义由本项目编写。部分单元分界不可靠，按册标注。

| 词库 | 上册原始条数 | 下册原始条数 | 合并同形词后 |
| --- | ---: | ---: | ---: |
| 四年级 | 84 | 104 | 186 |
| 五年级 | 133 | 156 | 283 |
| 六年级 | 147 | 92 | 233 |

### 八至九年级

- 八年级（初二）按人教版上、下册各 8 个单元整理，英语词目索引来自 [qwerty-learner PR #1090](https://github.com/RealKai42/qwerty-learner/pull/1090) 的 f62522a6614bbe051a0a4b954a2ba11aed2a641f。索引含 1,139 项（不计 16 条单元标题），去掉 44 条人名，合并两处同形词 mm、up to，将 be connected with / to 和 depend on / upon 各拆成两个可单独练习的短语，最终 1,095 项（上册 520、下册新增 575）。
- 九年级（初三）按人教版全一册 14 个单元整理，英语词目索引来自 [cyforkk/pep-english-words](https://github.com/cyforkk/pep-english-words/tree/5eb4e643c7bebe504317ecb133eaa182252d40bd)。索引的 671 项中去掉 48 条人名，收录 623 项，保留英美拼写变体。
- 两册释义自主编写，参考 ECDICT 交叉校对。保留短语、地名、书名等，按语境补全或规范部分词目，例如 Angel Falls、benefit from。原索引中部分单元标题与词条错位，按课题修订了分组，分组用于学习导航。上述数量指经整理的社区索引覆盖量，未与特定印次纸质教材逐页比对。演示本各从正式本选取 20 词。

### 高中

高中英语以 [cyforkk/pep-english-words](https://github.com/cyforkk/pep-english-words/tree/5eb4e643c7bebe504317ecb133eaa182252d40bd) 的人教版 2019 年高中七册英文词目为索引（`pep2019-compulsory-{1,2,3}.json` 和 `pep2019-optional-{1,2,3,4}.json`）。中文释义选自 ECDICT，并按单元语境校订、补译。保留短语、专名、缩写、英美拼法和不同词形，合并被逗号拆开的组织全称，修正残缺表达，按单元主题调整部分错位的分界。同一本中忽略大小写去重。

本项目按学习阶段分配，高一为必修 1–3 册（1,258 条），高二为选择性必修 1–4 册（1,456 条）。高三为七册总复习（2,712 条），从选择性必修开始，跨阶段重复的 koala 和 the South Pole 各保留一次。年级安排可随学校进度调整。词目数量包括词组、变体等，不代表课标要求的独立单词数。

## 大学英语四、六级

词头和分级依据[中国教育考试网《全国大学英语四、六级考试大纲（2016 年修订版）》](https://cet.neea.edu.cn/res/Home/1704/55b02330ac17274664f06d9d3db8249d.pdf#page=20)。重建使用 [BlueBirdBack/cet-4-6 固定版本中的 PDF](https://github.com/BlueBirdBack/cet-4-6/tree/d2004bbf8246d10c6b20cf16ec0ceb81449d835f/pdf)。项目仅提取词头拼写和级别信息，不包含大纲原文文件。镜像仓库的 MIT 许可不代表大纲本身采用 MIT 许可。大纲未给出中文释义，练习用释义取自 ECDICT，并用 `data/cet-corrections.txt` 补缺和校订。多义词只选部分常用义，未逐条人工审定。

大纲标示 5,418 个词目。PDF 第 21–149 页的主词栏实际有 5,377 行，其中 1,263 行带 ★。只读取主词栏，不计旁列的派生词。词形数量按以下规则计算。

- 展开英美异拼和可选拼写，如 `airplane/aeroplane` 和 `colo(u)r`。校正 PDF 文本层断字和特殊符号。三个备选写法不单独设题，`Celsius`、`sober` 分别略去非标准拼写 `Celcius`、`sobre`，`homosexual` 略去可能带贬义的简称 `homo`。
- 合并同形词和仅大小写不同的词，如 `bank¹/bank²`、`May/may`。同时出现在两个级别的 `appropriate`、`converse`、`despatch`、`invalid`、`staple` 归入四级。
- `cet4.txt` 收录无星号的 4,125 个唯一词形。`cet6.txt` 先列带星号的 1,276 个新增词形，再列全部四级词形，合计 5,401 个。

重建需要 Python 3.8+ 和 Poppler 的 `pdftotext`（本次使用 26.04.0）。在仓库根目录运行 `python3 apps/words/just/build-cet.py /path/to/cet.pdf /path/to/ecdict.csv`。本次 PDF 的 SHA-256 为 `9166d3c03b7bc43abd9d9df91bd2ef8085b4419286f1e5ca100dea68f3cfd1f1`，ECDICT CSV 的 SHA-256 为 `d1ecbdf9ee2b920afb6f430ca6b6bb9f559588cf0dff86e04bd255f9390843cc`。

## 释义与许可

本次使用 [ECDICT 固定版本](https://github.com/skywind3000/ECDICT/tree/39cfb9672c0906b63569e0453c2e6abfb9ab182a) 的 `ecdict.csv`，项目内保留 [MIT 许可](ECDICT-LICENSE.txt)。四六级从字典中按词性抽取短释义，[校订表](cet-corrections.txt) 覆盖 654 条，如 brain、kid 和 trial。复习时优先关注题目中的语境。各词库仅提供练习所需的部分常用义。

## 专业入门

三套词表均由本项目选词并编写中文提示，每套 5 组，每组 20 条。演示版每组抽取 4 条。以下链接用于进一步查证术语，各机构未参与编写或审定练习词表。

| 词库 | 主题 | 术语查询 |
| --- | --- | --- |
| `tech` | 芯片与硬件、软件开发、网络与云服务、人工智能、工业与能源 | [全国科学技术名词审定委员会 · 术语在线](https://www.termonline.cn/) |
| `finance` | 市场与交易、公司财务、银行与债券、投资与风险、宏观经济 | [国际货币基金组织 · IMF TermBase](https://www.imf.org/en/about/terminology)、[香港交易所 · 简体汉英证券及金融词汇](https://www.hkex.com.hk/-/media/hkex-market/global/exchange/glossary/glossary_ce_simplified_py) |
| `biomed` | 生命科学、人体与生理、临床与照护、药学与剂型、医学研究与公共卫生 | [美国国家医学图书馆 · MeSH 英文主题词](https://www.nlm.nih.gov/mesh/meshhome.html)、[SinoMed · 中文医学主题词](https://www.sinomed.ac.cn/help/content/2.10.html) |
