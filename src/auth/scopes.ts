/**
 * The two OAuth scopes notes-mcp grants. `notes.read` is needed for every
 * MCP tool and is always part of a grant; `notes.write` additionally
 * allows the tools that create or change notes.
 */

/** Read the vault: needed for every tool. */
export const SCOPE_READ = "notes.read";

/** Create and edit notes. */
export const SCOPE_WRITE = "notes.write";

/** Every scope, in display order. */
export const ALL_SCOPES: readonly string[] = [SCOPE_READ, SCOPE_WRITE];

/**
 * Split a space-separated scope string into a set (empty items dropped).
 *
 * @param scope - e.g. "notes.read notes.write"
 * @returns the scopes
 */
export function parseScope(scope: string | null | undefined): Set<string> {
  return new Set((scope ?? "").split(" ").filter((item) => item !== ""));
}

/**
 * Join scopes in the canonical order of {@link ALL_SCOPES}, dropping
 * unknown ones.
 *
 * @param scopes - scopes to format
 * @returns the space-separated scope string
 */
export function formatScope(scopes: Iterable<string>): string {
  const set = new Set(scopes);
  return ALL_SCOPES.filter((scope) => set.has(scope)).join(" ");
}

/**
 * Whether every scope in a requested string is one notes-mcp knows.
 *
 * @param scope - space-separated scopes
 * @returns true when all are known
 */
export function areKnownScopes(scope: string): boolean {
  return [...parseScope(scope)].every((item) => ALL_SCOPES.includes(item));
}
