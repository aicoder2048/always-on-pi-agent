export type TelegramMessageEntity = {
  type: "bold" | "code" | "pre" | "text_link";
  offset: number;
  length: number;
  url?: string;
  language?: string;
};

export type FormattedTelegramMessage = {
  text: string;
  entities: TelegramMessageEntity[];
};

const MAX_ENTITY_SAFE_URL = /^https?:\/\//i;
const FENCE_OPEN_RE = /^```([^\s`]*)[ \t]*\r?$/;
const FENCE_CLOSE_RE = /^```[ \t]*\r?$/;
const HEADING_RE = /^#{1,6}[ \t]+(.*)$/;
const LINK_RE = /^\[([^\[\]\r\n]+)\]\(([^()\s\r\n]+)\)/;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function truncateSafe(text: string, maxLength?: number): string {
  if (maxLength === undefined || text.length <= maxLength) return text;
  if (maxLength <= 0) return "";
  let end = maxLength;
  if (end < text.length && isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
    end -= 1;
  }
  return text.slice(0, end);
}

function clampEntities(entities: TelegramMessageEntity[], maxLength: number, text: string): TelegramMessageEntity[] {
  const result: TelegramMessageEntity[] = [];
  for (const entity of entities) {
    if (entity.offset < 0 || entity.offset >= maxLength || entity.length <= 0) continue;
    let end = Math.min(entity.offset + entity.length, maxLength);
    if (end > entity.offset && end < maxLength) {
      if (isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
        end -= 1;
      }
    }
    const length = end - entity.offset;
    if (length <= 0) continue;
    const cleaned: TelegramMessageEntity = {
      type: entity.type,
      offset: entity.offset,
      length,
    };
    if (entity.url !== undefined) cleaned.url = entity.url;
    if (entity.language !== undefined) cleaned.language = entity.language;
    result.push(cleaned);
  }
  return result;
}

function findClosingDoubleStar(line: string, from: number): number {
  let i = from;
  while (i < line.length) {
    if (line[i] === "`") {
      const closeTick = line.indexOf("`", i + 1);
      if (closeTick !== -1) {
        i = closeTick + 1;
        continue;
      }
    }
    if (line[i] === "*" && line[i + 1] === "*") {
      return i;
    }
    i += 1;
  }
  return -1;
}

type ParseState = {
  out: string;
  entities: TelegramMessageEntity[];
};

function emitBoldExcludingCode(
  start: number,
  end: number,
  nested: TelegramMessageEntity[],
  target: TelegramMessageEntity[],
): void {
  const codeSpans = nested.filter((e) => e.type === "code" && e.length > 0);
  if (codeSpans.length === 0) {
    if (end > start) target.push({ type: "bold", offset: start, length: end - start });
    return;
  }
  let cursor = start;
  for (const ce of codeSpans) {
    if (ce.offset > cursor) {
      target.push({ type: "bold", offset: cursor, length: ce.offset - cursor });
    }
    cursor = Math.max(cursor, ce.offset + ce.length);
  }
  if (cursor < end) {
    target.push({ type: "bold", offset: cursor, length: end - cursor });
  }
}

function parseInline(line: string, state: ParseState, suppressBold = false): void {
  let i = 0;
  while (i < line.length) {
    const ch = line[i];

    // Inline code: `...` (content kept verbatim)
    if (ch === "`") {
      const close = line.indexOf("`", i + 1);
      if (close !== -1 && close > i + 1) {
        const content = line.slice(i + 1, close);
        const offset = state.out.length;
        state.out += content;
        state.entities.push({ type: "code", offset, length: content.length });
        i = close + 1;
        continue;
      }
      state.out += ch;
      i += 1;
      continue;
    }

    // Bold: **...** (unpaired or whitespace immediately inside stays literal)
    if (ch === "*" && line[i + 1] === "*") {
      const close = findClosingDoubleStar(line, i + 2);
      if (close !== -1 && close > i + 2) {
        const inner = line.slice(i + 2, close);
        if (!/^\s/.test(inner) && !/\s$/.test(inner)) {
          const offset = state.out.length;
          const beforeCount = state.entities.length;
          parseInline(inner, state, true);
          const end = state.out.length;
          if (!suppressBold && end > offset) {
            const nested = state.entities.slice(beforeCount);
            emitBoldExcludingCode(offset, end, nested, state.entities);
            state.entities.sort((a, b) => a.offset - b.offset);
          }
          i = close + 2;
          continue;
        }
      }
      state.out += "**";
      i += 2;
      continue;
    }

    // Link: [label](url) — allow only http:// and https://
    if (ch === "[") {
      const match = LINK_RE.exec(line.slice(i));
      if (match) {
        const [full, label, url] = match;
        if (MAX_ENTITY_SAFE_URL.test(url)) {
          const offset = state.out.length;
          state.out += label;
          if (label.length > 0) {
            state.entities.push({ type: "text_link", offset, length: label.length, url });
          }
          i += full.length;
          continue;
        }
        state.out += full;
        i += full.length;
        continue;
      }
    }

    state.out += ch;
    i += 1;
  }
}

