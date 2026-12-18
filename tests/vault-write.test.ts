/**
 * Write mechanics that respect the sync (constitution V): exclusive
 * creation through a hidden temp file and `link`, hash-checked
 * replacement through `rename`, and no temp file ever left behind.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { chmodSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createFileExclusive, replaceFileChecked } from "../src/vault/write";
import { cleanupTempDirs, makeVault, sha256 } from "./vault-helpers";

afterEach(cleanupTempDirs);

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

describe("createFileExclusive", () => {
  it("creates the file and leaves no temp file", async () => {
    const root = makeVault({});
    expect(await createFileExclusive(root, "New.md", bytes("hello"))).toBe(
      true,
    );
    expect(readFileSync(join(root, "New.md"), "utf8")).toBe("hello");
    expect(readdirSync(root)).toEqual(["New.md"]);
  });

  it("never replaces an existing file", async () => {
    const root = makeVault({ "Old.md": "original" });
    expect(
      await createFileExclusive(root, "Old.md", bytes("replacement")),
    ).toBe(false);
    expect(readFileSync(join(root, "Old.md"), "utf8")).toBe("original");
    expect(readdirSync(root)).toEqual(["Old.md"]);
  });

  it("lets exactly one of two racing creates win", async () => {
    const root = makeVault({});
    const outcomes = await Promise.all([
      createFileExclusive(root, "Race.md", bytes("first")),
      createFileExclusive(root, "Race.md", bytes("second")),
      createFileExclusive(root, "Race.md", bytes("third")),
    ]);
    expect(outcomes.filter(Boolean)).toHaveLength(1);
    const content = readFileSync(join(root, "Race.md"), "utf8");
    expect(["first", "second", "third"]).toContain(content);
    expect(readdirSync(root)).toEqual(["Race.md"]);
  });

  it("leaves nothing behind when the folder is not writable", async () => {
    const root = makeVault({ "ro/keep.md": "x" });
    chmodSync(join(root, "ro"), 0o500);
    try {
      await expect(
        createFileExclusive(join(root, "ro"), "n.md", bytes("x")),
      ).rejects.toThrow();
      expect(readdirSync(join(root, "ro"))).toEqual(["keep.md"]);
    } finally {
      chmodSync(join(root, "ro"), 0o700);
    }
  });
});

describe("replaceFileChecked", () => {
  it("replaces the file when the hash matches, preserving its mode", async () => {
    const root = makeVault({ "n.md": "before" });
    const path = join(root, "n.md");
    chmodSync(path, 0o640);
    await replaceFileChecked(path, bytes("after"), sha256("before"));
    expect(readFileSync(path, "utf8")).toBe("after");
    expect(statSync(path).mode & 0o777).toBe(0o640);
    expect(readdirSync(root)).toEqual(["n.md"]);
  });

  it("refuses and cleans up when the file changed", async () => {
    const root = makeVault({ "n.md": "changed by sync" });
    const path = join(root, "n.md");
    await expect(
      replaceFileChecked(path, bytes("after"), sha256("before")),
    ).rejects.toThrow(/hash mismatch/);
    expect(readFileSync(path, "utf8")).toBe("changed by sync");
    expect(readdirSync(root)).toEqual(["n.md"]);
  });
});
