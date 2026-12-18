/**
 * The nine vault tools through `NOTES_TOOLS.call`, against throwaway
 * vault directories: containment, visibility, every tool's happy path
 * and errors, paging, search ranking and filters, backlinks,
 * attachments, write safety and the sync notice.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import {
  chmodSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ToolResult } from "../src/mcp/protocol";
import { NOTES_TOOLS } from "../src/mcp/tools";
import type { SyncSnapshot } from "../src/obsidian/types";
import {
  RUNNING_SYNC,
  cleanupTempDirs,
  makeTempDir,
  makeVault,
  setMtime,
  sha256,
  snapshotTree,
  vaultContext,
  writeFiles,
} from "./vault-helpers";

afterEach(cleanupTempDirs);

const fixturesDir = fileURLToPath(new URL("./fixtures", import.meta.url));
const SAMPLE_PDF = readFileSync(join(fixturesDir, "sample.pdf"));
const CORRUPT_PDF = readFileSync(join(fixturesDir, "corrupt.pdf"));
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0,
]);

/** Call one tool against a vault. */
function call(
  root: string,
  name: string,
  args: Record<string, unknown> = {},
  sync: SyncSnapshot = RUNNING_SYNC,
): Promise<ToolResult> {
  return NOTES_TOOLS.call(vaultContext(root, sync), name, args);
}

/** All text content of a result, joined. */
function textOf(result: ToolResult): string {
  return result.content
    .map((c) => (c.type === "text" ? c.text : ""))
    .join("\n");
}

/** The structured content of a successful result. */
function ok(result: ToolResult): Record<string, unknown> {
  if (result.isError) throw new Error(`tool failed: ${textOf(result)}`);
  expect(result.structuredContent).toBeDefined();
  return result.structuredContent as Record<string, unknown>;
}

/** The error text of a failed result. */
function err(result: ToolResult): string {
  expect(result.isError).toBe(true);
  return textOf(result);
}

/** Entries other than hidden temp files - there must be none. */
function tempFiles(root: string): string[] {
  return readdirSync(root, { recursive: true })
    .map(String)
    .filter((p) => p.includes(".notes-mcp-"));
}

describe("definitions", () => {
  it("lists the nine tools in order", () => {
    expect(NOTES_TOOLS.definitions.map((d) => d.name)).toEqual([
      "list_folder",
      "read_note",
      "search_notes",
      "recent_notes",
      "get_backlinks",
      "read_attachment",
      "create_note",
      "append_to_note",
      "edit_note",
    ]);
  });

  it("marks write tools and annotations", () => {
    expect([...NOTES_TOOLS.writeToolNames].sort()).toEqual([
      "append_to_note",
      "create_note",
      "edit_note",
    ]);
    for (const def of NOTES_TOOLS.definitions) {
      expect(def.title.length).toBeGreaterThan(0);
      expect(def.description.length).toBeGreaterThan(0);
      expect(def.inputSchema.type).toBe("object");
      expect(def.inputSchema.additionalProperties).toBe(false);
      expect(def.annotations.openWorldHint).toBe(false);
      const write = NOTES_TOOLS.writeToolNames.has(def.name);
      expect(def.annotations.readOnlyHint).toBe(!write);
      if (!write) expect(def.annotations.idempotentHint).toBe(true);
    }
    const byName = Object.fromEntries(
      NOTES_TOOLS.definitions.map((d) => [d.name, d.annotations]),
    );
    expect(byName.create_note?.destructiveHint).toBe(false);
    expect(byName.append_to_note?.destructiveHint).toBe(false);
    expect(byName.edit_note?.destructiveHint).toBe(true);
  });

  it("explains paths, bare names and the hash rule", () => {
    const text = NOTES_TOOLS.instructions;
    expect(text).toContain("vault-relative");
    expect(text).toContain("hash");
    expect(text).toMatch(/never deleted|nothing is deleted/i);
  });

  it("rejects unknown tools and bad argument types as tool errors", async () => {
    const root = makeVault({});
    expect(err(await call(root, "delete_note"))).toContain("Unknown tool");
    expect(err(await call(root, "read_note", { path: 42 }))).toContain("path");
  });
});