type Align = "left" | "center" | "right";
type Table = { type: "table"; header: string[]; align: Align[]; rows: string[][] };
type Block =
  | { type: "line"; text: string }
  | { type: "heading"; level: number; text: string }
  | { type: "code"; language?: string; text: string }
  | Table;

/** 按竖线切分一行。`\|` 和行内代码里的竖线算正文。不含竖线时返回 undefined。 */
function splitCells(line: string): string[] | undefined {
  const source = line.trim();
  const cells: string[] = [];
  let cell = "";
  let i = 0;
  while (i < source.length) {
    if (source[i] === "\\" && source[i + 1] === "|") {
      cell += "|";
      i += 2;
      continue;
    }
    const close = source[i] === "`" ? source.indexOf("`", i + 1) : -1;
    if (close !== -1) {
      cell += source.slice(i, close + 1).replaceAll("\\|", "|");
      i = close + 1;
      continue;
    }
    if (source[i] === "|") {
      cells.push(cell);
      cell = "";
    } else cell += source[i];
    i += 1;
  }
  if (!cells.length) return undefined;
  if (source.startsWith("|")) cells.shift();
  if (cell.trim()) cells.push(cell);
  return cells.map((text) => text.trim().replace(/\s*<br\s*\/?>\s*/gi, "；"));
}

/** 从 start 行读一张表。必须有表头和列数相同的分隔行，否则不算表格。 */
function readTable(lines: string[], start: number): { table: Table; next: number } | undefined {
  const header = splitCells(lines[start]);
  const marks = header && splitCells(lines[start + 1] ?? "");
  if (!header?.length || marks?.length !== header.length || !marks.every((mark) => /^:?-+:?$/.test(mark)))
    return undefined;
  const align = marks.map((mark): Align => (!mark.endsWith(":") ? "left" : mark.startsWith(":") ? "center" : "right"));
  const rows: string[][] = [];
  let next = start + 2;
  for (; next < lines.length; next += 1) {
    const cells = splitCells(lines[next]);
    if (!cells) break;
    // 多出来的格子并进最后一列，不丢内容。
    const row = cells.slice(0, header.length - 1);
    row.push(cells.slice(header.length - 1).join(" | "));
    while (row.length < header.length) row.push("");
    rows.push(row);
  }
  return { table: { type: "table", header, align, rows }, next };
}

