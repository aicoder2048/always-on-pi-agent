import { decodePrintableKey, matchesKey } from "@earendil-works/pi-tui";
import { bookLayout, renderBook, type BookView } from "./book-grid.ts";
import { fit } from "./cards.ts";
import type { StudyPlan, Unit } from "./memory.ts";
import { brush, type Palette } from "./theme.ts";

type Screen = { terminal: { columns: number; rows: number }; requestRender(): void };

export function bookBrowser(
  screen: Screen,
  theme: Palette,
  close: () => void,
  plan: () => StudyPlan,
  unit: Unit,
  view: BookView,
  args: string,
) {
  const { terminal } = screen;
  let title = plan().bookTitle;
  let digits = "";
  let width = terminal.columns;
  const size = () => bookLayout(width, terminal.rows, view).pageSize;
  const pages = () => Math.max(1, Math.ceil(plan().words.length / size()));
  const last = () => Math.max(0, plan().words.length - 1);
  const start = Number(args || 1);
  if (!Number.isInteger(start) || start < 1 || start > pages()) {
    throw new Error(`页码范围 1–${pages()}，用 /${view} 打开后可按 ← → 翻页。`);
  }
  let index = (start - 1) * size();

  return {
    invalidate() {},
    render(columns: number) {
      width = columns;
      const book = plan();
      if (title !== book.bookTitle) {
        title = book.bookTitle;
        index = 0;
        digits = "";
      }
      index = Math.min(index, last());
      const lines = renderBook(book, unit, view, index, theme, width, terminal.rows);
      if (digits && lines.length) {
        const valid = Number(digits) >= 1 && Number(digits) <= pages();
        const hint = valid ? "Enter 跳转   Esc 取消" : `请输入 1–${pages()}   Esc 取消`;
        lines[lines.length - 1] = brush(theme)(
          fit(`  页码 ${digits}   ${hint}`, width),
          valid ? "mint" : "amber",
          true,
        );
      }
      return lines;
    },
    handleInput(data: string) {
      const char = decodePrintableKey(data) ?? data;
      if (matchesKey(data, "ctrl+c") || char === "q" || (!digits && matchesKey(data, "escape")))
        return close();
      if (/^\d$/.test(char)) digits = (digits + char).slice(0, 6);
      else if (digits) {
        if (matchesKey(data, "escape")) digits = "";
        if (matchesKey(data, "backspace")) digits = digits.slice(0, -1);
        if (matchesKey(data, "enter") && Number(digits) >= 1 && Number(digits) <= pages()) {
          index = (Number(digits) - 1) * size();
          digits = "";
        }
      } else if (matchesKey(data, "tab")) view = view === "words" ? "progress" : "words";
      else if (matchesKey(data, "home")) index = 0;
      else if (matchesKey(data, "end")) index = last();
      else if (matchesKey(data, "up")) index = Math.max(0, index - 1);
      else if (matchesKey(data, "down")) index = Math.min(last(), index + 1);
      else if (matchesKey(data, "left") || matchesKey(data, "pageUp")) {
        if (index >= size()) index = (Math.floor(index / size()) - 1) * size();
      } else if (matchesKey(data, "right") || matchesKey(data, "pageDown") || matchesKey(data, "space")) {
        const next = (Math.floor(index / size()) + 1) * size();
        if (next <= last()) index = next;
      } else return;
      screen.requestRender();
    },
  };
}