describe("list_folder", () => {
  const files = {
    "b note.md": "b",
    "A note.md": "a",
    "Zeta/inner.md": "z",
    "alpha/x.md": "x",
    "pic.PNG": PNG,
    "doc.pdf": SAMPLE_PDF,
    "notes.txt": "invisible",
    "drawing.canvas": "{}",
    ".hidden.md": "hidden",
    ".obsidian/app.json": "{}",
    ".trash/old.md": "old",
  };

  it("lists folders, notes and attachments sorted by name", async () => {
    const root = makeVault(files);
    symlinkSync(join(root, "A note.md"), join(root, "link.md"));
    symlinkSync(join(root, "alpha"), join(root, "linkdir"));
    const result = ok(await call(root, "list_folder"));
    expect(result.path).toBe("");
    expect(result.folders).toEqual([
      { name: "alpha", path: "alpha" },
      { name: "Zeta", path: "Zeta" },
    ]);
    const notes = result.notes as { name: string; size: number }[];
    expect(notes.map((n) => n.name)).toEqual(["A note.md", "b note.md"]);
    expect(notes[0]).toMatchObject({
      path: "A note.md",
      size: 1,
      modified: expect.any(String),
    });
    expect(
      (result.attachments as { path: string; type: string }[]).map((a) => [
        a.path,
        a.type,
      ]),
    ).toEqual([
      ["doc.pdf", "pdf"],
      ["pic.PNG", "image"],
    ]);
    expect(result.truncated).toBe(false);
    expect(result.sync).toEqual({ state: "running", message: null });
  });

  it("lists a subfolder with vault-relative paths", async () => {
    const root = makeVault(files);
    const result = ok(await call(root, "list_folder", { path: "Zeta" }));
    expect(result.notes).toMatchObject([
      { name: "inner.md", path: "Zeta/inner.md" },
    ]);
  });

  it("reports a missing folder and refuses hidden ones", async () => {
    const root = makeVault(files);
    expect(err(await call(root, "list_folder", { path: "nope" }))).toBe(
      "Folder not found: nope",
    );
    expect(err(await call(root, "list_folder", { path: "A note.md" }))).toBe(
      "Folder not found: A note.md",
    );
    expect(err(await call(root, "list_folder", { path: ".obsidian" }))).toMatch(
      /hidden/,
    );
    expect(err(await call(root, "list_folder", { path: "../" }))).toBeTruthy();
  });

  it("refuses a folder symlinked outside the vault", async () => {
    const outside = makeTempDir();
    writeFiles(outside, { "secret.md": "s" });
    const root = makeVault({});
    symlinkSync(outside, join(root, "out"));
    expect(err(await call(root, "list_folder", { path: "out" }))).toMatch(
      /outside the vault/,
    );
  });

  it("caps the listing at 1000 entries", async () => {
    const many: Record<string, string> = {};
    for (let i = 0; i < 1005; i++) {
      many[`n${String(i).padStart(4, "0")}.md`] = "";
    }
    const root = makeVault(many);
    const result = ok(await call(root, "list_folder"));
    expect((result.notes as unknown[]).length).toBe(1000);
    expect(result.truncated).toBe(true);
  });

  it("reports a missing vault folder plainly", async () => {
    const root = join(makeTempDir(), "not-yet");
    expect(err(await call(root, "list_folder"))).toMatch(/not available/);
  });
});

