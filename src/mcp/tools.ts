/**
 * The vault tools served at `/mcp`: `list_folder`, `read_note`,
 * `search_notes`, `recent_notes`, `get_backlinks` and `read_attachment`
 * read the caller's synced Obsidian vault; `create_note`,
 * `append_to_note` and `edit_note` change notes (they need the
 * `notes.write` scope, enforced by the route).
 *
 * Paths are validated and contained by `vault/paths.ts` before any
 * filesystem call (constitution IV); writes go through `vault/write.ts`
 * (constitution V). Failures are tool results with `isError: true` and a
 * message the model can act on; when sync is not running, every result
 * starts with a notice saying the vault may be stale.
 */
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { errorCode, isVaultFailure, vaultFailure } from "../vault/errors";
import { listFolder, NOTE_KINDS, sha256Hex, walkVault } from "../vault/files";
import { findBacklinks } from "../vault/links";
import {
  baseName,
  containedPath,
  ensureContainedFolder,
  extensionOf,
  noteTitle,
  parentOf,
  imageMimeType,
  parseVaultPath,
} from "../vault/paths";
import { extractPdfText } from "../vault/pdf";
import { resolveAttachment, resolveNote } from "../vault/resolve";
import { parseQuery, searchNotes } from "../vault/search";
import { decodeLossy, decodeStrict, pageText } from "../vault/text";
import {
  createFileExclusive,
  HASH_MISMATCH_MESSAGE,
  replaceFileChecked,
} from "../vault/write";
import type { SyncState } from "../obsidian/types";
import type {
  ToolDefinition,
  ToolResult,
  ToolSet,
  VaultContext,
} from "./protocol";

/** Most entries one `list_folder` call returns. */
export const LIST_MAX_ENTRIES = 1000;

/** Characters of text per `read_note`/`read_attachment` page, at most. */
export const READ_PAGE_CHARS = 100_000;

/** Largest image `read_attachment` returns, in bytes (5 MiB). */
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;

/** Largest PDF `read_attachment` extracts, in bytes (25 MiB). */
export const PDF_MAX_BYTES = 25 * 1024 * 1024;

/** Largest note content the write tools accept or produce (1 MiB). */
export const WRITE_MAX_BYTES = 1024 * 1024;

/** Largest note `read_note` reads, in bytes (10 MiB). */
export const NOTE_READ_MAX_BYTES = 10 * 1024 * 1024;

/** Longest `search_notes` query, in characters. */
const QUERY_MAX_CHARS = 1000;

/** Annotations for tools that only read. */
const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

/** Annotations for tools that add to the vault without changing text. */
const ADDITIVE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

/** Annotations for tools that change existing text. */
const EDITING = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
} as const;

/** The note `path` argument shared by tools that accept bare names. */
const NOTE_PATH_SCHEMA = {
  type: "string",
  description:
    'Vault-relative note path, ".md" optional ("Projects/Plan.md"), or a bare note name like a wikilink ("Plan").',
};

/** The `hash` argument of the editing tools. */
const HASH_SCHEMA = {
  type: "string",
  description:
    "The note's hash from your latest read_note (or from the last write). The change is refused if the note changed since.",
};

/** The optional `folder` argument restricting a scan. */
const FOLDER_SCHEMA = {
  type: "string",
  description:
    'Only include notes in this folder and its subfolders ("" for the whole vault).',
};

/** Server instructions returned by `initialize`. */
const INSTRUCTIONS =
  "notes-mcp gives you the user's Obsidian vault, kept in sync with Obsidian Sync. " +
  'Paths are vault-relative, use "/" between folders and never start with "/"; ' +
  '"" is the vault root for folder arguments. Notes are Markdown (.md) files. ' +
  "read_note, get_backlinks, append_to_note and edit_note also accept a bare note " +
  'name, as in a wikilink ("Project plan"), and read_attachment a bare file name ' +
  '("diagram.png"). Images and PDFs are attachments, read with read_attachment. ' +
  "Hidden folders (such as .obsidian) and other file types are not available. " +
  "To change a note, read it first and pass the hash read_note returned to " +
  "append_to_note or edit_note; if the note changed since, the change is refused, " +
  "so read it again and retry. create_note never replaces an existing note. " +
  "Nothing is deleted, renamed or moved. The tools that change notes are only " +
  "available when the user granted write access.";

