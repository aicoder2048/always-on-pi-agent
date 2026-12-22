import {
  decodePrintableKey,
  matchesKey,
  visibleWidth,
  type TuiMouseEvent,
  type TuiMode,
} from "@earendil-works/pi-tui";
import { bookLayout, playerLabel, renderBook, wordGrid, type BookView, type Playback } from "./book-grid.ts";
import { pronounce } from "../pronunciation.ts";
import { fit } from "../../../channels/tui/cards.ts";
import type { StudyPlan, Unit } from "../database/memory.ts";
import { brush, type Palette } from "../../../channels/tui/theme.ts";

type Screen = {
  mode?: TuiMode;
  terminal: { columns: number; rows: number; write?(data: string): void };
  requestRender(): void;
};

export function bookBrowser(
  screen: Screen,
  theme: Palette,
  close: () => void,
  plan: () => StudyPlan,
  unit: Unit,
  view: BookView,
  args: string,
  speak = pronounce,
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

  let playback: Playback = "idle";
  let active: { word: string; controller: AbortController } | undefined;
  let mouse = false;
  function mouseMode(enabled: boolean) {
    if (screen.mode !== "regular" || mouse === enabled) return;
    mouse = enabled;
    terminal.write?.(enabled ? "\x1b[?1000h\x1b[?1006h" : "\x1b[?1006l\x1b[?1000l");
  }
  function stop() {
    active?.controller.abort();
    active = undefined;
    playback = "idle";
  }
  function dispose() {
    stop();
    mouseMode(false);
    process.off("exit", dispose);
  }
  async function toggle() {
    const word = plan().words[index]?.word;
    if (!word) return;
    if (active) return stop();
    const controller = new AbortController();
    const { signal } = controller;
    active = { word, controller };
    playback = "loading";
    try {
      await speak(word, signal, () => {
        if (signal.aborted) return;
        playback = "playing";
        screen.requestRender();
      });
      if (!signal.aborted) playback = "idle";
    } catch (error) {
      if (!signal.aborted) playback = { error: error instanceof Error ? error.message : "朗读失败，请重试" };
    } finally {
      if (!signal.aborted) {
        active = undefined;
        screen.requestRender();
      }
    }
  }
  function click(x: number, y: number) {
    if (digits || view !== "words" || x < 2 || !plan().words.length) return false;
    if (y === terminal.rows - 1 && x < 2 + visibleWidth(playerLabel(playback))) {
      void toggle();
    } else {
      const { cellWidth, columns, rows, pageSize, playAt } = wordGrid(
        width,
        terminal.rows,
        view,
        plan().words.length,
      );
      const row = y - 4;
      const col = Math.floor((x - 2) / (cellWidth + 3));
      const offset = (x - 2) % (cellWidth + 3);
      const next = Math.floor(index / pageSize) * pageSize + col * rows + row;
      if (row < 0 || row >= rows || col >= columns || offset >= cellWidth || next > last()) return false;
      if (index !== next) stop();
      index = next;
      if (offset >= playAt && offset < playAt + 3) void toggle();
    }
    screen.requestRender();
    return true;
  }
  mouseMode(view === "words");
  if (screen.mode === "regular") process.once("exit", dispose);

  return {
    invalidate() {},
    dispose,
    handleMouse(event: TuiMouseEvent) {
      if (event.type === "click" && event.button === "left" && click(event.x, event.y))
        return { handled: true };
    },
    render(columns: number) {
      width = columns;
      const book = plan();
      if (title !== book.bookTitle) {
        stop();
        title = book.bookTitle;
        index = 0;
        digits = "";
      }
      index = Math.min(index, last());
      if (active && active.word !== book.words[index]?.word) stop();
      const lines = renderBook(book, unit, view, index, theme, width, terminal.rows, Date.now(), playback);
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
      const press = /^\x1b\[<0;(\d+);(\d+)M$/.exec(data);
      if (press) return void click(Number(press[1]) - 1, Number(press[2]) - 1);
      const previous = index;
      const char = decodePrintableKey(data) ?? data;
      if (matchesKey(data, "ctrl+c") || char === "q" || (!digits && matchesKey(data, "escape"))) {
        dispose();
        return close();
      }
      if (/^\d$/.test(char)) digits = (digits + char).slice(0, 6);
      else if (digits) {
        if (matchesKey(data, "escape")) digits = "";
        if (matchesKey(data, "backspace")) digits = digits.slice(0, -1);
        if (matchesKey(data, "enter") && Number(digits) >= 1 && Number(digits) <= pages()) {
          index = (Number(digits) - 1) * size();
          digits = "";
        }
      } else if (matchesKey(data, "tab")) {
        stop();
        view = view === "words" ? "progress" : "words";
        mouseMode(view === "words");
      } else if (view === "words" && matchesKey(data, "space")) void toggle();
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
      if (index !== previous) stop();
      screen.requestRender();
    },
  };
}