describe("read_note", () => {
  const content = "---\ntags: [x]\n---\n# AIHW\n\nBody text.\n";

  it("reads by path with or without .md", async () => {
    const root = makeVault({ "Projects/AIHW project.md": content });
    for (const path of ["Projects/AIHW project.md", "Projects/AIHW project"]) {
      const result = await call(root, "read_note", { path });
      const data = ok(result);
      expect(data).toMatchObject({
        path: "Projects/AIHW project.md",
        title: "AIHW project",
        size: Buffer.byteLength(content),
        hash: sha256(content),
        totalChars: content.length,
        offset: 0,
        nextOffset: null,
        content,
      });
      const [meta, page] = result.content;
      expect(result.content).toHaveLength(2);
      expect(JSON.parse(meta?.type === "text" ? meta.text : "")).toEqual({
        path: "Projects/AIHW project.md",
        title: "AIHW project",
        size: Buffer.byteLength(content),
        modified: data.modified,
        hash: sha256(content),
        totalChars: content.length,
        offset: 0,
        nextOffset: null,
      });
      expect(page).toEqual({ type: "text", text: content });
    }
  });

  it("resolves bare note names like wikilinks", async () => {
    const root = makeVault({
      "Projects/AIHW project.md": "aihw",
      "a/Note.md": "upper",
      "b/note.md": "lower",
      "a/Dup.md": "1",
      "b/Dup.md": "2",
      "Top.md": "top",
      "deep/Top.md": "deep top",
    });
    const read = async (path: string) =>
      ok(await call(root, "read_note", { path }));
    expect((await read("aihw project")).path).toBe("Projects/AIHW project.md");
    expect((await read("AIHW project.md")).path).toBe(
      "Projects/AIHW project.md",
    );
    expect((await read("Note")).path).toBe("a/Note.md");
    expect((await read("note")).path).toBe("b/note.md");
    expect((await read("Top")).path).toBe("Top.md");
    const ambiguous = err(await call(root, "read_note", { path: "dup" }));
    expect(ambiguous).toContain("a/Dup.md");
    expect(ambiguous).toContain("b/Dup.md");
    expect(err(await call(root, "read_note", { path: "Nothing" }))).toContain(
      "Note not found",
    );
    expect(
      err(await call(root, "read_note", { path: "Projects/Nothing" })),
    ).toContain("Note not found");
  });

  it("limits the ambiguity list to 20 candidates", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 25; i++) files[`f${i}/Same.md`] = "";
    const root = makeVault(files);
    const message = err(await call(root, "read_note", { path: "Same" }));
    expect(message.match(/Same\.md/g)?.length).toBe(20);
  });

  it("pages long notes", async () => {
    const root = makeVault({ "long.md": "0123456789" });
    const first = await call(root, "read_note", { path: "long", limit: 4 });
    expect(ok(first)).toMatchObject({
      content: "0123",
      offset: 0,
      nextOffset: 4,
      totalChars: 10,
    });
    expect(first.content[1]).toMatchObject({ type: "text" });
    expect(textOf({ content: [first.content[1]!] })).toStartWith("0123\n\n");
    expect(textOf({ content: [first.content[1]!] })).toContain("offset=4");
    expect(textOf({ content: [first.content[0]!] })).toContain(
      '"nextOffset": 4',
    );
    const last = ok(
      await call(root, "read_note", { path: "long", offset: 8, limit: 4 }),
    );
    expect(last).toMatchObject({ content: "89", nextOffset: null });
    expect(
      err(await call(root, "read_note", { path: "long", offset: 11 })),
    ).toContain("beyond");
    expect(
      err(await call(root, "read_note", { path: "long", limit: 100001 })),
    ).toContain("limit");
    expect(
      err(await call(root, "read_note", { path: "long", offset: -1 })),
    ).toContain("offset");
  });

  it("refuses notes over 10 MiB", async () => {
    const root = makeVault({
      "huge.md": new Uint8Array(10 * 1024 * 1024 + 1).fill(0x61),
      "limit.md": new Uint8Array(10 * 1024 * 1024).fill(0x61),
    });
    expect(err(await call(root, "read_note", { path: "huge" }))).toMatch(
      /too large.*10 MiB/,
    );
    expect(
      ok(await call(root, "read_note", { path: "limit", limit: 1 })),
    ).toMatchObject({ totalChars: 10 * 1024 * 1024, nextOffset: 1 });
  });

  it("hides dot-paths, invisible types and escapes", async () => {
    const outside = makeTempDir();
    writeFiles(outside, { "secret.md": "secret" });
    const root = makeVault({
      ".obsidian/x.md": "hidden",
      "plain.txt": "invisible",
      "pic.png": PNG,
    });
    symlinkSync(join(outside, "secret.md"), join(root, "escape.md"));
    expect(
      err(await call(root, "read_note", { path: ".obsidian/x.md" })),
    ).toMatch(/hidden/);
    expect(err(await call(root, "read_note", { path: "plain.txt" }))).toContain(
      "Note not found",
    );
    expect(err(await call(root, "read_note", { path: "escape.md" }))).toMatch(
      /outside the vault/,
    );
    expect(err(await call(root, "read_note", { path: "pic.png" }))).toContain(
      "read_attachment",
    );
  });
});

