/**
 * Pure text helpers: character paging, search query parsing, match
 * scoring and snippets.
 */
import { describe, expect, it } from "bun:test";
import { parseQuery, scoreNote } from "../src/vault/search";
import { pageText, snippetAround } from "../src/vault/text";

describe("pageText", () => {
  it("returns the whole text when it fits", () => {
    expect(pageText("hello", 0, 10)).toEqual({
      content: "hello",
      nextOffset: null,
    });
  });

  it("pages by characters", () => {
    expect(pageText("abcdefgh", 0, 3)).toEqual({
      content: "abc",
      nextOffset: 3,
    });
    expect(pageText("abcdefgh", 3, 3)).toEqual({
      content: "def",
      nextOffset: 6,
    });
    expect(pageText("abcdefgh", 6, 3)).toEqual({
      content: "gh",
      nextOffset: null,
    });
  });

  it("never splits a surrogate pair", () => {
    const text = "ab😀cd";
    const first = pageText(text, 0, 3);
    expect(first).toEqual({ content: "ab", nextOffset: 2 });
    const second = pageText(text, 2, 3);
    expect(second).toEqual({ content: "😀c", nextOffset: 5 });
  });

  it("still advances when the page holds only a surrogate pair", () => {
    expect(pageText("😀😀", 0, 1)).toEqual({ content: "😀", nextOffset: 2 });
  });

  it("returns an empty final page at the end", () => {
    expect(pageText("abc", 3, 10)).toEqual({ content: "", nextOffset: null });
  });
});

describe("snippetAround", () => {
  it("keeps short lines whole, trimmed", () => {
    expect(snippetAround("   a short line  ", 5, 240)).toBe("a short line");
  });

  it("windows long lines around the match", () => {
    const line = `${"x".repeat(500)}NEEDLE${"y".repeat(500)}`;
    const snippet = snippetAround(line, 500, 240);
    expect(snippet.length).toBeLessThanOrEqual(240);
    expect(snippet).toContain("NEEDLE");
  });
});

describe("parseQuery", () => {
  it("splits terms and quoted phrases, lowercased", () => {
    expect(parseQuery('Budget "Quarterly Review" 2026')).toEqual([
      "budget",
      "quarterly review",
      "2026",
    ]);
  });

  it("ignores empty phrases and extra whitespace", () => {
    expect(parseQuery('  a   ""  b ')).toEqual(["a", "b"]);
    expect(parseQuery("   ")).toEqual([]);
  });

  it("treats an unterminated quote as a phrase to the end", () => {
    expect(parseQuery('x "open phrase')).toEqual(["x", "open phrase"]);
  });

  it("deduplicates terms", () => {
    expect(parseQuery("a A a")).toEqual(["a"]);
  });
});

describe("scoreNote", () => {
  it("matches only when every term is in the path or content", () => {
    expect(
      scoreNote("Projects/AIHW.md", "budget notes", ["aihw", "budget"]),
    ).not.toBeNull();
    expect(scoreNote("Projects/AIHW.md", "budget notes", ["zzz"])).toBeNull();
  });

  it("counts path terms and content hits", () => {
    const score = scoreNote("Budget.md", "budget, budget and more budget", [
      "budget",
      "more",
    ]);
    expect(score?.pathTerms).toBe(1);
    expect(score?.hits).toBe(4);
  });

  it("collects up to three snippet lines", () => {
    const content = [
      "alpha one",
      "beta",
      "alpha two",
      "alpha three",
      "alpha four",
    ].join("\n");
    const score = scoreNote("n.md", content, ["alpha"]);
    expect(score?.snippets).toEqual(["alpha one", "alpha two", "alpha three"]);
  });
});