function splitBlocks(input: string): Block[] {
  const lines = input.split("\n");
  const blocks: Block[] = [];
  // 缩进的或没闭合的代码块仍按普通行输出，但里面的竖线不当表格。
  let looseFence = false;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const open = looseFence ? null : FENCE_OPEN_RE.exec(line);
    if (open) {
      const close = lines.findIndex((text, index) => index > i && FENCE_CLOSE_RE.test(text));
      if (close !== -1) {
        blocks.push({ type: "code", language: open[1] || undefined, text: lines.slice(i + 1, close).join("\n") });
        i = close + 1;
        continue;
      }
    }
    if (/^\s*(```|~~~)/.test(line)) looseFence = !looseFence;
    const found = looseFence ? undefined : readTable(lines, i);
    if (found) {
      blocks.push(found.table);
      i = found.next;
      continue;
    }
    const heading = HEADING_RE.exec(line);
    blocks.push(
      heading
        ? { type: "heading", level: line.search(/[^#]/), text: heading[1] }
        : { type: "line", text: line },
    );
    i += 1;
  }
  return blocks;
}

/** 整段加粗，其中的行内代码除外，避免 entity 重叠。 */
function parseBold(text: string, state: ParseState): void {
  const offset = state.out.length;
  const before = state.entities.length;
  parseInline(text, state, true);
  if (state.out.length === offset) return;
  emitBoldExcludingCode(offset, state.out.length, state.entities.slice(before), state.entities);
  state.entities.sort((a, b) => a.offset - b.offset);
}

/** 表格写成列表。两列时每行一条「甲：乙」，更多列时首列作小标题，其余列各占一行。 */
function writeTableAsList({ header, rows }: Table, state: ParseState): void {
  const line = () => {
    if (state.out && !state.out.endsWith("\n")) state.out += "\n";
  };
  if (header.length <= 2 || !rows.length) parseBold(header.filter(Boolean).join("："), state);
  for (const row of rows) {
    line();
    state.out += "• ";
    if (header.length <= 2) {
      parseInline(row.filter(Boolean).join("："), state);
      continue;
    }
    parseBold(row[0], state);
    for (let column = 1; column < row.length; column += 1) {
      if (!row[column]) continue;
      line();
      state.out += "  ";
      if (header[column]) parseInline(`${header[column]}：`, state);
      parseInline(row[column], state);
    }
  }
}

function parseMarkdown(input: string): FormattedTelegramMessage {
  const state: ParseState = { out: "", entities: [] };
  splitBlocks(input).forEach((block, index) => {
    if (index) state.out += "\n";
    if (block.type === "table") writeTableAsList(block, state);
    else if (block.type === "heading") {
      parseBold(block.text.replace(/\r$/, ""), state);
      if (block.text.endsWith("\r")) state.out += "\r";
    } else if (block.type === "code") {
      const offset = state.out.length;
      state.out += block.text;
      if (block.text) {
        const entity: TelegramMessageEntity = { type: "pre", offset, length: block.text.length };
        if (block.language) entity.language = block.language;
        state.entities.push(entity);
      }
    } else parseInline(block.text, state);
  });
  return { text: state.out, entities: state.entities };
}

export type RichText =
  | string
  | RichText[]
  | { type: "bold" | "code"; text: RichText }
  | { type: "url"; text: RichText; url: string };
export type RichCell = { text?: RichText; is_header?: true; align: Align; valign: "top" };
export type RichBlock =
  | { type: "paragraph"; text: RichText }
  | { type: "heading"; text: RichText; size: number }
  | { type: "pre"; text: string; language?: string }
  | { type: "table"; cells: RichCell[][]; is_bordered: true };

/** 把一行 Markdown 转成 Telegram 的 RichText，识别的语法和 entities 版相同。 */
function richText(line: string): RichText {
  const state: ParseState = { out: "", entities: [] };
  parseInline(line, state);
  const { out, entities } = state;
  const cuts = [...new Set([0, out.length, ...entities.flatMap((e) => [e.offset, e.offset + e.length])])].sort(
    (a, b) => a - b,
  );
  const parts = cuts.slice(1).map((end, index): RichText => {
    const start = cuts[index];
    let part: RichText = out.slice(start, end);
    for (const e of entities) {
      if (e.offset > start || e.offset + e.length < end) continue;
      if (e.type === "text_link") part = { type: "url", text: part, url: e.url! };
      else if (e.type !== "pre") part = { type: e.type, text: part };
    }
    return part;
  });
  return parts.length === 1 ? parts[0] : parts;
}

// Telegram 的上限是 32768 字、500 块（表格每行算一块）和 20 列。前两项留出余量给来源、重发标记。
const RICH_MAX_TEXT = 32_000;
const RICH_MAX_BLOCKS = 490;
const RICH_MAX_COLUMNS = 20;

/**
 * 有表格时返回原生富消息的内容块。没有表格或超过上限时返回 undefined，改发列表。
 * 只生成段落、标题、代码块和表格。不要改用 markdown 或 html 字段，它们会解析正文里的图片和按钮。
 */
export function formatTelegramRich(input: string): RichBlock[] | undefined {
  try {
    return buildRich(input);
  } catch {
    return undefined;
  }
}

function buildRich(input: string): RichBlock[] | undefined {
  if (input.length > RICH_MAX_TEXT) return undefined;
  const parsed = splitBlocks(input);
  const tables = parsed.filter((block) => block.type === "table");
  if (!tables.length || tables.some(({ header }) => header.length > RICH_MAX_COLUMNS)) return undefined;
  const blocks: RichBlock[] = [];
  // 相邻段落在 Telegram 里紧挨着显示，原文的空行要写成上一段末尾的换行。
  let paragraph = "";
  let blank = false;
  for (const block of parsed) {
    if (block.type === "table") {
      const row = (cells: string[], header: boolean) =>
        cells.map(
          (cell, column): RichCell => ({
            ...(cell ? { text: richText(cell) } : {}),
            ...(header ? { is_header: true as const } : {}),
            align: block.align[column],
            valign: "top",
          }),
        );
      blocks.push({
        type: "table",
        cells: [row(block.header, true), ...block.rows.map((cells) => row(cells, false))],
        is_bordered: true,
      });
      continue;
    }
    if (!block.text.trim()) {
      blank = true;
      continue;
    }
    if (block.type === "code")
      blocks.push({ type: "pre", text: block.text, ...(block.language ? { language: block.language } : {}) });
    else if (block.type === "heading")
      blocks.push({ type: "heading", text: richText(block.text.trim()), size: block.level });
    else {
      const previous = blocks.at(-1);
      if (blank && previous?.type === "paragraph") previous.text = richText(`${paragraph}\n`);
      paragraph = block.text.trimEnd();
      blocks.push({ type: "paragraph", text: richText(paragraph) });
    }
    blank = false;
  }
  const count = blocks.length + tables.reduce((sum, { rows }) => sum + rows.length + 1, 0);
  return count > RICH_MAX_BLOCKS ? undefined : blocks;
}

export function formatTelegramMarkdown(input: string, maxLength?: number): FormattedTelegramMessage {
  try {
    const parsed = parseMarkdown(input);
    if (!parsed.text.trim()) {
      return {
        text: truncateSafe(input, maxLength),
        entities: [],
      };
    }
    if (maxLength !== undefined && parsed.text.length > maxLength) {
      const text = truncateSafe(parsed.text, maxLength);
      if (!text.trim()) {
        return {
          text: truncateSafe(input, maxLength),
          entities: [],
        };
      }
      return {
        text,
        entities: clampEntities(parsed.entities, text.length, text),
      };
    }
    return parsed;
  } catch {
    return {
      text: truncateSafe(input, maxLength),
      entities: [],
    };
  }
}