describe("search_notes", () => {
  it("matches every term and phrase in path or content, ranked", async () => {
    const root = makeVault({
      "Budget.md": "planning text",
      "a.md": "budget budget budget planning planning",
      "b.md": "budget planning",
      "c.md": "budget planning",
      "d.md": "budget only",
      ".trash/e.md": "budget planning",
    });
    setMtime(root, "Budget.md", 100);
    setMtime(root, "a.md", 200);
    setMtime(root, "b.md", 300);
    setMtime(root, "c.md", 400);
    const result = ok(
      await call(root, "search_notes", { query: "budget PLANNING" }),
    );
    const results = result.results as { path: string; hits: number }[];
    expect(results.map((r) => r.path)).toEqual([
      "Budget.md",
      "a.md",
      "c.md",
      "b.md",
    ]);
    expect(results[1]?.hits).toBe(5);
    expect(result.scanned).toBe(5);
    expect(result.truncated).toBe(false);
    expect(results[0]).toMatchObject({ title: "Budget" });
  });

  it("supports quoted phrases", async () => {
    const root = makeVault({
      "yes.md": "the quarterly budget review",
      "no.md": "review of the quarterly budget",
    });
    const result = ok(
      await call(root, "search_notes", { query: '"budget review"' }),
    );
    expect((result.results as { path: string }[]).map((r) => r.path)).toEqual([
      "yes.md",
    ]);
  });

  it("returns at most three trimmed snippets", async () => {
    const long = `${"x".repeat(400)} needle ${"y".repeat(400)}`;
    const root = makeVault({
      "n.md": ["needle 1", long, "needle 3", "needle 4"].join("\n"),
    });
    const [hit] = ok(await call(root, "search_notes", { query: "needle" }))
      .results as { snippets: string[] }[];
    expect(hit?.snippets).toHaveLength(3);
    expect(hit?.snippets[1]?.length).toBeLessThanOrEqual(240);
    expect(hit?.snippets[1]).toContain("needle");
  });

  it("filters by folder and tag", async () => {
    const root = makeVault({
      "work/a.md": "alpha #project/aihw",
      "work/b.md": "---\ntags:\n  - project\n---\nalpha",
      "work/c.md": "alpha",
      "home/d.md": "alpha #project",
    });
    setMtime(root, "work/a.md", 100);
    setMtime(root, "work/b.md", 200);
    setMtime(root, "home/d.md", 300);
    const inWork = ok(
      await call(root, "search_notes", { query: "alpha", folder: "work" }),
    );
    expect(
      (inWork.results as { path: string }[]).map((r) => r.path).sort(),
    ).toEqual(["work/a.md", "work/b.md", "work/c.md"]);
    const tagged = ok(
      await call(root, "search_notes", { query: "", tag: "#Project" }),
    );
    expect((tagged.results as { path: string }[]).map((r) => r.path)).toEqual([
      "home/d.md",
      "work/b.md",
      "work/a.md",
    ]);
    const both = ok(
      await call(root, "search_notes", {
        query: "alpha",
        folder: "work",
        tag: "project/aihw",
      }),
    );
    expect((both.results as { path: string }[]).map((r) => r.path)).toEqual([
      "work/a.md",
    ]);
    expect(
      err(await call(root, "search_notes", { query: "x", folder: "nope" })),
    ).toBe("Folder not found: nope");
  });

  it("requires a query unless a tag is given", async () => {
    const root = makeVault({ "a.md": "x" });
    expect(err(await call(root, "search_notes", { query: "  " }))).toContain(
      "query",
    );
  });

  it("limits results and reports truncation", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 60; i++) files[`n${i}.md`] = "common";
    const root = makeVault(files);
    const result = ok(await call(root, "search_notes", { query: "common" }));
    expect((result.results as unknown[]).length).toBe(20);
    expect(result.truncated).toBe(true);
    const fifty = ok(
      await call(root, "search_notes", { query: "common", limit: 50 }),
    );
    expect((fifty.results as unknown[]).length).toBe(50);
    expect(
      err(await call(root, "search_notes", { query: "common", limit: 51 })),
    ).toContain("limit");
  });

  it("skips notes over 2 MiB", async () => {
    const root = makeVault({
      "big.md": `needle ${"x".repeat(2 * 1024 * 1024)}`,
      "small.md": "needle",
    });
    const result = ok(await call(root, "search_notes", { query: "needle" }));
    expect((result.results as { path: string }[]).map((r) => r.path)).toEqual([
      "small.md",
    ]);
    expect(result.scanned).toBe(1);
  });
});

