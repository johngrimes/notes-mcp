/**
 * Reading the vault: folder listings, whole-tree walks and per-file
 * lookups. Walks never follow symlinks and skip hidden (dot) entries and
 * invisible file types entirely, so what they return is always inside
 * the vault.
 */
import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { errorCode, vaultFailure } from "./errors";
import { containedPath, fileKind, joinVaultPath } from "./paths";
import type { FileKind } from "./paths";

/** How many filesystem operations a walk or scan runs at once. */
export const FS_CONCURRENCY = 32;

/** Walk filter for notes only. */
export const NOTE_KINDS: ReadonlySet<FileKind> = new Set(["note"]);

/** Walk filter for attachments (images and PDFs). */
export const ATTACHMENT_KINDS: ReadonlySet<FileKind> = new Set([
  "image",
  "pdf",
]);

/** A visible file found by {@link walkVault}. */
export interface VaultEntry {
  /** Vault-relative path. */
  path: string;
  /** Absolute path on disk (inside the vault's real root). */
  real: string;
  kind: FileKind;
  size: number;
  mtimeMs: number;
}

/** A visible file looked up by path. */
export interface FileInfo {
  /** Vault-relative path, as asked for. */
  path: string;
  /** Absolute real path on disk (inside the vault). */
  real: string;
  size: number;
  mtimeMs: number;
}

/** One folder's direct contents, as returned by `list_folder`. */
export interface FolderListing {
  folders: { name: string; path: string }[];
  notes: { name: string; path: string; size: number; modified: string }[];
  attachments: {
    name: string;
    path: string;
    type: "image" | "pdf";
    size: number;
    modified: string;
  }[];
  /** Whether entries beyond the limit were left out. */
  truncated: boolean;
}

/**
 * Map over items with at most `limit` calls in flight, keeping order.
 *
 * @param items - the inputs
 * @param limit - maximum concurrency (at least 1)
 * @param fn - the async mapper
 * @returns the outputs, in input order
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index] as T);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  return results;
}

/**
 * SHA-256 of bytes, as lowercase hex (the hash tools hand out and check).
 *
 * @param bytes - file contents
 * @returns the hex digest
 */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Compare names case-insensitively without locale rules, breaking ties
 * by exact code units so the order is total.
 *
 * @param a - first name
 * @param b - second name
 * @returns negative, zero or positive
 */
export function compareNames(a: string, b: string): number {
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  if (la !== lb) return la < lb ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The real path of an existing folder inside the vault.
 *
 * @param vaultRoot - the vault root
 * @param folder - a validated folder path ("" for the root)
 * @returns the folder's real path
 * @throws a vault failure "Folder not found: <folder>" when it is missing
 */
export async function requireFolder(
  vaultRoot: string,
  folder: string,
): Promise<string> {
  const found = await containedPath(vaultRoot, folder);
  if (found === null || !(await stat(found.real)).isDirectory()) {
    throw vaultFailure(`Folder not found: ${folder}`);
  }
  return found.real;
}

/** Whether a directory entry is one tools may ever see (or descend into). */
function isVisibleEntry(entry: Dirent): boolean {
  if (entry.name.startsWith(".") || entry.isSymbolicLink()) return false;
  return (
    entry.isDirectory() || (entry.isFile() && fileKind(entry.name) !== null)
  );
}

/** List a directory, treating one deleted mid-walk as empty. */
async function readDirEntries(dir: string): Promise<Dirent[]> {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  }
}

