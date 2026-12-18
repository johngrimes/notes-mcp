/**
 * Turning a tool's `path` argument into one visible file: a vault path
 * (".md" optional for notes) or, like an Obsidian wikilink, a bare note
 * name or attachment file name found anywhere in the vault.
 */
import { vaultFailure } from "./errors";
import { ATTACHMENT_KINDS, findFile, NOTE_KINDS, walkVault } from "./files";
import type { FileInfo } from "./files";
import { baseName, fileKind, noteTitle, parseVaultPath } from "./paths";
import type { FileKind } from "./paths";

/** Most candidate paths listed when a bare name is ambiguous. */
const MAX_CANDIDATES = 20;

/**
 * Pick the one path whose key matches a name case-insensitively,
 * preferring a single exact-case match among several.
 *
 * @param paths - candidate vault paths
 * @param name - the wanted name
 * @param keyOf - the comparable name of a path (e.g. its title)
 * @returns the chosen path, or null when none matches
 * @throws a vault failure listing up to 20 candidates when ambiguous
 */
export function pickByName(
  paths: readonly string[],
  name: string,
  keyOf: (path: string) => string,
): string | null {
  const lower = name.toLowerCase();
  const matches = paths.filter((p) => keyOf(p).toLowerCase() === lower);
  if (matches.length <= 1) return matches[0] ?? null;
  const exact = matches.filter((p) => keyOf(p) === name);
  if (exact.length === 1) return exact[0] ?? null;
  const listed = [...matches].sort().slice(0, MAX_CANDIDATES);
  const more = matches.length > listed.length ? ", …" : "";
  throw vaultFailure(
    `"${name}" matches ${matches.length} files; pass the full path of one of them: ${listed.join(", ")}${more}`,
  );
}

/** Look up a bare name among every visible file of one kind. */
async function findByName(
  vaultRoot: string,
  name: string,
  kinds: ReadonlySet<FileKind>,
  keyOf: (path: string) => string,
): Promise<FileInfo | null> {
  const entries = await walkVault(vaultRoot, "", kinds);
  const picked = pickByName(
    entries.map((e) => e.path),
    name,
    keyOf,
  );
  const entry = entries.find((e) => e.path === picked);
  if (entry === undefined) return null;
  return {
    path: entry.path,
    real: entry.real,
    size: entry.size,
    mtimeMs: entry.mtimeMs,
  };
}

/**
 * Resolve a note argument: a vault path with or without ".md", or a bare
 * note name matched against every note's title.
 *
 * @param vaultRoot - the vault root
 * @param raw - the argument value
 * @returns the note
 * @throws a vault failure for invalid paths, attachments, ambiguous names
 *   or "Note not found: <raw>"
 */
export async function resolveNote(
  vaultRoot: string,
  raw: unknown,
): Promise<FileInfo> {
  const given = parseVaultPath(raw, "path", false);
  const path = parseVaultPath(
    /\.md$/i.test(given) ? given : `${given}.md`,
    "path",
    false,
  );
  const direct = await findFile(vaultRoot, path, "note");
  if (direct !== null) return direct;
  const kind = fileKind(given);
  if (kind === "image" || kind === "pdf") {
    throw vaultFailure(
      `"${given}" is not a note (notes end in .md); use read_attachment for images and PDFs`,
    );
  }
  if (!given.includes("/")) {
    const byName = await findByName(
      vaultRoot,
      noteTitle(path),
      NOTE_KINDS,
      noteTitle,
    );
    if (byName !== null) return byName;
  }
  throw vaultFailure(`Note not found: ${given}`);
}

/**
 * Resolve an attachment argument: a vault path, or a bare file name
 * (e.g. "diagram.png", as in `![[diagram.png]]`) matched against every
 * attachment's file name.
 *
 * @param vaultRoot - the vault root
 * @param raw - the argument value
 * @returns the attachment and its kind
 * @throws a vault failure for invalid paths, notes, ambiguous names or
 *   "Attachment not found: <raw>"
 */
export async function resolveAttachment(
  vaultRoot: string,
  raw: unknown,
): Promise<{ info: FileInfo; kind: "image" | "pdf" }> {
  const path = parseVaultPath(raw, "path", false);
  const kind = fileKind(path);
  if (kind === "note") {
    throw vaultFailure(`"${path}" is a note; use read_note to read it`);
  }
  if (kind === null) {
    throw vaultFailure(
      `Attachment not found: ${path} (only PNG, JPEG, GIF and WebP images and PDFs can be read)`,
    );
  }
  const direct = await findFile(vaultRoot, path, kind);
  if (direct !== null) return { info: direct, kind };
  if (!path.includes("/")) {
    const byName = await findByName(
      vaultRoot,
      path,
      ATTACHMENT_KINDS,
      baseName,
    );
    const found = byName === null ? null : fileKind(byName.path);
    if (byName !== null && (found === "image" || found === "pdf")) {
      return { info: byName, kind: found };
    }
  }
  throw vaultFailure(`Attachment not found: ${path}`);
}