describe("recent_notes", () => {
  it("lists notes newest first, optionally within a folder", async () => {
    const root = makeVault({
      "old.md": "o",
      "new.md": "n",
      "sub/mid.md": "m",
      "pic.png": PNG,
    });
    setMtime(root, "old.md", 100);
    setMtime(root, "sub/mid.md", 200);
    setMtime(root, "new.md", 300);
    const all = ok(await call(root, "recent_notes"));
    expect((all.notes as { path: string }[]).map((n) => n.path)).toEqual([
      "new.md",
      "sub/mid.md",
      "old.md",
    ]);
    expect((all.notes as Record<string, unknown>[])[0]).toMatchObject({
      title: "new",
      size: 1,
      modified: new Date(300_000).toISOString(),
    });
    const limited = ok(await call(root, "recent_notes", { limit: 1 }));
    expect((limited.notes as unknown[]).length).toBe(1);
    const sub = ok(await call(root, "recent_notes", { folder: "sub" }));
    expect((sub.notes as { path: string }[]).map((n) => n.path)).toEqual([
      "sub/mid.md",
    ]);
    expect(err(await call(root, "recent_notes", { limit: 101 }))).toContain(
      "limit",
    );
  });
});

describe("get_backlinks", () => {
  it("finds every link form to the target", async () => {
    const root = makeVault({
      "Projects/AIHW.md": "Target links to itself: [[AIHW]]",
      "Projects/Sibling.md": "Same folder [[AIHW]]",
      "Daily/2026-12-01.md":
        "Met about [[Projects/AIHW|the project]]\nunrelated\nsee [[projects/aihw#Plan]] and ![[Projects/AIHW]]",
      "Daily/2026-12-02.md": "Markdown [link](../Projects/AIHW.md)",
      "Root.md": "Encoded [x](Projects/AIHW.md) and [y](Other%20Note.md)",
      "Other/AIHW.md": "a second AIHW note makes the basename ambiguous",
      "Elsewhere.md": "Ambiguous [[AIHW]] from another folder",
      "Block.md": "[[Projects/AIHW^abc]]",
    });
    const result = ok(
      await call(root, "get_backlinks", { path: "Projects/AIHW" }),
    );
    expect(result.path).toBe("Projects/AIHW.md");
    const backlinks = result.backlinks as {
      path: string;
      title: string;
      count: number;
      snippets: string[];
    }[];
    const byPath = Object.fromEntries(backlinks.map((b) => [b.path, b]));
    expect(Object.keys(byPath).sort()).toEqual([
      "Block.md",
      "Daily/2026-12-01.md",
      "Daily/2026-12-02.md",
      "Projects/Sibling.md",
      "Root.md",
    ]);
    expect(byPath["Daily/2026-12-01.md"]?.count).toBe(3);
    expect(byPath["Daily/2026-12-01.md"]?.snippets).toEqual([
      "Met about [[Projects/AIHW|the project]]",
      "see [[projects/aihw#Plan]] and ![[Projects/AIHW]]",
    ]);
    expect(byPath["Daily/2026-12-01.md"]?.title).toBe("2026-12-01");
  });

  it("matches a unique basename from any folder", async () => {
    const root = makeVault({
      "Projects/Unique.md": "target",
      "Daily/x.md": "[[unique]] and [md](Unique.md)",
    });
    const result = ok(await call(root, "get_backlinks", { path: "Unique" }));
    expect(result.backlinks).toMatchObject([{ path: "Daily/x.md", count: 2 }]);
  });

  it("reports a missing target", async () => {
    const root = makeVault({});
    expect(err(await call(root, "get_backlinks", { path: "Nope" }))).toContain(
      "Note not found",
    );
  });
});

