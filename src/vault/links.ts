/**
 * Links between notes, for backlinks: Obsidian wikilinks (`[[X]]`,
 * `[[X|alias]]`, `[[X#heading]]`, `[[X^block]]`, `![[X]]`) and markdown
 * links (`[text](X.md)`, URL-encoded, relative to the linking note).
 */
import { readFile } from "node:fs/promises";
import { errorCode } from "./errors";
import { FS_CONCURRENCY, mapLimit, NOTE_KINDS, walkVault } from "./files";
import { baseName, noteTitle, parentOf } from "./paths";
import { MAX_SCAN_BYTES, SNIPPET_CHARS } from "./search";
import { decodeLossy, snippetAround } from "./text";

/** One link found in a note. */
export interface NoteLink {
  kind: "wiki" | "markdown";
  /** The linked path or name, without alias, heading or block reference. */
  target: string;
  /** Zero-based line number. */
  line: number;
  /** Where the link starts in its line. */
  column: number;
}

/** Wikilinks and embeds; group 1 is everything inside the brackets. */
const WIKILINK = /!?\[\[([^\]\n]*)\]\]/g;

/** Markdown links and images; group 1 is the destination. */
const MARKDOWN_LINK =
  /!?\[[^\]\n]*\]\((<[^>\n]+>|[^)\s]+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\)/g;

/** A URL scheme ("https:", "mailto:", "obsidian:"). */
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** Decode %-escapes, keeping the text as-is when malformed. */
function decodeUrlPath(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Every link in a note's text, in order.
 *
 * @param content - the note's text
 * @returns the links
 */
export function extractLinks(content: string): NoteLink[] {
  const links: NoteLink[] = [];
  content.split(/\r?\n/).forEach((text, line) => {
    for (const match of text.matchAll(WIKILINK)) {
      const inner = (match[1] ?? "").split("|")[0] ?? "";
      const target = inner.replace(/\\$/, "").split(/[#^]/)[0]?.trim() ?? "";
      if (target !== "") {
        links.push({ kind: "wiki", target, line, column: match.index });
      }
    }
    for (const match of text.matchAll(MARKDOWN_LINK)) {
      const destination = (match[1] ?? "").replace(/^<|>$/g, "");
      if (URL_SCHEME.test(destination)) continue;
      const target = decodeUrlPath(destination.split("#")[0] ?? "").trim();
      if (target !== "") {
        links.push({ kind: "markdown", target, line, column: match.index });
      }
    }
  });
  return links;
}

/** A path's comparison key: lowercased, without a trailing ".md". */
function linkKey(path: string): string {
  return path.toLowerCase().replace(/\.md$/, "");
}

/**
 * Resolve a relative path against a folder, or null when it climbs
 * above the vault root.
 */
function resolveRelative(folder: string, relative: string): string | null {
  const parts = folder === "" ? [] : folder.split("/");
  for (const segment of relative.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return parts.join("/");
}

/**
 * Whether a link in `sourcePath` points at the note `targetPath`: its
 * target equals the note's vault path (case-insensitive, ".md"
 * optional; markdown links resolved from the source's folder), or its
 * file name when that name is unique among notes or the source sits in
 * the same folder.
 *
 * @param link - the link's kind and target
 * @param sourcePath - vault path of the linking note
 * @param targetPath - vault path of the linked-to note
 * @param options - whether the target's file name is unique in the vault
 * @returns true when the link points at the target
 */
export function linkTargets(
  link: Pick<NoteLink, "kind" | "target">,
  sourcePath: string,
  targetPath: string,
  options: { basenameUnique: boolean },
): boolean {
  const targetKey = linkKey(targetPath);
  const nameMatches = (key: string): boolean =>
    !key.includes("/") &&
    key === linkKey(baseName(targetPath)) &&
    (options.basenameUnique ||
      parentOf(sourcePath).toLowerCase() ===
        parentOf(targetPath).toLowerCase());
  if (link.target.startsWith("/")) {
    return linkKey(link.target.slice(1)) === targetKey;
  }
  const key = linkKey(link.target);
  if (key === targetKey || nameMatches(key)) return true;
  if (link.kind === "wiki") return false;
  const resolved = resolveRelative(parentOf(sourcePath), link.target);
  return resolved !== null && linkKey(resolved) === targetKey;
}

/** One note linking to the target. */
export interface Backlink {
  path: string;
  title: string;
  /** Links from this note to the target. */
  count: number;
  /** Up to three trimmed lines containing such a link. */
  snippets: string[];
}

/**
 * Every note linking to a note, most links first.
 *
 * @param vaultRoot - the vault root
 * @param targetPath - vault path of the linked-to note
 * @returns the linking notes (never the target itself)
 */
export async function findBacklinks(
  vaultRoot: string,
  targetPath: string,
): Promise<Backlink[]> {
  const notes = await walkVault(vaultRoot, "", NOTE_KINDS);
  const targetName = linkKey(baseName(targetPath));
  const basenameUnique =
    notes.filter((n) => linkKey(baseName(n.path)) === targetName).length <= 1;
  const sources = notes.filter(
    (n) => n.path !== targetPath && n.size <= MAX_SCAN_BYTES,
  );
  const found = await mapLimit(sources, FS_CONCURRENCY, async (note) => {
    let content: string;
    try {
      content = decodeLossy(await readFile(note.real));
    } catch (error) {
      if (errorCode(error) === "ENOENT") return null;
      throw error;
    }
    const links = extractLinks(content).filter((link) =>
      linkTargets(link, note.path, targetPath, { basenameUnique }),
    );
    if (links.length === 0) return null;
    const lines = content.split(/\r?\n/);
    const snippetLines = new Set<number>();
    const snippets: string[] = [];
    for (const link of links) {
      if (snippets.length === 3) break;
      if (snippetLines.has(link.line)) continue;
      snippetLines.add(link.line);
      snippets.push(
        snippetAround(lines[link.line] ?? "", link.column, SNIPPET_CHARS),
      );
    }
    return {
      path: note.path,
      title: noteTitle(note.path),
      count: links.length,
      snippets,
    };
  });
  return found
    .filter((b) => b !== null)
    .sort((a, b) => b.count - a.count || (a.path < b.path ? -1 : 1));
}
