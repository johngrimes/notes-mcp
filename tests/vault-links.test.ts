/**
 * Link extraction and target matching for backlinks: wikilinks with
 * aliases, headings, blocks and embeds; markdown links with URL encoding
 * and relative paths; basename ambiguity.
 */
import { describe, expect, it } from "bun:test";
import { extractLinks, linkTargets } from "../src/vault/links";

describe("extractLinks", () => {
  it("finds every wikilink form", () => {
    const links = extractLinks(
      "See [[Alpha]], [[Beta|the beta]], [[Gamma#Heading]], [[Delta^abc123]]\n![[Embed.png]] and ![[Epsilon]]",
    );
    expect(links.map((l) => [l.kind, l.target, l.line])).toEqual([
      ["wiki", "Alpha", 0],
      ["wiki", "Beta", 0],
      ["wiki", "Gamma", 0],
      ["wiki", "Delta", 0],
      ["wiki", "Embed.png", 1],
      ["wiki", "Epsilon", 1],
    ]);
  });

  it("finds markdown links, decoding and skipping URLs", () => {
    const links = extractLinks(
      "[a](Some%20Note.md) [b](../up/Other.md#part) [c](<With Space.md>) [d](https://example.com/x.md) [e](mailto:x@y.z)",
    );
    expect(links.map((l) => [l.kind, l.target])).toEqual([
      ["markdown", "Some Note.md"],
      ["markdown", "../up/Other.md"],
      ["markdown", "With Space.md"],
    ]);
  });

  it("ignores a wikilink with an empty target (same-note heading)", () => {
    expect(extractLinks("[[#Heading]]")).toEqual([]);
  });
});

describe("linkTargets", () => {
  const unique = { basenameUnique: true };
  const shared = { basenameUnique: false };

  it("matches the full vault path with or without .md, case-insensitively", () => {
    expect(
      linkTargets(
        { kind: "wiki", target: "projects/aihw" },
        "x.md",
        "Projects/AIHW.md",
        shared,
      ),
    ).toBe(true);
    expect(
      linkTargets(
        { kind: "wiki", target: "Projects/AIHW.md" },
        "x.md",
        "Projects/AIHW.md",
        shared,
      ),
    ).toBe(true);
  });

  it("matches a unique basename from anywhere", () => {
    expect(
      linkTargets(
        { kind: "wiki", target: "aihw" },
        "elsewhere/x.md",
        "Projects/AIHW.md",
        unique,
      ),
    ).toBe(true);
  });

  it("matches an ambiguous basename only from the same folder", () => {
    expect(
      linkTargets(
        { kind: "wiki", target: "AIHW" },
        "elsewhere/x.md",
        "Projects/AIHW.md",
        shared,
      ),
    ).toBe(false);
    expect(
      linkTargets(
        { kind: "wiki", target: "AIHW" },
        "Projects/x.md",
        "Projects/AIHW.md",
        shared,
      ),
    ).toBe(true);
  });

  it("resolves markdown links relative to the source folder", () => {
    expect(
      linkTargets(
        { kind: "markdown", target: "../Projects/AIHW.md" },
        "Daily/x.md",
        "Projects/AIHW.md",
        shared,
      ),
    ).toBe(true);
    expect(
      linkTargets(
        { kind: "markdown", target: "AIHW.md" },
        "Projects/x.md",
        "Projects/AIHW.md",
        shared,
      ),
    ).toBe(true);
    expect(
      linkTargets(
        { kind: "markdown", target: "Other/AIHW.md" },
        "Projects/x.md",
        "Projects/AIHW.md",
        shared,
      ),
    ).toBe(false);
  });

  it("does not match a different note", () => {
    expect(
      linkTargets({ kind: "wiki", target: "AIHW2" }, "x.md", "AIHW.md", unique),
    ).toBe(false);
  });
});