describe("read_attachment", () => {
  it("returns images as image content", async () => {
    const root = makeVault({ "img/diagram.png": PNG, "photo.JPG": PNG });
    const result = await call(root, "read_attachment", {
      path: "img/diagram.png",
    });
    expect(result.isError).toBeUndefined();
    expect(result.content).toEqual([
      {
        type: "image",
        data: Buffer.from(PNG).toString("base64"),
        mimeType: "image/png",
      },
    ]);
    const jpg = await call(root, "read_attachment", { path: "photo.JPG" });
    expect(jpg.content[0]).toMatchObject({ mimeType: "image/jpeg" });
  });

  it("resolves bare file names anywhere in the vault", async () => {
    const root = makeVault({
      "img/diagram.png": PNG,
      "a/dup.png": PNG,
      "b/dup.png": PNG,
    });
    const result = await call(root, "read_attachment", {
      path: "Diagram.PNG",
    });
    expect(result.content[0]).toMatchObject({ type: "image" });
    const ambiguous = err(
      await call(root, "read_attachment", { path: "dup.png" }),
    );
    expect(ambiguous).toContain("a/dup.png");
    expect(
      err(await call(root, "read_attachment", { path: "none.png" })),
    ).toContain("not found");
  });

  it("refuses images over 5 MiB", async () => {
    const root = makeVault({
      "big.png": new Uint8Array(5 * 1024 * 1024 + 1),
    });
    expect(
      err(await call(root, "read_attachment", { path: "big.png" })),
    ).toMatch(/too large/);
  });

  it("extracts PDF text, paged", async () => {
    const root = makeVault({ "docs/sample.pdf": SAMPLE_PDF });
    const result = await call(root, "read_attachment", {
      path: "docs/sample.pdf",
    });
    const data = ok(result);
    expect(data).toMatchObject({
      path: "docs/sample.pdf",
      type: "pdf",
      offset: 0,
      nextOffset: null,
    });
    expect(data.content).toContain("quarterly budget review zephyrquill");
    expect(result.content).toHaveLength(2);
    const [meta, page] = result.content;
    expect(JSON.parse(meta?.type === "text" ? meta.text : "")).toEqual({
      path: "docs/sample.pdf",
      size: SAMPLE_PDF.length,
      modified: data.modified,
      totalChars: (data.content as string).length,
      offset: 0,
      nextOffset: null,
    });
    expect(page).toEqual({ type: "text", text: String(data.content) });
    const later = ok(
      await call(root, "read_attachment", {
        path: "sample.pdf",
        offset: 10,
      }),
    );
    expect(String(later.content).startsWith("budget")).toBe(true);
  });

  it("reports a corrupt PDF", async () => {
    const root = makeVault({ "bad.pdf": CORRUPT_PDF });
    expect(
      err(await call(root, "read_attachment", { path: "bad.pdf" })),
    ).toMatch(/^Could not extract text/);
  });

  it("refuses notes and invisible types", async () => {
    const root = makeVault({ "n.md": "x", "x.txt": "y" });
    expect(
      err(await call(root, "read_attachment", { path: "n.md" })),
    ).toContain("read_note");
    expect(
      err(await call(root, "read_attachment", { path: "x.txt" })),
    ).toContain("not found");
  });
});

describe("create_note", () => {
  it("creates a note, appending .md and making folders", async () => {
    const root = makeVault({ "keep.md": "keep" });
    const before = snapshotTree(root);
    const result = ok(
      await call(root, "create_note", {
        path: "New/Deep/Idea",
        content: "# Idea\n",
      }),
    );
    expect(result).toMatchObject({
      path: "New/Deep/Idea.md",
      hash: sha256("# Idea\n"),
      size: 7,
    });
    expect(typeof result.modified).toBe("string");
    expect(readFileSync(join(root, "New/Deep/Idea.md"), "utf8")).toBe(
      "# Idea\n",
    );
    const after = snapshotTree(root);
    expect(after["keep.md"]).toBe(before["keep.md"] as string);
    expect(Object.keys(after).sort()).toEqual([
      "New",
      "New/Deep",
      "New/Deep/Idea.md",
      "keep.md",
    ]);
    expect(tempFiles(root)).toEqual([]);
  });

  it("never overwrites", async () => {
    const root = makeVault({ "Old.md": "original", "pic.png": PNG });
    const before = snapshotTree(root);
    expect(
      err(await call(root, "create_note", { path: "Old.md", content: "x" })),
    ).toContain("already exists");
    expect(
      err(await call(root, "create_note", { path: "Old", content: "x" })),
    ).toContain("already exists");
    expect(snapshotTree(root)).toEqual(before);
  });

  it("lets one of two concurrent creates win", async () => {
    const root = makeVault({});
    const results = await Promise.all([
      call(root, "create_note", { path: "Race", content: "one" }),
      call(root, "create_note", { path: "Race", content: "two" }),
    ]);
    expect(results.filter((r) => !r.isError)).toHaveLength(1);
    expect(textOf(results.find((r) => r.isError)!)).toContain("already exists");
    expect(readdirSync(root)).toEqual(["Race.md"]);
  });

  it("validates path, extension and size", async () => {
    const root = makeVault({});
    expect(
      err(await call(root, "create_note", { path: "a.txt", content: "x" })),
    ).toContain(".md");
    expect(
      err(await call(root, "create_note", { path: ".hidden", content: "x" })),
    ).toMatch(/hidden/);
    expect(
      err(
        await call(root, "create_note", { path: ".obsidian/x", content: "x" }),
      ),
    ).toMatch(/hidden/);
    expect(
      err(
        await call(root, "create_note", {
          path: "big",
          content: "é".repeat(512 * 1024 + 1),
        }),
      ),
    ).toContain("1 MiB");
    expect(err(await call(root, "create_note", { path: "x" }))).toContain(
      "content",
    );
    expect(readdirSync(root)).toEqual([]);
  });

  it("allows dotted names that are not extensions", async () => {
    const root = makeVault({});
    const result = ok(
      await call(root, "create_note", { path: "Release v1.2", content: "" }),
    );
    expect(result.path).toBe("Release v1.2.md");
  });

  it("refuses to create through a symlink leaving the vault", async () => {
    const outside = makeTempDir();
    const root = makeVault({});
    symlinkSync(outside, join(root, "out"));
    expect(
      err(await call(root, "create_note", { path: "out/x", content: "x" })),
    ).toMatch(/outside the vault/);
    expect(readdirSync(outside)).toEqual([]);
  });
});

