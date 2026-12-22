import type { TestContext } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function sampleBook(t: TestContext) {
  const cwd = process.cwd();
  const root = mkdtempSync(join(tmpdir(), "words-book-"));
  t.after(() => {
    process.chdir(cwd);
    rmSync(root, {recursive:true, force:true});
  });
  process.chdir(root);
  mkdirSync("context/apps/words", {recursive:true});
  writeFileSync("context/apps/words/words.txt", "apple: 苹果\nwalk: 走\n");
}
