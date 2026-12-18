/**
 * Checks that keep the pages' forms and redirects safe: the same-origin
 * rule for every POST, the CSRF token of session-bound forms, and the
 * validation of `next` return paths.
 */
import { constantTimeEqual } from "../oauth/secrets";

/**
 * Validate a `next` return path: it must be a same-origin relative path
 * (starting with "/" but not "//"), with no backslash and no control
 * characters (browsers drop tabs and newlines, which could turn "/\t/x"
 * into "//x").
 *
 * @param raw - the requested path
 * @returns the path, or null when it is missing or unsafe
 */
export function safeNext(raw: string | null | undefined): string | null {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//")) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\\\u0000-\u001f\u007f]/.test(raw)) return null;
  return raw;
}

/**
 * Whether a POST comes from the app's own origin: its `Origin` header must
 * equal the public origin; without one, the `Referer`'s origin must.
 * Neither header means refusal.
 *
 * @param headers - the request's Origin and Referer headers
 * @param publicOrigin - the app's origin, e.g. "https://notes.example"
 * @returns true when the request is same-origin
 */
export function isSameOriginRequest(
  headers: { origin: string | undefined; referer: string | undefined },
  publicOrigin: string,
): boolean {
  if (headers.origin !== undefined) return headers.origin === publicOrigin;
  if (headers.referer === undefined) return false;
  try {
    return new URL(headers.referer).origin === publicOrigin;
  } catch {
    return false;
  }
}

/**
 * Whether a form's CSRF field matches the session's token.
 *
 * @param expected - the session's CSRF token
 * @param given - the submitted `csrf` field
 * @returns true when they are equal
 */
export function csrfMatches(
  expected: string,
  given: string | undefined,
): boolean {
  return (
    given !== undefined && given !== "" && constantTimeEqual(expected, given)
  );
}
