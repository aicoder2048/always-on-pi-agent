import assert from "node:assert/strict";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { bookBrowser } from "../extensions/book-browser.ts";
import { bookLayout, renderBook, type BookView } from "../extensions/book-grid.ts";
import type { StudyPlan } from "../extensions/memory.ts";
import type { Palette } from "../extensions/theme.ts";

const theme: Palette = { appearance: "dark", style: (text) => text, bold: (text) => text };
const plan: StudyPlan = {
  bookTitle: "生物医药",
  used: 6,
  limit: 20,
  available: 14,
  due: 5,
  words: Array.from({ length: 100 }, (_, i) => ({
    word: "term" + String(i + 1).padStart(3, "0"),
    meanings: ["术语"],
    fresh: i < 5 ? undefined : true,
    stage: 0,
    due: 0,
    mastered: false,
    last_mistake: i === 2 ? "漏掉末尾的字母" : null,
  })),
};

function page(view: BookView, index: number, width: number, height: number) {
  const lines = renderBook(plan, "minute", view, index, theme, width, height);
  assert.equal(lines.length, height);
  assert.ok(lines.every((line) => visibleWidth(line) <= width && !line.includes("\n")));
  return lines;
}

test("词表先向下后向右排列，翻页不遗漏词，选中词底部可见", () => {
  for (const [width, height] of [
    [80, 24],
    [120, 32],
    [170, 42],
  ]) {
    const { rows, columns, pageSize } = bookLayout(width, height, "words");
    assert.ok(pageSize >= (width >= 120 ? 32 : 12));
    assert.equal(columns, width === 80 ? 1 : width === 120 ? 2 : 3);
    const seen = [];
    for (let i = 0; i < plan.words.length; i += pageSize) {
      const lines = page("words", i, width, height);
      const entries = lines.filter((l) => /^ +[ ›] *\d+ +term/.test(l));
      const grid = entries.map((l) => l.match(/term\d+/g)!);
      for (let col = 0; col < columns; col++) for (const row of grid) if (row[col]) seen.push(row[col]);
      assert.ok(grid.length <= rows);
      assert.ok(lines.slice(-5).join("").includes(plan.words[i].word));
    }
    assert.deepEqual(
      seen,
      plan.words.map((w) => w.word),
    );
  }
});

test("复习页区分本册到期数与今日全局新词，并展示错误与间隔", () => {
  const text = page("progress", 2, 120, 32).join("\n");
  assert.match(text, /本册.*掌握 0\/100.*到期 5/);
  assert.match(text, /今日.*全部词库.*6\/20.*本册.*14/);
  assert.match(text, /term003.*0\/5.*已到期/);
  assert.match(text, /上次错误.*漏掉末尾/);
  assert.match(text, /1 → 2 → 4 → 7 → 15 分钟/);
  assert.match(text, /翻页.*选词.*Tab.*Esc/);
});

test("窄屏和空册不越界，长词在选中区能读全", () => {
  for (const [width, height] of [
    [20, 7],
    [36, 18],
    [60, 20],
    [96, 30],
    [112, 30],
  ]) {
    page("words", 99, width, height);
    page("progress", 99, width, height);
  }
  const empty = renderBook({ ...plan, words: [] }, "day", "words", 0, theme, 80, 24);
  assert.match(empty.join(""), /词表为空.*\/add/);
  const word = "United Nations Educational, Scientific and Cultural Organization";
  const words = [{ ...plan.words[0], word, meanings: ["联合国教科文组织"] }];
  const result = renderBook({ ...plan, words }, "day", "words", 0, theme, 36, 24);
  assert.ok(
    result
      .join(" ")
      .replace(/\s+/g, " ")
      .includes(word + " 联合国教科文组织"),
  );
});

test("词表支持按键翻页、跳页、原词切换视图、调整窗口和换书", () => {
  let current = plan;
  const terminal = { columns: 120, rows: 32 };
  const screen = { terminal, requestRender() {} };
  let closed = false;
  const browser = bookBrowser(
    screen,
    theme,
    () => {
      closed = true;
    },
    () => current,
    "day",
    "words",
    "2",
  );
  const read = (...keys: string[]) => {
    keys.forEach((key) => browser.handleInput(key));
    return browser.render(terminal.columns).join("\n");
  };
  assert.match(read(), /第 2 \/ 3 页/);
  assert.match(read("\x1b[D"), /第 1 \/ 3 页/);
  assert.match(read("\x1b[C", "\x1b[B"), /›\s*48 +term048/);
  assert.match(read("\t"), /进度.*›\s*48 +term048/s);
  terminal.columns = 80;
  terminal.rows = 24;
  assert.match(read(), /›\s*48 +term048/);
  assert.match(read("9", "\r"), /请输入 1–8/);
  assert.match(read("\x1b", "5", "\r"), /第 5 \/ 8 页/);
  assert.match(read("\x1b[6~"), /第 6 \/ 8 页/);
  assert.match(read("\x1b[F"), /›100 +term100/);
  current = { ...plan, bookTitle: "科技" };
  assert.match(read(), /科技.*第 1 \/ 8 页/);
  assert.equal(closed, false);
  read("\x1b");
  assert.ok(closed);
});
