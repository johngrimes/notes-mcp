/**
 * Vault path rules (constitution IV). Tool arguments name files by
 * vault-relative, "/"-separated paths; this module validates them before
 * any filesystem call and resolves them through symlinks to confirm they
 * stay inside the vault's real root and out of hidden (dot) folders.
 */
import { mkdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { errorCode, vaultFailure } from "./errors";

/** Longest vault-relative path accepted, in characters. */
export const MAX_PATH_LENGTH = 1024;

/** The kinds of file tools can see; every other file is invisible. */
export type FileKind = "note" | "image" | "pdf";

/** MIME types of the visible image formats, by lowercased extension. */
export const IMAGE_MIME_TYPES: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

/**
 * The lowercased extension of a file name, without the dot.
 *
 * @param name - a file name or path
 * @returns the extension, or "" when there is none
 */
export function extensionOf(name: string): string {
  const base = baseName(name);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot + 1).toLowerCase();
}

/**
 * Classify a file name by its (case-insensitive) extension.
 *
 * @param name - a file name or path
 * @returns its kind, or null when the file is invisible to tools
 */
export function fileKind(name: string): FileKind | null {
  const ext = extensionOf(name);
  if (ext === "md") return "note";
  if (ext === "pdf") return "pdf";
  return Object.hasOwn(IMAGE_MIME_TYPES, ext) ? "image" : null;
}

/**
 * The MIME type of an image extension, using an own-property lookup so
 * prototype names like "constructor" are never mistaken for images.
 *
 * @param ext - lowercased extension
 * @returns the MIME type, or null
 */
export function imageMimeType(ext: string): string | null {
  return Object.hasOwn(IMAGE_MIME_TYPES, ext)
    ? (IMAGE_MIME_TYPES[ext] as string)
    : null;
}

/**
 * The last segment of a vault path.
 *
 * @param path - a vault-relative path
 * @returns its file or folder name
 */
export function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/**
 * The folder holding a vault path ("" for the root).
 *
 * @param path - a vault-relative path
 * @returns the parent folder's vault path
 */
export function parentOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

/**
 * A note's title: its file name without the ".md" extension.
 *
 * @param path - a note's vault path
 * @returns the title
 */
export function noteTitle(path: string): string {
  const base = baseName(path);
  return /\.md$/i.test(base) ? base.slice(0, -3) : base;
}

/**
 * Join a vault folder and an entry name.
 *
 * @param folder - the folder's vault path ("" for the root)
 * @param name - the entry name
 * @returns the entry's vault path
 */
export function joinVaultPath(folder: string, name: string): string {
  return folder === "" ? name : `${folder}/${name}`;
}

/**
 * Check a non-empty vault-relative path's syntax.
 *
 * @param path - the candidate path
 * @returns why it is refused, or null when it is acceptable
 */
export function checkVaultPath(path: string): string | null {
  if (path === "") return "it is empty";
  if (path.length > MAX_PATH_LENGTH) {
    return `it is longer than ${MAX_PATH_LENGTH} characters`;
  }
  if (path.startsWith("/")) {
    return 'absolute paths are not allowed; use a vault-relative path such as "Folder/Note.md"';
  }
  if (path.includes("\\")) return 'use "/" to separate folders, not "\\"';
  if (path.includes("\0")) return "it contains a NUL character";
  for (const segment of path.split("/")) {
    if (segment === "")
      return "it contains an empty segment (// or a trailing /)";
    if (segment === "." || segment === "..") {
      return '"." and ".." segments are not allowed';
    }
    if (segment.startsWith(".")) {
      return "hidden (dot) files and folders are not available";
    }
  }
  return null;
}

/**
 * Validate a path argument.
 *
 * @param raw - the argument value
 * @param field - the argument name, for the message
 * @param allowRoot - whether "" (or an absent value) means the vault root
 * @returns the validated path
 * @throws a {@link vaultFailure} describing the problem
 */
export function parseVaultPath(
  raw: unknown,
  field: string,
  allowRoot: boolean,
): string {
  if (raw === undefined && allowRoot) return "";
  if (typeof raw !== "string") throw vaultFailure(`${field} must be a string`);
  if (raw === "" && allowRoot) return "";
  const problem = checkVaultPath(raw);
  if (problem !== null) throw vaultFailure(`Invalid ${field}: ${problem}`);
  return raw;
}

/**
 * The vault root with symlinks resolved.
 *
 * @param vaultRoot - the configured vault root
 * @returns its real path
 * @throws a {@link vaultFailure} when the vault folder does not exist yet
 */
export async function vaultRealRoot(vaultRoot: string): Promise<string> {
  try {
    return await realpath(vaultRoot);
  } catch (error) {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") {
      throw vaultFailure(
        "The vault folder is not available yet; sync may still be setting it up. Try again shortly.",
      );
    }
    throw error;
  }
}

/** A vault path resolved through symlinks. */
export interface ContainedPath {
  /** Absolute real path on disk. */
  real: string;
  /** The real path relative to the vault's real root, "/"-separated. */
  realRel: string;
}

/**
 * Resolve an existing vault path through symlinks and confirm it stays
 * inside the vault and out of hidden folders.
 *
 * @param vaultRoot - the vault root
 * @param path - a validated vault path ("" for the root)
 * @returns the resolved path, or null when nothing exists there
 * @throws a {@link vaultFailure} when it resolves outside the visible vault
 */
export async function containedPath(
  vaultRoot: string,
  path: string,
): Promise<ContainedPath | null> {
  const realRoot = await vaultRealRoot(vaultRoot);
  if (path === "") return { real: realRoot, realRel: "" };
  let real: string;
  try {
    real = await realpath(join(realRoot, path));
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
  const rel = relative(realRoot, real);
  if (isAbsolute(rel) || rel.split(sep)[0] === "..") {
    throw vaultFailure(`"${path}" is outside the vault`);
  }
  const realRel = rel.split(sep).join("/");
  if (realRel !== "" && checkVaultPath(realRel) !== null) {
    throw vaultFailure(`"${path}" leads to a hidden location`);
  }
  return { real, realRel };
}

/**
 * Make sure a folder exists inside the vault, creating missing folders
 * below its deepest existing ancestor, and return its real path.
 *
 * @param vaultRoot - the vault root
 * @param folder - a validated folder path ("" for the root)
 * @returns the folder's real path
 * @throws a {@link vaultFailure} when an ancestor is a file or leaves the vault
 */
export async function ensureContainedFolder(
  vaultRoot: string,
  folder: string,
): Promise<string> {
  const segments = folder === "" ? [] : folder.split("/");
  let depth = segments.length;
  let ancestor = await containedPath(vaultRoot, folder);
  while (ancestor === null) {
    depth -= 1;
    ancestor = await containedPath(
      vaultRoot,
      segments.slice(0, depth).join("/"),
    );
  }
  const ancestorPath = segments.slice(0, depth).join("/");
  if (!(await stat(ancestor.real)).isDirectory()) {
    throw vaultFailure(`"${ancestorPath}" is a file, not a folder`);
  }
  if (depth === segments.length) return ancestor.real;
  await mkdir(join(ancestor.real, ...segments.slice(depth)), {
    recursive: true,
  });
  const created = await containedPath(vaultRoot, folder);
  if (created === null || !(await stat(created.real)).isDirectory()) {
    throw vaultFailure(`Could not create the folder "${folder}"`);
  }
  return created.real;
}