/** Every tool's definition, in listing order. */
const DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: "list_folder",
    title: "List folder",
    description:
      "List the subfolders, notes and attachments (images and PDFs) directly inside a vault folder, sorted by name. Returns at most 1000 entries.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            'Folder path relative to the vault root; "" (default) is the root.',
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "read_note",
    title: "Read note",
    description:
      "Read a note's Markdown (including frontmatter) with its hash, needed to change it. Long notes are paged: pass nextOffset as offset to continue.",
    inputSchema: {
      type: "object",
      properties: {
        path: NOTE_PATH_SCHEMA,
        offset: {
          type: "integer",
          minimum: 0,
          default: 0,
          description: "Character offset to start from.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: READ_PAGE_CHARS,
          default: READ_PAGE_CHARS,
          description: "Most characters to return.",
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "search_notes",
    title: "Search notes",
    description:
      'Search note paths and text. Every word and "quoted phrase" must occur (case-insensitive). Results rank notes with the words in their path or title first, then by matches, then newest. Filter by folder and by tag (inline #tags and frontmatter tags; a tag also matches its child tags). With a tag, the query may be empty to list every tagged note, newest first.',
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: 'Words and "quoted phrases" to find.',
        },
        folder: FOLDER_SCHEMA,
        tag: {
          type: "string",
          description:
            'Only notes with this tag ("#" optional), e.g. "project".',
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          default: 20,
          description: "Most results to return.",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "recent_notes",
    title: "Recent notes",
    description: "List the most recently modified notes, newest first.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          default: 20,
          description: "Most notes to return.",
        },
        folder: FOLDER_SCHEMA,
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "get_backlinks",
    title: "Get backlinks",
    description:
      "List the notes that link to a note (wikilinks, embeds and Markdown links), with the lines containing the links.",
    inputSchema: {
      type: "object",
      properties: { path: NOTE_PATH_SCHEMA },
      required: ["path"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "read_attachment",
    title: "Read attachment",
    description:
      "Read an image (PNG, JPEG, GIF or WebP, up to 5 MiB) as an image, or a PDF (up to 25 MiB) as extracted text, paged like read_note.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            'Vault-relative attachment path, or a bare file name as in an embed ("diagram.png").',
        },
        offset: {
          type: "integer",
          minimum: 0,
          default: 0,
          description: "For PDFs: character offset to start from.",
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "create_note",
    title: "Create note",
    description:
      'Create a new note (".md" is added if missing), creating missing folders. Never replaces an existing note: to change one, read it and use edit_note or append_to_note.',
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            'Vault-relative path of the new note, e.g. "Projects/Plan".',
        },
        content: {
          type: "string",
          description: "The note's Markdown (at most 1 MiB).",
        },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
    annotations: ADDITIVE,
  },
  {
    name: "append_to_note",
    title: "Append to note",
    description:
      "Add text to the end of a note (on a new line). Needs the hash from your latest read_note.",
    inputSchema: {
      type: "object",
      properties: {
        path: NOTE_PATH_SCHEMA,
        hash: HASH_SCHEMA,
        content: {
          type: "string",
          description: "Markdown to append (at most 1 MiB).",
        },
      },
      required: ["path", "hash", "content"],
      additionalProperties: false,
    },
    annotations: ADDITIVE,
  },
  {
    name: "edit_note",
    title: "Edit note",
    description:
      "Replace exact text in a note. old_text must occur exactly once unless replace_all is true. Needs the hash from your latest read_note.",
    inputSchema: {
      type: "object",
      properties: {
        path: NOTE_PATH_SCHEMA,
        hash: HASH_SCHEMA,
        old_text: {
          type: "string",
          description:
            "The exact text to replace, with enough context to be unique.",
        },
        new_text: {
          type: "string",
          description: "The replacement text.",
        },
        replace_all: {
          type: "boolean",
          default: false,
          description: "Replace every occurrence instead of exactly one.",
        },
      },
      required: ["path", "hash", "old_text", "new_text"],
      additionalProperties: false,
    },
    annotations: EDITING,
  },
];

/** What a tool returns on success: structured data and optional text. */
interface ToolOutput {
  /** Structured result (the sync state is added by {@link callTool}). */
  data?: Record<string, unknown>;
  /** Content items; defaults to the data as pretty JSON. */
  content?: ToolResult["content"];
}

/** A tool implementation. */
type Handler = (
  vault: VaultContext,
  args: Record<string, unknown>,
) => Promise<ToolOutput>;

/**
 * Read an optional integer argument within bounds.
 *
 * @throws a vault failure naming the argument and its range
 */
function integerArg(
  args: Record<string, unknown>,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const value = args[name];
  if (value === undefined) return fallback;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    throw vaultFailure(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

/**
 * Read a string argument.
 *
 * @throws a vault failure when it is missing (if required) or not a string
 */
function stringArg(
  args: Record<string, unknown>,
  name: string,
  required: true,
): string;
function stringArg(
  args: Record<string, unknown>,
  name: string,
  required: false,
): string | undefined;
function stringArg(
  args: Record<string, unknown>,
  name: string,
  required: boolean,
): string | undefined {
  const value = args[name];
  if (value === undefined && !required) return undefined;
  if (typeof value !== "string") {
    throw vaultFailure(`${name} is required and must be a string`);
  }
  return value;
}

/**
 * UTF-8 bytes of note content within {@link WRITE_MAX_BYTES}.
 *
 * @throws a vault failure when larger
 */
function contentBytes(text: string, what: string): Uint8Array {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > WRITE_MAX_BYTES) {
    throw vaultFailure(
      `${what} is ${bytes.length} bytes; the limit is 1 MiB (${WRITE_MAX_BYTES} bytes)`,
    );
  }
  return bytes;
}

/**
 * The text content of one page: first the metadata as JSON (most
 * clients show the model only `content`, and editing needs the hash),
 * then the page with a line saying how to read on when more remains.
 */
function pagedContent(
  tool: string,
  metadata: Record<string, unknown> & {
    offset: number;
    nextOffset: number | null;
    totalChars: number;
  },
  page: string,
): ToolResult["content"] {
  const { offset, nextOffset, totalChars } = metadata;
  const footer =
    nextOffset === null
      ? ""
      : `\n\n[Showing characters ${offset}–${nextOffset} of ${totalChars}. Call ${tool} with offset=${nextOffset} to read on.]`;
  return [
    { type: "text", text: JSON.stringify(metadata, null, 2) },
    { type: "text", text: `${page}${footer}` },
  ];
}

/** Metadata of a file just written. */
async function writtenFile(
  path: string,
  real: string,
  bytes: Uint8Array,
): Promise<Record<string, unknown>> {
  const s = await stat(real);
  return {
    path,
    hash: sha256Hex(bytes),
    modified: new Date(s.mtimeMs).toISOString(),
    size: s.size,
  };
}

/** `list_folder`: one folder's direct visible contents. */
const listFolderTool: Handler = async (vault, args) => {
  const path = parseVaultPath(args.path, "path", true);
  const listing = await listFolder(vault.vaultRoot, path, LIST_MAX_ENTRIES);
  return { data: { path, ...listing } };
};

/** `read_note`: one page of a note with its hash. */
const readNoteTool: Handler = async (vault, args) => {
  const offset = integerArg(args, "offset", 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = integerArg(args, "limit", READ_PAGE_CHARS, 1, READ_PAGE_CHARS);
  const note = await resolveNote(vault.vaultRoot, args.path);
  const tooLarge = (size: number): Error =>
    vaultFailure(
      `"${note.path}" is too large to read (${size} bytes; notes are limited to 10 MiB). Ask the user to split it into smaller notes.`,
    );
  if (note.size > NOTE_READ_MAX_BYTES) throw tooLarge(note.size);
  const bytes = await readFile(note.real);
  if (bytes.length > NOTE_READ_MAX_BYTES) throw tooLarge(bytes.length);
  const text = decodeLossy(bytes);
  if (offset > text.length) {
    throw vaultFailure(
      `offset ${offset} is beyond the end of the note (${text.length} characters)`,
    );
  }
  const page = pageText(text, offset, limit);
  const metadata = {
    path: note.path,
    title: noteTitle(note.path),
    size: bytes.length,
    modified: new Date(note.mtimeMs).toISOString(),
    hash: sha256Hex(bytes),
    totalChars: text.length,
    offset,
    nextOffset: page.nextOffset,
  };
  return {
    data: { ...metadata, content: page.content },
    content: pagedContent("read_note", metadata, page.content),
  };
};

/** `search_notes`: a full scan of the notes in scope. */
const searchNotesTool: Handler = async (vault, args) => {
  const query = stringArg(args, "query", true);
  if (query.length > QUERY_MAX_CHARS) {
    throw vaultFailure(`query must be at most ${QUERY_MAX_CHARS} characters`);
  }
  const folder = parseVaultPath(args.folder, "folder", true);
  const rawTag = stringArg(args, "tag", false)?.trim().replace(/^#/, "");
  const tag = rawTag === undefined || rawTag === "" ? null : rawTag;
  const limit = integerArg(args, "limit", 20, 1, 50);
  const terms = parseQuery(query);
  if (terms.length === 0 && tag === null) {
    throw vaultFailure(
      "query must contain at least one word or phrase (or give a tag to list tagged notes)",
    );
  }
  const outcome = await searchNotes(vault.vaultRoot, {
    terms,
    folder,
    tag,
    limit,
  });
  return { data: { ...outcome } };
};

/** `recent_notes`: newest notes by modification time. */
const recentNotesTool: Handler = async (vault, args) => {
  const limit = integerArg(args, "limit", 20, 1, 100);
  const folder = parseVaultPath(args.folder, "folder", true);
  const notes = (await walkVault(vault.vaultRoot, folder, NOTE_KINDS))
    .sort((a, b) => b.mtimeMs - a.mtimeMs || (a.path < b.path ? -1 : 1))
    .slice(0, limit)
    .map((n) => ({
      path: n.path,
      title: noteTitle(n.path),
      size: n.size,
      modified: new Date(n.mtimeMs).toISOString(),
    }));
  return { data: { notes } };
};

/** `get_backlinks`: notes linking to a note. */
const getBacklinksTool: Handler = async (vault, args) => {
  const note = await resolveNote(vault.vaultRoot, args.path);
  const backlinks = await findBacklinks(vault.vaultRoot, note.path);
  return { data: { path: note.path, backlinks } };
};

/** `read_attachment`: an image, or a PDF's text paged. */
const readAttachmentTool: Handler = async (vault, args) => {
  const offset = integerArg(args, "offset", 0, 0, Number.MAX_SAFE_INTEGER);
  const { info, kind } = await resolveAttachment(vault.vaultRoot, args.path);
  const max = kind === "image" ? IMAGE_MAX_BYTES : PDF_MAX_BYTES;
  const tooLarge = (size: number): Error =>
    vaultFailure(
      `"${info.path}" is too large to read (${size} bytes; the limit for ${kind === "image" ? "images is 5" : "PDFs is 25"} MiB)`,
    );
  if (info.size > max) throw tooLarge(info.size);
  const bytes = await readFile(info.real);
  if (bytes.length > max) throw tooLarge(bytes.length);
  if (kind === "image") {
    return {
      content: [
        {
          type: "image",
          data: Buffer.from(bytes).toString("base64"),
          mimeType: imageMimeType(extensionOf(info.path)) ?? "image/png",
        },
      ],
    };
  }
  const text = await extractPdfText(bytes);
  if (text === null) {
    throw vaultFailure(
      `Could not extract text from "${info.path}" (the PDF may be corrupt or password-protected)`,
    );
  }
  if (offset > text.length) {
    throw vaultFailure(
      `offset ${offset} is beyond the end of the text (${text.length} characters)`,
    );
  }
  const page = pageText(text, offset, READ_PAGE_CHARS);
  const metadata = {
    path: info.path,
    size: bytes.length,
    modified: new Date(info.mtimeMs).toISOString(),
    totalChars: text.length,
    offset,
    nextOffset: page.nextOffset,
  };
  return {
    data: { ...metadata, type: "pdf", content: page.content },
    content: pagedContent("read_attachment", metadata, page.content),
  };
};

/** A file extension other than ".md": a dot then 1-5 characters with a letter. */
const OTHER_EXTENSION = /\.(?=[a-z0-9]*[a-z])[a-z0-9]{1,5}$/i;

/** `create_note`: a new note that must not exist yet. */
const createNoteTool: Handler = async (vault, args) => {
  const given = parseVaultPath(args.path, "path", false);
  const content = stringArg(args, "content", true);
  if (!/\.md$/i.test(given) && OTHER_EXTENSION.test(baseName(given))) {
    throw vaultFailure(
      `create_note only creates notes (.md files); "${given}" has another extension`,
    );
  }
  const path = parseVaultPath(
    /\.md$/i.test(given) ? given : `${given}.md`,
    "path",
    false,
  );
  const bytes = contentBytes(content, "content");
  const exists = `A note already exists at "${path}"; read it and use edit_note or append_to_note`;
  if ((await containedPath(vault.vaultRoot, path)) !== null) {
    throw vaultFailure(exists);
  }
  const dir = await ensureContainedFolder(vault.vaultRoot, parentOf(path));
  const name = baseName(path);
  if (!(await createFileExclusive(dir, name, bytes))) {
    throw vaultFailure(exists);
  }
  return { data: await writtenFile(path, join(dir, name), bytes) };
};

/**
 * The note an editing tool targets, read and checked against the
 * caller's hash.
 */
async function readForChange(
  vault: VaultContext,
  args: Record<string, unknown>,
): Promise<{ path: string; real: string; bytes: Uint8Array; hash: string }> {
  const hash = stringArg(args, "hash", true);
  const note = await resolveNote(vault.vaultRoot, args.path);
  const bytes = await readFile(note.real);
  if (sha256Hex(bytes) !== hash) throw vaultFailure(HASH_MISMATCH_MESSAGE);
  return { path: note.path, real: note.real, bytes, hash };
}

/** `append_to_note`: add text at the end, on a new line. */
const appendToNoteTool: Handler = async (vault, args) => {
  const content = stringArg(args, "content", true);
  if (content === "") throw vaultFailure("content must not be empty");
  const added = contentBytes(content, "content");
  const note = await readForChange(vault, args);
  const needsNewline =
    note.bytes.length > 0 && note.bytes[note.bytes.length - 1] !== 0x0a;
  const separator = needsNewline ? new Uint8Array([0x0a]) : new Uint8Array();
  const next = new Uint8Array(
    note.bytes.length + separator.length + added.length,
  );
  next.set(note.bytes, 0);
  next.set(separator, note.bytes.length);
  next.set(added, note.bytes.length + separator.length);
  await replaceFileChecked(note.real, next, note.hash);
  return { data: await writtenFile(note.path, note.real, next) };
};

/** `edit_note`: replace exact text, once or everywhere. */
const editNoteTool: Handler = async (vault, args) => {
  const oldText = stringArg(args, "old_text", true);
  const newText = stringArg(args, "new_text", true);
  const replaceAll = args.replace_all ?? false;
  if (oldText === "") throw vaultFailure("old_text must not be empty");
  if (typeof replaceAll !== "boolean") {
    throw vaultFailure("replace_all must be true or false");
  }
  const note = await readForChange(vault, args);
  const text = decodeStrict(note.bytes);
  if (text === null) {
    throw vaultFailure(
      `"${note.path}" is not valid UTF-8 text, so it cannot be edited safely`,
    );
  }
  const parts = text.split(oldText);
  const count = parts.length - 1;
  if (count === 0) {
    throw vaultFailure(
      `old_text was not found in "${note.path}"; read the note again and copy the exact text to replace`,
    );
  }
  if (count > 1 && !replaceAll) {
    throw vaultFailure(
      `old_text occurs ${count} times in "${note.path}"; include more surrounding text to make it unique, or set replace_all to true`,
    );
  }
  const bytes = contentBytes(parts.join(newText), "The edited note");
  await replaceFileChecked(note.real, bytes, note.hash);
  return {
    data: {
      ...(await writtenFile(note.path, note.real, bytes)),
      replacements: count,
    },
  };
};

/** Tool implementations by name. */
const HANDLERS: Record<string, Handler> = {
  list_folder: listFolderTool,
  read_note: readNoteTool,
  search_notes: searchNotesTool,
  recent_notes: recentNotesTool,
  get_backlinks: getBacklinksTool,
  read_attachment: readAttachmentTool,
  create_note: createNoteTool,
  append_to_note: appendToNoteTool,
  edit_note: editNoteTool,
};

/** How each sync state reads in "Sync is …". */
const SYNC_STATE_TEXT: Record<SyncState, string> = {
  not_connected: "not connected",
  running: "running",
  restarting: "restarting",
  sign_in_required: "paused until you sign in again",
  over_quota: "stopped because the vault is over its storage quota",
  stopped: "stopped",
};

/**
 * The notice prepended to results while sync is not running.
 *
 * @param vault - the caller's vault
 * @returns the notice, or null while sync runs
 */
function syncNotice(vault: VaultContext): string | null {
  const { state, message } = vault.sync;
  if (state === "running") return null;
  const detail = message?.trim().replace(/\.+$/, "");
  return `Sync is ${SYNC_STATE_TEXT[state]}${detail ? `: ${detail}` : ""}. Results come from the last synced copy.`;
}

/** Describe an unexpected error for the log without its message. */
function describeError(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  const code = errorCode(error);
  const frames = (error.stack ?? "").split("\n").slice(1, 6).join("\n");
  return `${error.name}${code ? ` (${code})` : ""}\n${frames}`;
}

/**
 * Run one tool. Never throws: user-facing failures become error results
 * with their message, unexpected errors are logged (without content) and
 * reported generically.
 *
 * @param vault - the caller's vault
 * @param name - tool name
 * @param args - tool arguments
 * @returns the tool result, with the sync notice when sync is not running
 */
async function callTool(
  vault: VaultContext,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  let result: ToolResult;
  try {
    const handler = HANDLERS[name];
    if (handler === undefined) throw vaultFailure(`Unknown tool: ${name}`);
    const output = await handler(vault, args);
    const data =
      output.data === undefined
        ? undefined
        : {
            ...output.data,
            sync: { state: vault.sync.state, message: vault.sync.message },
          };
    result = {
      content: output.content ?? [
        { type: "text", text: JSON.stringify(data, null, 2) },
      ],
      ...(data === undefined ? {} : { structuredContent: data }),
    };
  } catch (error) {
    let text: string;
    if (isVaultFailure(error)) {
      text = error.message;
    } else if (errorCode(error) === "ENOENT") {
      text =
        "The file disappeared while it was being used (sync may have just moved or deleted it); list the folder and try again";
    } else {
      console.error(`notes-mcp tool ${name} failed: ${describeError(error)}`);
      text = "The vault could not be read or written; try again later";
    }
    result = { content: [{ type: "text", text }], isError: true };
  }
  const notice = syncNotice(vault);
  if (notice === null) return result;
  return {
    ...result,
    content: [{ type: "text", text: notice }, ...result.content],
  };
}

/** The vault tools served at `/mcp`. */
export const NOTES_TOOLS: ToolSet = {
  definitions: DEFINITIONS,
  writeToolNames: new Set(["create_note", "append_to_note", "edit_note"]),
  instructions: INSTRUCTIONS,
  call: callTool,
};
