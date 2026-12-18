/**
 * Tag extraction: inline tags and frontmatter `tags:`/`tag:` in every
 * shape Obsidian accepts, and hierarchical tag matching.
 */
import { describe, expect, it } from "bun:test";
import { hasTag, noteTags } from "../src/vault/tags";

const tagsOf = (content: string): string[] => [...noteTags(content)].sort();

describe("noteTags inline", () => {
  it("finds inline tags, lowercased", () => {
    expect(
      tagsOf("Some #Project text and #area/health.\n#start of line"),
    ).toEqual(["area/health", "project", "start"]);
  });

  it("ignores headings, numbers, anchors and URLs", () => {
    expect(
      tagsOf("# Heading\n## Sub\nIssue #123 http://x.org/#frag a#b"),
    ).toEqual([]);
  });

  it("ignores code spans and fenced code", () => {
    expect(
      tagsOf("Use `#notatag` here\n```\n#alsonot\n```\n~~~\n#nope\n~~~\n#yes"),
    ).toEqual(["yes"]);
  });
});

describe("noteTags frontmatter", () => {
  it("reads a block list", () => {
    expect(
      tagsOf('---\ntitle: x\ntags:\n  - alpha\n  - "#beta"\n---\nbody'),
    ).toEqual(["alpha", "beta"]);
  });

  it("reads a flow list", () => {
    expect(tagsOf("---\ntags: [alpha, 'beta/gamma']\n---\n")).toEqual([
      "alpha",
      "beta/gamma",
    ]);
  });

  it("reads comma and space separated strings and `tag:`", () => {
    expect(tagsOf("---\ntags: alpha, beta gamma\n---\n")).toEqual([
      "alpha",
      "beta",
      "gamma",
    ]);
    expect(tagsOf("---\ntag: solo\n---\n")).toEqual(["solo"]);
  });

  it("does not read frontmatter keys as inline tags", () => {
    expect(tagsOf('---\ncolour: "#ff0000"\n---\ntext')).toEqual([]);
  });

  it("ignores a horizontal rule that is not at the start", () => {
    expect(tagsOf("text\n---\ntags: [x]\n---\n")).toEqual([]);
  });
});

describe("hasTag", () => {
  it("matches the tag and its children, case-insensitively, with or without #", () => {
    const tags = noteTags("#Project/AIHW and #misc");
    expect(hasTag(tags, "project")).toBe(true);
    expect(hasTag(tags, "#PROJECT")).toBe(true);
    expect(hasTag(tags, "project/aihw")).toBe(true);
    expect(hasTag(tags, "proj")).toBe(false);
    expect(hasTag(tags, "aihw")).toBe(false);
    expect(hasTag(tags, "misc")).toBe(true);
  });
});
