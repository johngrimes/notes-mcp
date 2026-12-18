import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatBytes, measureUsage } from "../src/obsidian/usage";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "notes-mcp-usage-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("measureUsage", () => {
  test("sums file sizes recursively, hidden files included", async () => {
    mkdirSync(join(dir, "vault", ".obsidian"), { recursive: true });
    mkdirSync(join(dir, "ob", "obsidian-headless"), { recursive: true });
    writeFileSync(join(dir, "vault", "a.md"), "x".repeat(100));
    writeFileSync(join(dir, "vault", ".obsidian", "state"), "x".repeat(20));
    writeFileSync(join(dir, "ob", "obsidian-headless", "auth_token"), "abc");
    expect(await measureUsage(dir)).toBe(123);
  });

  test("does not follow symlinks", async () => {
    const outside = mkdtempSync(join(tmpdir(), "notes-mcp-outside-"));
    try {
      writeFileSync(join(outside, "big"), "x".repeat(5000));
      mkdirSync(join(dir, "vault"));
      writeFileSync(join(dir, "vault", "a.md"), "x".repeat(10));
      symlinkSync(outside, join(dir, "vault", "linked-dir"));
      symlinkSync(join(outside, "big"), join(dir, "vault", "linked-file"));
      expect(await measureUsage(dir)).toBe(10);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("a missing directory uses nothing", async () => {
    expect(await measureUsage(join(dir, "missing"))).toBe(0);
  });
});

describe("formatBytes", () => {
  test.each([
    [0, "0 bytes"],
    [1, "1 byte"],
    [512, "512 bytes"],
    [1536, "1.5 KB"],
    [10 * 1024 * 1024, "10 MB"],
    [5 * 1024 ** 3, "5 GB"],
    [Math.round(5.2 * 1024 ** 3), "5.2 GB"],
    [1024 ** 4 * 2, "2 TB"],
  ])("%p -> %p", (bytes, text) => {
    expect(formatBytes(bytes)).toBe(text);
  });
});
