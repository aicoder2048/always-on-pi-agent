import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { themeHead } from "../web/theme.ts";

function hsl(h: number, s: number, l: number) {
  const part = (n: number) => {
    const k = (n + h / 30) % 12;
    return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return [part(0), part(8), part(4)];
}
function luminance(rgb: number[]) {
  const [r, g, b] = rgb.map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: number[], b: number[]) {
  const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
}

test("三种配色下任意主题色相都能看清主题标签", () => {
  const css = themeHead();
  for (const theme of ["light", "dark", "ink"]) {
    const block = css.match(new RegExp(`\\[data-theme="${theme}"\\] \\{([^}]*)\\}`))![1];
    const pct = (name: string) => Number(block.match(new RegExp(`--${name}:(\\d+)%`))![1]) / 100;
    const [s, l, soft] = [pct("s"), pct("l"), pct("soft")];
    const worst = Math.min(
      ...Array.from({ length: 360 }, (_, h) => contrast(hsl(h, s, l), hsl(h, s, soft))),
    );
    assert.ok(worst >= 4.5, `${theme} 最低对比度 ${worst.toFixed(2)}`);
  }
});

test("文章模式每个主题的标题和各项分段显示，网页和归档页一致", () => {
  const page = readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
  const archive = readFileSync(new URL("../web/report-page.ts", import.meta.url), "utf8");
  for (const css of [page, archive]) {
    const rules = [...css.matchAll(/([^{}]*\[data-view="article"\][^{}]*\.finding[^{}]*)\{([^{}]*)\}/g)];
    assert.ok(rules.length > 3);
    for (const [, selector, body] of rules) {
      assert.doesNotMatch(body, /display:\s*inline/, selector);
      assert.doesNotMatch(selector, /::after/);
    }
  }
});
