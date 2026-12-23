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

function parseMarkdown(input: string): FormattedTelegramMessage {
  const lines = input.split("\n");
  const state: ParseState = { out: "", entities: [] };
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const openMatch = FENCE_OPEN_RE.exec(line);
    if (openMatch) {
      let closeIdx = -1;
      for (let j = i + 1; j < lines.length; j += 1) {
        if (FENCE_CLOSE_RE.test(lines[j])) {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx !== -1) {
        const language = openMatch[1] || undefined;
        const codeText = lines.slice(i + 1, closeIdx).join("\n");
        const offset = state.out.length;
        state.out += codeText;
        if (codeText.length > 0) {
          const entity: TelegramMessageEntity = { type: "pre", offset, length: codeText.length };
          if (language) entity.language = language;
          state.entities.push(entity);
        }
        if (closeIdx < lines.length - 1) state.out += "\n";
        i = closeIdx + 1;
        continue;
      }
    }

    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch) {
      const content = headingMatch[1];
      const trailingCr = content.endsWith("\r") ? "\r" : "";
      const body = trailingCr ? content.slice(0, -1) : content;
      const offset = state.out.length;
      const beforeCount = state.entities.length;
      parseInline(body, state, true);
      const end = state.out.length;
      if (end > offset) {
        const nested = state.entities.slice(beforeCount);
        emitBoldExcludingCode(offset, end, nested, state.entities);
        state.entities.sort((a, b) => a.offset - b.offset);
      }
      state.out += trailingCr;
    } else {
      parseInline(line, state, false);
    }

    if (i < lines.length - 1) state.out += "\n";
    i += 1;
  }

  return { text: state.out, entities: state.entities };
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
