/**
 * Vault path rules (constitution IV): syntactic validation, visible file
 * types and symlink containment.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { isVaultFailure } from "../src/vault/errors";
import {
  checkVaultPath,
  containedPath,
  fileKind,
  imageMimeType,
  parseVaultPath,
} from "../src/vault/paths";
import {
  cleanupTempDirs,
  makeTempDir,
  makeVault,
  writeFiles,
} from "./vault-helpers";

afterEach(cleanupTempDirs);

describe("checkVaultPath", () => {
  it("accepts ordinary vault-relative paths", () => {
    expect(checkVaultPath("Note.md")).toBeNull();
    expect(checkVaultPath("Projects/AIHW project.md")).toBeNull();
    expect(checkVaultPath("a/b c/d-e_f (1).md")).toBeNull();
    expect(checkVaultPath("Ünïcödé/日本語.md")).toBeNull();
  });

  it.each([
    ["/etc/passwd", "absolute"],
    ["a\\b.md", "backslash"],
    ["a\0b.md", "NUL"],
    ["a//b.md", "empty segment"],
    ["a/", "trailing slash"],
    ["./a.md", "dot segment"],
    ["a/../b.md", "dot-dot segment"],
    ["..", "dot-dot alone"],
    [".obsidian/app.json", "hidden folder"],
    ["a/.trash/b.md", "nested hidden folder"],
    [".hidden.md", "hidden file"],
  ])("rejects %p (%s)", (path) => {
    expect(checkVaultPath(path)).not.toBeNull();
  });

  it("rejects overlong paths", () => {
    expect(checkVaultPath("a".repeat(1024))).toBeNull();
    expect(checkVaultPath("a".repeat(1025))).not.toBeNull();
  });

  it("rejects the empty path (callers allow it for folders)", () => {
    expect(checkVaultPath("")).not.toBeNull();
  });
});

describe("parseVaultPath", () => {
  it("allows the root only when asked", () => {
    expect(parseVaultPath("", "path", true)).toBe("");
    expect(parseVaultPath(undefined, "path", true)).toBe("");
    expect(() => parseVaultPath("", "path", false)).toThrow();
  });

  it("throws user-facing failures naming the argument", () => {
    let caught: unknown;
    try {
      parseVaultPath("../x", "folder", true);
    } catch (error) {
      caught = error;
    }
    expect(isVaultFailure(caught)).toBe(true);
    expect((caught as Error).message).toContain("folder");
  });

  it("rejects non-strings", () => {
    expect(() => parseVaultPath(42, "path", false)).toThrow();
  });
});

describe("fileKind", () => {
  it("classifies visible types case-insensitively", () => {
    expect(fileKind("a.md")).toBe("note");
    expect(fileKind("a.MD")).toBe("note");
    expect(fileKind("a.png")).toBe("image");
    expect(fileKind("a.JPG")).toBe("image");
    expect(fileKind("a.jpeg")).toBe("image");
    expect(fileKind("a.gif")).toBe("image");
    expect(fileKind("a.webp")).toBe("image");
    expect(fileKind("a.pdf")).toBe("pdf");
  });

  it("makes everything else invisible", () => {
    expect(fileKind("a.txt")).toBeNull();
    expect(fileKind("a.canvas")).toBeNull();
    expect(fileKind("a")).toBeNull();
    expect(fileKind("md")).toBeNull();
    expect(fileKind("a.svg")).toBeNull();
  });
});

describe("containedPath", () => {
  it("resolves an existing path inside the vault", async () => {
    const root = makeVault({ "a/b.md": "x" });
    const found = await containedPath(root, "a/b.md");
    expect(found?.realRel).toBe("a/b.md");
  });

  it("returns null for a missing path", async () => {
    const root = makeVault({});
    expect(await containedPath(root, "missing.md")).toBeNull();
    expect(await containedPath(root, "missing/deeper.md")).toBeNull();
  });

  it("refuses a symlink escaping the vault", async () => {
    const outside = makeTempDir();
    writeFiles(outside, { "secret.md": "secret" });
    const root = makeVault({});
    symlinkSync(join(outside, "secret.md"), join(root, "escape.md"));
    symlinkSync(outside, join(root, "escapedir"));
    await expect(containedPath(root, "escape.md")).rejects.toThrow(
      /outside the vault/,
    );
    await expect(containedPath(root, "escapedir/secret.md")).rejects.toThrow(
      /outside the vault/,
    );
  });

  it("refuses a symlink into a hidden folder", async () => {
    const root = makeVault({ ".obsidian/workspace.md": "x" });
    symlinkSync(join(root, ".obsidian"), join(root, "visible"));
    await expect(containedPath(root, "visible/workspace.md")).rejects.toThrow();
  });

  it("follows a symlinked vault root", async () => {
    const real = makeVault({ "n.md": "x" });
    const parent = makeTempDir();
    mkdirSync(join(parent, "sub"));
    symlinkSync(real, join(parent, "sub", "vault"));
    const found = await containedPath(join(parent, "sub", "vault"), "n.md");
    expect(found?.realRel).toBe("n.md");
  });
});

describe("file kind lookup", () => {
  it("ignores Object.prototype names when classifying extensions", () => {
    expect(fileKind("Notes.constructor")).toBeNull();
    expect(fileKind("Notes.__proto__")).toBeNull();
    expect(fileKind("Notes.toString")).toBeNull();
    expect(imageMimeType("constructor")).toBeNull();
    expect(imageMimeType("png")).toBe("image/png");
    expect(fileKind("Photo.PNG")).toBe("image");
  });
});