describe("append_to_note", () => {
  it("appends with a newline separator when needed", async () => {
    const root = makeVault({
      "a/Log.md": "line one",
      "b.md": "ends\n",
      "other.md": "untouched",
    });
    chmodSync(join(root, "a/Log.md"), 0o600);
    const before = snapshotTree(root);
    const result = ok(
      await call(root, "append_to_note", {
        path: "Log",
        hash: sha256("line one"),
        content: "line two\n",
      }),
    );
    const expected = "line one\nline two\n";
    expect(readFileSync(join(root, "a/Log.md"), "utf8")).toBe(expected);
    expect(result).toMatchObject({
      path: "a/Log.md",
      hash: sha256(expected),
      size: expected.length,
    });
    expect(statSync(join(root, "a/Log.md")).mode & 0o777).toBe(0o600);
    ok(
      await call(root, "append_to_note", {
        path: "b.md",
        hash: sha256("ends\n"),
        content: "more",
      }),
    );
    expect(readFileSync(join(root, "b.md"), "utf8")).toBe("ends\nmore");
    const after = snapshotTree(root);
    expect(after["other.md"]).toBe(before["other.md"] as string);
    expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
    expect(tempFiles(root)).toEqual([]);
  });

  it("refuses a stale hash without writing", async () => {
    const root = makeVault({ "n.md": "current" });
    const before = snapshotTree(root);
    expect(
      err(
        await call(root, "append_to_note", {
          path: "n.md",
          hash: sha256("old"),
          content: "x",
        }),
      ),
    ).toContain("hash mismatch");
    expect(snapshotTree(root)).toEqual(before);
  });

  it("validates content and target", async () => {
    const root = makeVault({ "n.md": "x", "pic.png": PNG });
    const hash = sha256("x");
    expect(
      err(await call(root, "append_to_note", { path: "n", hash, content: "" })),
    ).toContain("content");
    expect(
      err(
        await call(root, "append_to_note", {
          path: "n",
          hash,
          content: "a".repeat(1024 * 1024 + 1),
        }),
      ),
    ).toContain("1 MiB");
    expect(
      err(await call(root, "append_to_note", { path: "n", content: "y" })),
    ).toContain("hash");
    expect(
      err(
        await call(root, "append_to_note", {
          path: "missing",
          hash,
          content: "y",
        }),
      ),
    ).toContain("Note not found");
    expect(
      err(
        await call(root, "append_to_note", {
          path: "pic.png",
          hash,
          content: "y",
        }),
      ),
    ).toMatch(/notes/);
  });
});

