/**
 * Writes that respect the sync (constitution V). Content first goes to a
 * hidden temporary file in the target's own folder (`ob` ignores
 * dot-files), is flushed to disk, and only then appears under the
 * target name: by `link` for new files (which fails rather than replace
 * anything) or by `rename` over an existing note after re-checking its
 * hash. The temporary file never outlives the call.
 */
import { randomBytes } from "node:crypto";
import { link, open, readFile, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { errorCode, vaultFailure } from "./errors";
import { sha256Hex } from "./files";

/** The refusal when a note's hash no longer matches the caller's. */
export const HASH_MISMATCH_MESSAGE =
  "The note changed since you read it (hash mismatch); read it again and retry";

/**
 * Write bytes to a new hidden temporary file beside `name` in `dir`,
 * flushed to disk.
 *
 * @param dir - the real folder
 * @param name - the target file name
 * @param bytes - the content
 * @param mode - permission bits to give the file, or undefined for the default
 * @returns the temporary file's path
 */
async function writeTemp(
  dir: string,
  name: string,
  bytes: Uint8Array,
  mode: number | undefined,
): Promise<string> {
  const temp = join(
    dir,
    `.${name}.notes-mcp-${randomBytes(8).toString("hex")}.tmp`,
  );
  const handle = await open(temp, "wx");
  try {
    if (mode !== undefined) await handle.chmod(mode);
    await handle.writeFile(bytes);
    await handle.sync();
  } catch (error) {
    await handle.close();
    await rm(temp, { force: true });
    throw error;
  }
  await handle.close();
  return temp;
}

/**
 * Create a file that must not exist yet, atomically: it appears complete
 * or not at all, and an existing file (even one created concurrently) is
 * never replaced.
 *
 * @param dir - the real folder, already verified inside the vault
 * @param name - the new file's name
 * @param bytes - its content
 * @returns false when a file of that name already exists
 */
export async function createFileExclusive(
  dir: string,
  name: string,
  bytes: Uint8Array,
): Promise<boolean> {
  const temp = await writeTemp(dir, name, bytes, undefined);
  try {
    await link(temp, join(dir, name));
    return true;
  } catch (error) {
    if (errorCode(error) === "EEXIST") return false;
    throw error;
  } finally {
    await rm(temp, { force: true });
  }
}

/**
 * Replace an existing file's content atomically, keeping its permission
 * bits, provided it still hashes to `expectedHash` immediately before
 * the rename.
 *
 * @param realPath - the file's real path, already verified inside the vault
 * @param bytes - the new content
 * @param expectedHash - SHA-256 hex the current content must have
 * @throws a vault failure ({@link HASH_MISMATCH_MESSAGE}) when it changed
 */
export async function replaceFileChecked(
  realPath: string,
  bytes: Uint8Array,
  expectedHash: string,
): Promise<void> {
  const { mode } = await stat(realPath);
  const temp = await writeTemp(
    dirname(realPath),
    basename(realPath),
    bytes,
    mode & 0o7777,
  );
  try {
    if (sha256Hex(await readFile(realPath)) !== expectedHash) {
      throw vaultFailure(HASH_MISMATCH_MESSAGE);
    }
    await rename(temp, realPath);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}
