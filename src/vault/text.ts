/**
 * Text helpers shared by the read and search tools: character paging that
 * never splits a surrogate pair, snippet windows and UTF-8 decoding.
 */

/** One page of a longer text. */
export interface TextPage {
  /** The page's characters. */
  content: string;
  /** Where the next page starts, or null when this page reaches the end. */
  nextOffset: number | null;
}

/** Whether a UTF-16 code unit is the first half of a surrogate pair. */
function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * Cut one page of at most `limit` characters from `offset`. A page never
 * ends between the halves of a surrogate pair: it ends one character
 * early instead, or one late when the pair is all the page holds.
 *
 * @param text - the whole text
 * @param offset - start offset, at most the text's length
 * @param limit - maximum page length in UTF-16 code units (at least 1)
 * @returns the page and the next page's offset
 */
export function pageText(
  text: string,
  offset: number,
  limit: number,
): TextPage {
  const total = text.length;
  let end = Math.min(offset + limit, total);
  if (end < total && isHighSurrogate(text.charCodeAt(end - 1))) {
    end += end - 1 > offset ? -1 : 1;
  }
  return {
    content: text.slice(offset, end),
    nextOffset: end >= total ? null : end,
  };
}

/**
 * A line trimmed to at most `max` characters, windowed around a match
 * when the line is longer ("…" marks cut ends).
 *
 * @param line - the whole line
 * @param index - where the match starts in `line`
 * @param max - maximum snippet length
 * @returns the snippet
 */
export function snippetAround(
  line: string,
  index: number,
  max: number,
): string {
  const trimmed = line.trim();
  if (trimmed.length <= max) return trimmed;
  const room = max - 2;
  let start = Math.max(
    0,
    Math.min(index - Math.floor(room / 3), line.length - room),
  );
  if (start > 0 && isHighSurrogate(line.charCodeAt(start - 1))) start -= 1;
  let end = Math.min(line.length, start + room);
  if (end < line.length && isHighSurrogate(line.charCodeAt(end - 1))) end -= 1;
  const prefix = start > 0 ? "…" : "";
  const suffix = end < line.length ? "…" : "";
  return `${prefix}${line.slice(start, end).trim()}${suffix}`;
}

/** Lossy UTF-8 decoder keeping a leading byte-order mark. */
const LOSSY_DECODER = new TextDecoder("utf-8", { ignoreBOM: true });

/** Strict UTF-8 decoder keeping a leading byte-order mark. */
const STRICT_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

/**
 * Decode bytes as UTF-8, replacing invalid sequences with U+FFFD.
 *
 * @param bytes - file contents
 * @returns the text
 */
export function decodeLossy(bytes: Uint8Array): string {
  return LOSSY_DECODER.decode(bytes);
}

/**
 * Decode bytes as UTF-8 only when they are valid, so that re-encoding
 * the text reproduces the bytes exactly.
 *
 * @param bytes - file contents
 * @returns the text, or null when the bytes are not valid UTF-8
 */
export function decodeStrict(bytes: Uint8Array): string | null {
  try {
    return STRICT_DECODER.decode(bytes);
  } catch {
    return null;
  }
}