/** `stat` that reports a file deleted meanwhile as null. */
async function statOrNull(
  path: string,
): Promise<{ size: number; mtimeMs: number } | null> {
  try {
    return await stat(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
}

/**
 * Every visible file of the given kinds in a folder's subtree.
 *
 * @param vaultRoot - the vault root
 * @param folder - a validated folder path ("" for the whole vault)
 * @param kinds - which file kinds to return
 * @returns the files, in no particular order
 * @throws a vault failure when the folder does not exist
 */
export async function walkVault(
  vaultRoot: string,
  folder: string,
  kinds: ReadonlySet<FileKind>,
): Promise<VaultEntry[]> {
  const start = await requireFolder(vaultRoot, folder);
  const found: { path: string; real: string; kind: FileKind }[] = [];
  let level = [{ path: folder, real: start }];
  while (level.length > 0) {
    const listings = await mapLimit(level, FS_CONCURRENCY, (dir) =>
      readDirEntries(dir.real),
    );
    const nextLevel: { path: string; real: string }[] = [];
    level.forEach((dir, i) => {
      for (const entry of listings[i] ?? []) {
        if (!isVisibleEntry(entry)) continue;
        const path = joinVaultPath(dir.path, entry.name);
        const real = join(dir.real, entry.name);
        if (entry.isDirectory()) {
          nextLevel.push({ path, real });
          continue;
        }
        const kind = fileKind(entry.name);
        if (kind !== null && kinds.has(kind)) found.push({ path, real, kind });
      }
    });
    level = nextLevel;
  }
  const stats = await mapLimit(found, FS_CONCURRENCY, (f) =>
    statOrNull(f.real),
  );
  return found.flatMap((f, i) => {
    const s = stats[i];
    return s ? [{ ...f, size: s.size, mtimeMs: s.mtimeMs }] : [];
  });
}

/**
 * One folder's visible contents sorted by name, at most `maxEntries`.
 *
 * @param vaultRoot - the vault root
 * @param folder - a validated folder path ("" for the root)
 * @param maxEntries - most entries to return across all groups
 * @returns the listing
 * @throws a vault failure when the folder does not exist
 */
export async function listFolder(
  vaultRoot: string,
  folder: string,
  maxEntries: number,
): Promise<FolderListing> {
  const real = await requireFolder(vaultRoot, folder);
  const visible = (await readdir(real, { withFileTypes: true }))
    .filter(isVisibleEntry)
    .sort((a, b) => compareNames(a.name, b.name));
  const kept = visible.slice(0, maxEntries);
  const stats = await mapLimit(kept, FS_CONCURRENCY, (entry) =>
    entry.isDirectory()
      ? Promise.resolve(null)
      : statOrNull(join(real, entry.name)),
  );
  const listing: FolderListing = {
    folders: [],
    notes: [],
    attachments: [],
    truncated: visible.length > maxEntries,
  };
  kept.forEach((entry, i) => {
    const path = joinVaultPath(folder, entry.name);
    const name = entry.name;
    if (entry.isDirectory()) {
      listing.folders.push({ name, path });
      return;
    }
    const s = stats[i];
    if (!s) return;
    const modified = new Date(s.mtimeMs).toISOString();
    const kind = fileKind(name);
    if (kind === "note") {
      listing.notes.push({ name, path, size: s.size, modified });
    } else if (kind !== null) {
      listing.attachments.push({
        name,
        path,
        type: kind,
        size: s.size,
        modified,
      });
    }
  });
  return listing;
}

/**
 * Look up one visible file of a kind by vault path, through symlinks
 * (which must stay inside the vault and lead to the same kind of file).
 *
 * @param vaultRoot - the vault root
 * @param path - a validated vault path
 * @param kind - the kind of file wanted
 * @returns the file, or null when no such file exists
 * @throws a vault failure when the path leads outside the visible vault
 */
export async function findFile(
  vaultRoot: string,
  path: string,
  kind: FileKind,
): Promise<FileInfo | null> {
  if (fileKind(path) !== kind) return null;
  const found = await containedPath(vaultRoot, path);
  if (found === null || fileKind(found.realRel) !== kind) return null;
  const s = await stat(found.real);
  if (!s.isFile()) return null;
  return { path, real: found.real, size: s.size, mtimeMs: s.mtimeMs };
}
