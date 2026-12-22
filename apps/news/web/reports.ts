export { readReports } from "../database/publication.ts";
import type { Source } from "../types.ts";
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderIndex } from "./report-index.ts";
import { parseReport, renderReport } from "./report-page.ts";
import { audioFor } from "./tts.ts";

export type Report = {
  id: number;
  job: number;
  topic: string;
  question: string | null;
  previous: number | null;
  source: string;
  at: number;
  body: string;
  summary: string;
  citations: Source[];
};

function writePage(path: string, html: string) {
  const tmp = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, html, { flag: "wx", mode: 0o600 });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function buildReports(
  dir: string,
  reports: Report[],
  narration?: (report: Report, hasAudio: boolean) => { voice?: string; pending?: boolean },
) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const sorted = reports.map((report) => {
    const parsed = parseReport(report);
    return { ...report, title: parsed.title, parsed };
  });
  const entries = sorted.map(({ parsed, ...report }, i) => {
    const audio = audioFor(dir, report.id, parsed.blocks);
    const state = narration?.(report, !!audio);
    const html = renderReport(report, parsed, {
      newer: sorted[i - 1],
      older: sorted[i + 1],
      audio,
      ...state,
    });
    writePage(join(dir, `${report.id}.html`), html);
    const { headline, excerpt, sinceLast, links } = parsed;
    return { ...report, headline, excerpt, sinceLast, links, audio: audio?.src, pending: state?.pending };
  });
  writePage(join(dir, "index.html"), renderIndex(entries));
  return entries.map(({ id, audio, pending }, i) => ({
    id,
    audio,
    pending,
    blocks: sorted[i].parsed.blocks,
  }));
}
