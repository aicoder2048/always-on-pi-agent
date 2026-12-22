"""从 2016 年版大纲的主词栏与 ECDICT 重建四六级词库。输入文件见 apps/words/data/SOURCES.md。"""

import argparse
import csv
import re
import subprocess
import unicodedata
from collections import defaultdict
from pathlib import Path
from xml.etree import ElementTree

DATA = Path(__file__).resolve().parents[1] / "data"

# 词头超过第一栏或使用了 PDF 的私有字形。
SPELLINGS = {
    "administer/administ": "administer/administrate",
    "chairman/chairpers": "chairman/chairperson",
    "esthetic/aesthetice": "esthetic/aesthetic",
    "maneuver/manoeuv": "maneuver/manoeuvre",
    "math(ematics)/mat": "math(ematics)/maths",
    "spaceship/spacecraf": "spaceship/spacecraft",
    "coup(d\U001001b3état)": "coup/coup d'état",
    "o\U001001b3clock": "o'clock",
    "accordingto": "according to",
    "oughtto": "ought to",
    "Celsius/Gcius": "Celsius",
    "sober/Gre": "sober",
    "homosexual/homo": "homosexual",
}


def variants(word):
    word = re.sub(r"[123]", "", word)
    parts = SPELLINGS.get(word, word).split("/")
    for part in parts:
        if part.startswith("G"):
            # 例如 center/-tre 中的连字符在 PDF 文本层编码为 G。
            yield parts[0][:1 - len(part)] + part[1:]
        else:
            part = part.replace("G", "-")
            if "(" in part:
                yield re.sub(r"\([^)]*\)", "", part)
            yield part.replace("(", "").replace(")", "")


def headwords(pdf):
    xml = subprocess.check_output(["pdftotext", "-bbox", "-f", "21", "-l", "149", pdf, "-"])
    pages = ElementTree.fromstring(xml).findall(".//{*}page")
    basic, advanced = {}, {}
    stars = 0
    for page_no, page in enumerate(pages, 21):
        rows = defaultdict(list)
        for token in page:
            x, y = float(token.get("xMin")), float(token.get("yMin"))
            if 64 < x < 167 and 62 < y < 680:
                row = round((y - 72.9) / 14.17)
                rows[row].append((x, token.text))
        # 每页 42 行，末页仅 zoom 一词，下面是合计行。
        expected = 2 if page_no == 149 else 42
        if len(rows) != expected:
            raise ValueError(f"PDF 第 {page_no} 页应含 {expected} 行，实际 {len(rows)} 行")
        for i in sorted(rows):
            word = "".join(token for _, token in sorted(rows[i]))
            word = unicodedata.normalize("NFKC", word)
            if word == "5418":
                continue
            starred = word.startswith("★")
            stars += starred
            target = advanced if starred else basic
            for spelling in variants(word.lstrip("★")):
                if not re.fullmatch(r"[A-Za-zé.' -]+", spelling):
                    raise ValueError(f"PDF 第 {page_no} 页出现未知拼写 {spelling!r}")
                target.setdefault(spelling.lower(), spelling)
    extra = {key: w for key, w in advanced.items() if key not in basic}
    if (len(pages), stars, len(basic), len(extra)) != (129, 1263, 4125, 1276):
        raise ValueError("请检查大纲 PDF 版本或词头分栏")
    return basic, extra


def gloss(text):
    senses = {}
    for line in text.replace(r"\r", "").split(r"\n"):
        if line.startswith("["):
            continue
        tag = re.match(r"^([a-z.]+)\.\s*", line)
        pos = tag[1] if tag else ""
        if pos in ("vt", "vi"):
            pos = "v"
        for item in re.split("[,;，；、]", line[tag.end() if tag else 0:]):
            item = item.strip().replace("...", "…")
            if re.fullmatch(r"[一-龥…]{1,8}", item) and item.strip("…"):
                senses.setdefault(pos, []).append(item)
    first = [values[0] for values in senses.values()]
    more = [item for values in senses.values() for item in values[1:]]
    choices = dict.fromkeys(first + more)
    return ", ".join(list(choices)[:max(2, min(4, len(set(first))))])


def translations(path, keys):
    result = {}
    with path.open(encoding="utf-8-sig", newline="") as source:
        for row in csv.DictReader(source):
            key = row["word"].lower()
            if key in keys and (key not in result or key == row["word"]):
                result[key] = gloss(row["translation"])
    for row in (DATA / "cet-corrections.txt").read_text(encoding="utf-8").splitlines():
        if not row or row.startswith("#"):
            continue
        key, value = row.split(": ", 1)
        if key not in keys:
            raise ValueError(f"校订词头不在大纲中 {key!r}")
        result[key] = value
    missing = sorted(key for key in keys if not result.get(key))
    if missing:
        raise ValueError(f"缺少 {len(missing)} 条中文释义，例如 {missing[:5]}")
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pdf", type=Path)
    parser.add_argument("ecdict", type=Path)
    args = parser.parse_args()
    basic, extra = headwords(args.pdf)
    meanings = translations(args.ecdict, basic.keys() | extra.keys())
    folder = DATA / "wordlists"

    def block(words):
        return "".join(f"{word}: {meanings[key]}\n" for key, word in words.items())

    common = "# 大学英语四级 · 2016 年版大纲基础词形\n" + block(basic)
    expanded = "# 大学英语六级 · 先学新增词形，再复习四级词形\n" + block(extra) + "\n" + common
    (folder / "cet4.txt").write_text(common, encoding="utf-8")
    (folder / "cet6.txt").write_text(expanded, encoding="utf-8")


if __name__ == "__main__":
    main()
