/**
 * Shared helpers for the vault and tool tests: throwaway vault
 * directories under the OS temp dir and whole-tree snapshots that prove
 * a tool touched nothing but its target.
 */
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { VaultContext } from "../src/mcp/protocol";
import type { SyncSnapshot } from "../src/obsidian/types";

/** Directories created by {@link makeTempDir}, removed by {@link cleanupTempDirs}. */
const created: string[] = [];

/**
 * Create an empty temporary directory, removed by {@link cleanupTempDirs}.
 *
 * @returns its absolute path
 */
export function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "notes-mcp-vault-"));
  created.push(dir);
  return dir;
}

/** Remove every directory made by {@link makeTempDir} (use in afterEach). */
export function cleanupTempDirs(): void {
  for (const dir of created.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Write files into a directory, creating parent folders.
 *
 * @param root - the directory
 * @param files - vault-relative path to text or bytes
 */
export function writeFiles(
  root: string,
  files: Record<string, string | Uint8Array>,
): void {
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

/**
 * A temporary vault holding the given files.
 *
 * @param files - vault-relative path to text or bytes
 * @returns the vault root
 */
export function makeVault(files: Record<string, string | Uint8Array>): string {
  const root = makeTempDir();
  writeFiles(root, files);
  return root;
}

/**
 * Set a file's modification time.
 *
 * @param root - vault root
 * @param path - vault-relative path
 * @param epochSeconds - the time
 */
export function setMtime(
  root: string,
  path: string,
  epochSeconds: number,
): void {
  utimesSync(join(root, path), epochSeconds, epochSeconds);
}

/** A healthy sync snapshot. */
export const RUNNING_SYNC: SyncSnapshot = {
  state: "running",
  message: null,
  since: "2026-12-18T00:00:00.000Z",
  usageBytes: null,
  quotaBytes: 1024 * 1024 * 1024,
};

/**
 * A tool context over a vault.
 *
 * @param vaultRoot - the vault root
 * @param sync - sync snapshot (running by default)
 * @returns the context
 */
export function vaultContext(
  vaultRoot: string,
  sync: SyncSnapshot = RUNNING_SYNC,
): VaultContext {
  return { vaultRoot, sync };
}

/**
 * Every entry under a directory (hidden ones included) with a content
 * hash for files, the target for symlinks and the mode and mtime of
 * each, keyed by relative path.
 *
 * @param root - the directory
 * @returns the snapshot
 */
export function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const visit = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const rel = prefix === "" ? name : `${prefix}/${name}`;
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) {
        out[rel] = `link:${readlinkSync(full)}`;
      } else if (stat.isDirectory()) {
        out[rel] = `dir:${stat.mode}`;
        visit(full, rel);
      } else {
        const hash = createHash("sha256")
          .update(readFileSync(full))
          .digest("hex");
        out[rel] = `file:${stat.mode}:${stat.mtimeMs}:${hash}`;
      }
    }
  };
  visit(root, "");
  return out;
}

/**
 * SHA-256 hex of a string's UTF-8 bytes or of raw bytes.
 *
 * @param content - text or bytes
 * @returns the hex digest
 */
export function sha256(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}
