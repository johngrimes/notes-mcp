/**
 * Secrets and lifetimes shared by the authorization server
 * (`routes/oauth.ts`), the consent page (`web/`) and the bearer check.
 * Every secret is 32 random bytes in base64url and is stored only as its
 * SHA-256 hex digest. PKCE is S256 only.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** Access token lifetime: one hour. */
export const ACCESS_TOKEN_TTL_SECONDS = 3600;

/** Refresh token lifetime, renewed on every rotation: 30 days. */
export const REFRESH_TOKEN_TTL_SECONDS = 30 * 86400;

/** Authorization code lifetime: 60 seconds, single use. */
export const AUTHORIZATION_CODE_TTL_SECONDS = 60;

/** Pending consent request lifetime: 10 minutes. */
export const AUTHORIZATION_REQUEST_TTL_SECONDS = 600;

/** A never-granted client is swept a day after registering. */
export const NEVER_GRANTED_CLIENT_TTL_SECONDS = 86400;

/** A client with no grants is swept 30 days after its last grant. */
export const UNUSED_CLIENT_TTL_SECONDS = 30 * 86400;

/** RFC 7636 code verifier: 43-128 unreserved characters. */
const CODE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;

/**
 * Generate an opaque secret (session, code, token or client secret).
 *
 * @returns 32 random bytes as a 43-character base64url string
 */
export function generateSecret(): string {
  return randomBytes(32).toString("base64url");
}

/**
 * Hash a secret for storage and lookup.
 *
 * @param value - the raw secret
 * @returns its lowercase SHA-256 hex digest
 */
export function hashSecret(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Compare two strings in constant time (for equal lengths).
 *
 * @param a - first value
 * @param b - second value
 * @returns whether they are equal
 */
export function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Compute the PKCE S256 challenge for a verifier (RFC 7636 §4.2).
 *
 * @param verifier - code verifier
 * @returns base64url(SHA-256(verifier)) without padding
 */
export function pkceS256Challenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

/**
 * Verify a PKCE S256 code verifier against the stored challenge in
 * constant time. Malformed verifiers are rejected.
 *
 * @param verifier - verifier presented at the token endpoint
 * @param challenge - challenge stored at authorization
 * @returns true when the verifier is well formed and matches
 */
export function verifyPkceS256(verifier: string, challenge: string): boolean {
  return (
    CODE_VERIFIER_PATTERN.test(verifier) &&
    constantTimeEqual(pkceS256Challenge(verifier), challenge)
  );
}

/**
 * Append query parameters to an absolute URI, keeping its existing query.
 *
 * @param uri - absolute URI (a registered redirect URI)
 * @param params - parameters to add; null and undefined are skipped
 * @returns the URI with the parameters appended
 */
export function appendQuery(
  uri: string,
  params: Record<string, string | null | undefined>,
): string {
  const url = new URL(uri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== null && value !== undefined) {
      url.searchParams.append(key, value);
    }
  }
  return url.toString();
}
