/**
 * Disk usage of a user's directory, for the per-user quota.
 */
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

/**
 * Total size in bytes of the regular files under a directory, hidden files
 * included. Symbolic links are not followed (nor counted), so a link can't
 * make another user's files count. A missing directory uses nothing.
 *
 * @param root - the directory to measure
 * @returns the summed file sizes
 */
export async function measureUsage(root: string): Promise<number> {
  let total = 0;
  const pending = [root];
  while (pending.length > 0) {
    const dir = pending.pop() as string;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (isMissing(error)) continue;
      throw error;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        pending.push(path);
      } else if (entry.isFile()) {
        try {
          total += (await lstat(path)).size;
        } catch (error) {
          // Sync may delete a file between listing and measuring it.
          if (!isMissing(error)) throw error;
        }
      }
    }
  }
  return total;
}

/**
 * @param error - a caught filesystem error
 * @returns whether it means the path no longer exists
 */
function isMissing(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}

/** Binary unit names, from kilobytes up. */
const UNITS = ["KB", "MB", "GB", "TB"];

/**
 * A byte count for people: binary units labelled KB/MB/GB/TB, at most one
 * decimal place, no trailing ".0" (5 GiB is "5 GB").
 *
 * @param bytes - a non-negative byte count
 * @returns e.g. "512 bytes", "1.5 KB", "5.2 GB"
 */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${bytes === 1 ? "byte" : "bytes"}`;
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const rounded = Math.round(value * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)} ${UNITS[unit]}`;
}