describe("edit_note", () => {
  const original = "alpha beta\nalpha gamma\n";

  it("replaces one unique occurrence", async () => {
    const root = makeVault({ "n.md": original, "other.md": "o" });
    const before = snapshotTree(root);
    const result = ok(
      await call(root, "edit_note", {
        path: "n",
        hash: sha256(original),
        old_text: "beta",
        new_text: "BETA",
      }),
    );
    const expected = "alpha BETA\nalpha gamma\n";
    expect(readFileSync(join(root, "n.md"), "utf8")).toBe(expected);
    expect(result).toMatchObject({
      path: "n.md",
      hash: sha256(expected),
      size: expected.length,
      replacements: 1,
    });
    expect(snapshotTree(root)["other.md"]).toBe(before["other.md"] as string);
    expect(tempFiles(root)).toEqual([]);
  });

  it("refuses ambiguous edits unless replace_all", async () => {
    const root = makeVault({ "n.md": original });
    const hash = sha256(original);
    expect(
      err(
        await call(root, "edit_note", {
          path: "n",
          hash,
          old_text: "alpha",
          new_text: "x",
        }),
      ),
    ).toContain("2 times");
    expect(readFileSync(join(root, "n.md"), "utf8")).toBe(original);
    const result = ok(
      await call(root, "edit_note", {
        path: "n",
        hash,
        old_text: "alpha",
        new_text: "omega",
        replace_all: true,
      }),
    );
    expect(result.replacements).toBe(2);
    expect(readFileSync(join(root, "n.md"), "utf8")).toBe(
      "omega beta\nomega gamma\n",
    );
  });

  it("reports missing text, stale hashes and oversize results", async () => {
    const root = makeVault({ "n.md": original });
    const hash = sha256(original);
    const before = snapshotTree(root);
    expect(
      err(
        await call(root, "edit_note", {
          path: "n",
          hash,
          old_text: "delta",
          new_text: "x",
        }),
      ),
    ).toContain("not found");
    expect(
      err(
        await call(root, "edit_note", {
          path: "n",
          hash: sha256("stale"),
          old_text: "beta",
          new_text: "x",
        }),
      ),
    ).toContain("hash mismatch");
    expect(
      err(
        await call(root, "edit_note", {
          path: "n",
          hash,
          old_text: "",
          new_text: "x",
        }),
      ),
    ).toContain("old_text");
    expect(
      err(
        await call(root, "edit_note", {
          path: "n",
          hash,
          old_text: "beta",
          new_text: "x".repeat(1024 * 1024),
        }),
      ),
    ).toContain("1 MiB");
    expect(snapshotTree(root)).toEqual(before);
  });
});

describe("sync notice", () => {
  const restarting: SyncSnapshot = {
    ...RUNNING_SYNC,
    state: "restarting",
    message: "The sync process stopped unexpectedly.",
  };

  it("prepends a notice and reports sync state when not running", async () => {
    const root = makeVault({ "n.md": "x" });
    const result = await call(root, "read_note", { path: "n" }, restarting);
    expect(result.content[0]).toEqual({
      type: "text",
      text: "Sync is restarting: The sync process stopped unexpectedly. Results come from the last synced copy.",
    });
    expect(ok(result).sync).toEqual({
      state: "restarting",
      message: "The sync process stopped unexpectedly.",
    });
  });

  it("prepends the notice to errors and images too", async () => {
    const root = makeVault({ "p.png": PNG });
    const stopped: SyncSnapshot = {
      ...RUNNING_SYNC,
      state: "sign_in_required",
      message: null,
    };
    const failure = await call(root, "read_note", { path: "x" }, stopped);
    expect(failure.isError).toBe(true);
    expect(textOf(failure)).toMatch(/^Sync is .+ Results come from the last/);
    const image = await call(
      root,
      "read_attachment",
      { path: "p.png" },
      stopped,
    );
    expect(image.content[0]?.type).toBe("text");
    expect(image.content[1]?.type).toBe("image");
  });

  it("adds nothing while running", async () => {
    const root = makeVault({ "n.md": "x" });
    const result = await call(root, "read_note", { path: "n" });
    expect(result.content).toHaveLength(2);
    expect(result.content[0]).toMatchObject({ type: "text" });
    expect(textOf({ content: [result.content[0]!] })).not.toContain("Sync is");
  });
});

describe("unexpected failures", () => {
  it("are reported generically and logged without content", async () => {
    const root = makeVault({ "locked/n.md": "secret content" });
    chmodSync(join(root, "locked"), 0o000);
    const spy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await call(root, "list_folder", { path: "locked" });
      expect(err(result)).toMatch(/try again/);
      expect(spy).toHaveBeenCalled();
      expect(JSON.stringify(spy.mock.calls)).not.toContain("secret content");
    } finally {
      spy.mockRestore();
      chmodSync(join(root, "locked"), 0o700);
    }
  });
});
