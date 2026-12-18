/**
 * Obsidian tags of a note: inline `#tag` and `#tag/child` outside code,
 * plus frontmatter `tags:` (or `tag:`) as a YAML block list, a flow list
 * or a comma/space separated string. Tags are compared lowercased and
 * without the leading "#".
 */

/** A note's frontmatter and body. */
export interface NoteParts {
  /** The YAML between the opening and closing "---" lines, or null. */
  frontmatter: string | null;
  /** Everything after the frontmatter. */
  body: string;
}

/**
 * Split a note into frontmatter and body. Frontmatter must start on the
 * very first line ("---") and end at the next "---" or "..." line.
 *
 * @param content - the note's text
 * @returns its parts
 */
export function splitFrontmatter(content: string): NoteParts {
  const text = content.startsWith("\uFEFF") ? content.slice(1) : content;
  const opening = /^---[ \t]*\r?\n/.exec(text);
  if (opening === null) return { frontmatter: null, body: content };
  const closing = /^(?:---|\.\.\.)[ \t]*$/m;
  const rest = text.slice(opening[0].length);
  const end = closing.exec(rest);
  if (end === null) return { frontmatter: null, body: content };
  return {
    frontmatter: rest.slice(0, end.index),
    body: rest.slice(end.index + end[0].length),
  };
}

/** Normalise one tag value: unquoted, without "#", lowercased. */
function cleanTag(raw: string): string {
  return raw
    .trim()
    .replace(/^["']|["']$/g, "")
    .trim()
    .replace(/^#/, "")
    .replace(/\/+$/, "")
    .toLowerCase();
}

/** Split a frontmatter tag string on commas and whitespace. */
function splitTagList(value: string): string[] {
  return value
    .split(/[,\s]+/)
    .map(cleanTag)
    .filter((t) => t !== "");
}

/**
 * Tags listed in frontmatter under `tags:` or `tag:`.
 *
 * @param frontmatter - the YAML text
 * @returns the tags, normalised
 */
export function frontmatterTags(frontmatter: string): string[] {
  const lines = frontmatter.split(/\r?\n/);
  const tags: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const key = /^(tags?)[ \t]*:[ \t]*(.*)$/i.exec(lines[i] ?? "");
    if (key === null) continue;
    const value = (key[2] ?? "").trim();
    if (value.startsWith("[")) {
      tags.push(...splitTagList(value.replace(/^\[|\]$/g, "")));
    } else if (value !== "") {
      tags.push(...splitTagList(value));
    } else {
      while (i + 1 < lines.length) {
        const item = /^[ \t]*-[ \t]*(.*)$/.exec(lines[i + 1] ?? "");
        if (item === null) {
          if ((lines[i + 1] ?? "").trim() !== "") break;
        } else {
          tags.push(...splitTagList(item[1] ?? ""));
        }
        i++;
      }
    }
  }
  return tags;
}

/**
 * The note body with fenced code blocks, code spans, wikilinks and link
 * targets blanked out, leaving only text where an inline tag can occur.
 *
 * @param body - the note body
 * @returns the prose lines
 */
function proseOnly(body: string): string {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of body.split(/\r?\n/)) {
    const marker = /^[ \t]*(`{3,}|~{3,})/.exec(line);
    if (fence !== null) {
      if (
        marker !== null &&
        marker[1]?.[0] === fence[0] &&
        (marker[1]?.length ?? 0) >= fence.length
      ) {
        fence = null;
      }
      continue;
    }
    if (marker !== null) {
      fence = marker[1] ?? null;
      continue;
    }
    out.push(
      line
        .replace(/(`+)[^`]*?\1/g, " ")
        .replace(/\[\[[^\]]*\]\]/g, " ")
        .replace(/\]\([^)]*\)/g, "]"),
    );
  }
  return out.join("\n");
}

/** An inline tag: "#" not preceded by a word character, "#", "&", "/" or "\". */
const INLINE_TAG = /(?<![\p{L}\p{N}_&#/\\])#([\p{L}\p{N}_\-/]+)/gu;

/**
 * Every tag of a note (inline and frontmatter), normalised.
 *
 * @param content - the note's text
 * @returns lowercased tags without "#"
 */
export function noteTags(content: string): Set<string> {
  const { frontmatter, body } = splitFrontmatter(content);
  const tags = new Set(
    frontmatter === null ? [] : frontmatterTags(frontmatter),
  );
  for (const match of proseOnly(body).matchAll(INLINE_TAG)) {
    const tag = cleanTag(match[1] ?? "");
    if (/\D/.test(tag.replace(/\//g, ""))) tags.add(tag);
  }
  return tags;
}

/**
 * Whether a note's tags include a tag or one of its children
 * (`#project` matches `#project/aihw`), case-insensitively.
 *
 * @param tags - the note's tags from {@link noteTags}
 * @param wanted - the tag asked for, "#" optional
 * @returns true when it matches
 */
export function hasTag(tags: ReadonlySet<string>, wanted: string): boolean {
  const tag = cleanTag(wanted);
  if (tag === "") return false;
  for (const t of tags) {
    if (t === tag || t.startsWith(`${tag}/`)) return true;
  }
  return false;
}
