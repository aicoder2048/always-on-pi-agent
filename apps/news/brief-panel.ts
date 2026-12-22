import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { clean, fit } from "../../channels/tui/cards.ts";

export function briefPanel(ctx: ExtensionContext, title: string, text: string) {
  const content = clean(text);
  return ctx.ui.custom<void>(
    (tui, theme, _, done) => {
      let offset = 0;
      const height = () => Math.max(1, tui.terminal.rows - 6);
      return {
        render(width) {
          const lines = wrapTextWithAnsi(content, Math.max(1, width - 2));
          const size = height();
          offset = Math.max(0, Math.min(offset, lines.length - size));
          return [
            fit(theme.bold(title), width),
            ...lines.slice(offset, offset + size),
            fit(
              `${offset + 1}–${Math.min(offset + size, lines.length)} / ${lines.length}   ↑↓ 滚动   ←→ 翻页   Esc 关闭`,
              width,
            ),
          ];
        },
        handleInput(data) {
          if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || data === "q") return done();
          if (matchesKey(data, "up")) offset--;
          if (matchesKey(data, "down")) offset++;
          if (matchesKey(data, "left") || matchesKey(data, "pageUp")) offset -= height();
          if (matchesKey(data, "right") || matchesKey(data, "pageDown")) offset += height();
          tui.requestRender();
        },
        invalidate() {},
      };
    },
    { overlay: true, overlayOptions: { width: "94%", maxHeight: "100%" } },
  );
}
