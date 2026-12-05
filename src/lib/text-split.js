/**
 * Split outbound text into WeChat-sized messages.
 *
 * sendmessage takes at most 4000 characters per text item (docs/WECHAT-API.md),
 * so a longer reply goes out as several messages. Each cut is made at the most
 * natural boundary that still fills the chunk to at least 30% of the limit: a
 * blank line, then a line break, then the end of a sentence (。！？； or
 * . ! ? ; before a space), then a space. Text with none of these is cut at the
 * limit, but never between the two halves of a surrogate pair, which would
 * turn an emoji into two broken characters. Whitespace at a cut is dropped.
 *
 * Boundaries inside a fenced code block (``` or ~~~) are used only when there
 * is none outside one, so a block that fits is kept whole. A longer block is
 * cut at a line break inside it, closed at the end of the chunk and reopened
 * with the same fence line at the start of the next, so every chunk renders
 * on its own.
 *
 * Lengths are counted in UTF-16 code units (String#length).
 */

/** Longest text item sendmessage accepts. */
export const TEXT_CHUNK_MAX_LENGTH = 4000;

/** A boundary closer to the start of the chunk than this share is not used. */
const MIN_FILL = 0.3;

/** Smallest limit accepted: below it a cut could fail to move forward. */
const MIN_MAX_LENGTH = 16;

/**
 * Boundaries in order of preference. `end(match)` is where the chunk stops;
 * the next chunk starts after the whole match.
 */
const BOUNDARIES = [
  // Blank line(s).
  { pattern: /\n(?:[ \t]*\n)+/g, end: (m) => m.index },
  // Line break.
  { pattern: /\n/g, end: (m) => m.index },
  // End of a sentence: the punctuation (and closing quotes) stay in the chunk.
  {
    pattern: /([。！？；]+[”’」』）]*|[.!?;]+["')\]]*(?=[ \t]))[ \t]*/g,
    end: (m) => m.index + m[1].length,
  },
  // Space.
  { pattern: /[ \t]+/g, end: (m) => m.index },
];

const LINE_BREAK = BOUNDARIES[1];

/** Opening or closing fence line of a fenced code block (CommonMark). */
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/**
 * Last boundary of one kind whose chunk end lies in [min, max] and passes
 * `accept`.
 * @returns {{ end: number, start: number } | null}
 */
function lastBoundary(text, { pattern, end: endOf }, min, max, accept = () => true) {
  pattern.lastIndex = 0;
  let found = null;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    const end = endOf(match);
    if (end > max) break;
    if (end >= min && accept(end)) found = { end, start: match.index + match[0].length };
  }
  return found;
}

/** Cut at `max`, or one earlier if that would split a surrogate pair. */
function hardCut(text, max) {
  const code = text.charCodeAt(max - 1);
  const end = code >= 0xd800 && code <= 0xdbff ? max - 1 : max;
  return { end, start: end };
}

/**
 * Fenced code blocks whose opening fence line starts at or before `max`.
 * `index` is where that line starts, `line` is the line and `marker` its run
 * of backticks or tildes. `close` and `closeEnd` are where the closing fence
 * line starts and ends, or Infinity when it starts after `max` or is missing.
 * A cut at `pos` falls inside a block when `index < pos < closeEnd`.
 * @returns {Array<{ index: number, line: string, marker: string, close: number, closeEnd: number }>}
 */
function codeBlocks(text, max) {
  const blocks = [];
  let open = null;
  let lineStart = 0;
  while (lineStart <= max && lineStart < text.length) {
    let lineEnd = text.indexOf('\n', lineStart);
    if (lineEnd === -1) lineEnd = text.length;
    const line = text.slice(lineStart, lineEnd);
    const match = FENCE_LINE.exec(line);
    if (match) {
      const [, marker, rest] = match;
      if (!open) {
        // The info string of a backtick fence cannot contain a backtick.
        if (!(marker[0] === '`' && rest.includes('`'))) {
          open = { index: lineStart, line, marker, close: Infinity, closeEnd: Infinity };
          blocks.push(open);
        }
      } else if (
        marker[0] === open.marker[0] &&
        marker.length >= open.marker.length &&
        rest.trim() === ''
      ) {
        open.close = lineStart;
        open.closeEnd = lineEnd;
        open = null;
      }
    }
    lineStart = lineEnd + 1;
  }
  return blocks;
}

/**
 * Split `text` into chunks of at most `maxLength` characters.
 * Text that already fits is returned unchanged as the only chunk.
 * @param {string} text
 * @param {number} [maxLength]
 * @returns {string[]}
 */
export function splitText(text, maxLength = TEXT_CHUNK_MAX_LENGTH) {
  if (!Number.isInteger(maxLength) || maxLength < MIN_MAX_LENGTH) {
    throw new RangeError(`maxLength must be an integer of at least ${MIN_MAX_LENGTH}, got ${maxLength}`);
  }
  if (text.length <= maxLength) return [text];

  const min = Math.floor(maxLength * MIN_FILL);
  const chunks = [];
  let remaining = text;

  while (remaining.length > maxLength) {
    const blocks = codeBlocks(remaining, maxLength);
    const blockAt = (pos) => blocks.find((block) => block.index < pos && pos < block.closeEnd);

    let cut = null;
    for (const boundary of BOUNDARIES) {
      cut = lastBoundary(remaining, boundary, min, maxLength, (end) => !blockAt(end));
      if (cut) break;
    }

    let chunk = null;
    let next = null;
    if (!cut) {
      cut = hardCut(remaining, maxLength);
      const block = blockAt(cut.end);
      if (block) {
        // The block is too long to keep whole: cut it at a line break, close
        // it here and reopen it in the next chunk, unless all that is left of
        // it is the closing fence line. An opening fence line too long to
        // leave room for code after it gets the plain cut instead.
        const fence = `\n${block.marker}`;
        const innerMax = maxLength - fence.length;
        const codeStart = block.index + block.line.length + 1;
        if (innerMax - codeStart >= 2) {
          cut = lastBoundary(remaining, LINE_BREAK, Math.max(min, codeStart), innerMax)
            || hardCut(remaining, innerMax);
          chunk = remaining.slice(0, cut.end) + fence;
          next = remaining.slice(cut.start, block.close).trim()
            ? `${block.line}\n${remaining.slice(cut.start)}`
            : remaining.slice(block.closeEnd);
        }
      }
    }

    chunk ??= remaining.slice(0, cut.end).trimEnd();
    next ??= remaining.slice(cut.start);
    if (chunk) chunks.push(chunk);
    remaining = next.replace(/^(?:[ \t]*\n)+/, '');
  }

  if (remaining.trim()) chunks.push(remaining);
  return chunks;
}
