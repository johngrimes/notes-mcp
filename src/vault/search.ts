/**
 * Full-vault search without an index (constitution II): every visible
 * note in scope is read per query, with bounded concurrency, and matched
 * against whitespace-separated terms and "quoted phrases".
 */
import { readFile } from "node:fs/promises";
import { errorCode } from "./errors";
import { FS_CONCURRENCY, mapLimit, NOTE_KINDS, walkVault } from "./files";
import { noteTitle } from "./paths";
import { hasTag, noteTags } from "./tags";
import { decodeLossy, snippetAround } from "./text";

/** Notes larger than this are skipped by scans, in bytes (2 MiB). */
export const MAX_SCAN_BYTES = 2 * 1024 * 1024;

/** Most snippet lines per result. */
const MAX_SNIPPETS = 3;

/** Longest snippet line, in characters. */
export const SNIPPET_CHARS = 240;

/**
 * Split a query into lowercased terms and phrases: double quotes group
 * words into a phrase (an unclosed quote runs to the end), everything
 * else splits on whitespace. Empty phrases and repeats are dropped.
 *
 * @param query - the query text
 * @returns the distinct terms, in order
 */
export function parseQuery(query: string): string[] {
  const terms: string[] = [];
  for (const match of query.matchAll(/"([^"]*)(?:"|$)|([^\s"]+)/g)) {
    const term = (match[1] ?? match[2] ?? "")
      .trim()
      .replace(/\s+/g, " ")
      .toLowerCase();
    if (term !== "" && !terms.includes(term)) terms.push(term);
  }
  return terms;
}

/** How a note matched a query. */
export interface NoteScore {
  /** How many terms occur in the note's path (which includes its title). */
  pathTerms: number;
  /** Total occurrences of all terms in the content. */
  hits: number;
  /** Up to three trimmed lines containing a term. */
  snippets: string[];
}

/** Non-overlapping occurrences of `needle` in `haystack`. */
function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  for (
    let at = haystack.indexOf(needle);
    at >= 0;
    at = haystack.indexOf(needle, at + needle.length)
  ) {
    count++;
  }
  return count;
}

/**
 * Match a note against query terms: every term must occur in its path
 * or content (case-insensitively).
 *
 * @param path - the note's vault path
 * @param content - the note's text
 * @param terms - terms from {@link parseQuery}
 * @returns the score, or null when the note does not match
 */
export function scoreNote(
  path: string,
  content: string,
  terms: readonly string[],
): NoteScore | null {
  const lowerPath = path.toLowerCase();
  const lowerContent = content.toLowerCase();
  let pathTerms = 0;
  let hits = 0;
  for (const term of terms) {
    const inPath = lowerPath.includes(term);
    const count = countOccurrences(lowerContent, term);
    if (!inPath && count === 0) return null;
    if (inPath) pathTerms++;
    hits += count;
  }
  const snippets: string[] = [];
  if (hits > 0) {
    for (const line of content.split(/\r?\n/)) {
      const lowerLine = line.toLowerCase();
      const first = Math.min(
        ...terms.map((t) => {
          const at = lowerLine.indexOf(t);
          return at < 0 ? Infinity : at;
        }),
      );
      if (first === Infinity) continue;
      snippets.push(snippetAround(line, first, SNIPPET_CHARS));
      if (snippets.length === MAX_SNIPPETS) break;
    }
  }
  return { pathTerms, hits, snippets };
}

/** What to search for. */
export interface SearchRequest {
  /** Terms from {@link parseQuery}; empty only with a tag. */
  terms: readonly string[];
  /** Folder subtree to search ("" for the whole vault). */
  folder: string;
  /** Tag the notes must carry, or null. */
  tag: string | null;
  /** Most results to return. */
  limit: number;
}

/** One search hit. */
export interface SearchResult {
  path: string;
  title: string;
  modified: string;
  hits: number;
  snippets: string[];
}

/** The outcome of a search. */
export interface SearchOutcome {
  results: SearchResult[];
  /** Notes read and matched. */
  scanned: number;
  /** Whether more notes matched than were returned. */
  truncated: boolean;
}

/**
 * Search every visible note (up to {@link MAX_SCAN_BYTES}) in scope.
 * Ranking: more terms in the path first, then more hits, then newest.
 *
 * @param vaultRoot - the vault root
 * @param request - terms, folder, tag and limit
 * @returns the ranked results
 * @throws a vault failure when the folder does not exist
 */
export async function searchNotes(
  vaultRoot: string,
  request: SearchRequest,
): Promise<SearchOutcome> {
  const { terms, folder, tag, limit } = request;
  const notes = (await walkVault(vaultRoot, folder, NOTE_KINDS)).filter(
    (n) => n.size <= MAX_SCAN_BYTES,
  );
  let scanned = 0;
  const scored = await mapLimit(notes, FS_CONCURRENCY, async (note) => {
    let bytes: Uint8Array;
    try {
      bytes = await readFile(note.real);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return null;
      throw error;
    }
    scanned++;
    const content = decodeLossy(bytes);
    if (tag !== null && !hasTag(noteTags(content), tag)) return null;
    const score =
      terms.length === 0
        ? { pathTerms: 0, hits: 0, snippets: [] }
        : scoreNote(note.path, content, terms);
    return score === null ? null : { note, score };
  });
  const matches = scored
    .filter((m) => m !== null)
    .sort(
      (a, b) =>
        b.score.pathTerms - a.score.pathTerms ||
        b.score.hits - a.score.hits ||
        b.note.mtimeMs - a.note.mtimeMs ||
        (a.note.path < b.note.path ? -1 : 1),
    );
  return {
    results: matches.slice(0, limit).map(({ note, score }) => ({
      path: note.path,
      title: noteTitle(note.path),
      modified: new Date(note.mtimeMs).toISOString(),
      hits: score.hits,
      snippets: score.snippets,
    })),
    scanned,
    truncated: matches.length > limit,
  };
}
