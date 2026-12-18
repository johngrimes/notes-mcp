/**
 * Client authentication at the token and revocation endpoints, by the
 * method each client registered (RFC 6749 §2.3.1, RFC 7591 §2):
 *
 * - `none` (public): `client_id` parameter only; any secret is refused.
 * - `client_secret_basic`: HTTP Basic with the form-urlencoded client id
 *   and secret; nothing else.
 * - `client_secret_post`: `client_id` and `client_secret` parameters.
 *
 * Secrets are compared as SHA-256 hashes in constant time. A client may
 * use only one method per request.
 */
import type { Database } from "bun:sqlite";
import type { OAuthClient } from "../db/repository";
import { getOAuthClient } from "../db/repository";
import { constantTimeEqual, hashSecret } from "./secrets";

/** Outcome of authenticating a client. */
export type ClientAuthResult =
  | { ok: true; client: OAuthClient }
  /** `basicAttempted`: answer with a `WWW-Authenticate: Basic` challenge. */
  | { ok: false; basicAttempted: boolean };

/** `Authorization: Basic <credentials>`, scheme case-insensitive. */
const BASIC_PATTERN = /^Basic[ ]+(\S*)\s*$/i;

/**
 * Decode one form-urlencoded Basic credential component.
 *
 * @param value - encoded component
 * @returns the decoded value, or null when malformed
 */
function decodeFormComponent(value: string): string | null {
  try {
    return decodeURIComponent(value.replace(/\+/g, " "));
  } catch {
    return null;
  }
}

/**
 * Parse HTTP Basic client credentials (RFC 6749 §2.3.1).
 *
 * @param encoded - the base64 credentials after "Basic "
 * @returns the client id and secret, or null when malformed
 */
function parseBasic(encoded: string): { id: string; secret: string } | null {
  const decoded = Buffer.from(encoded, "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  if (colon < 0) return null;
  const id = decodeFormComponent(decoded.slice(0, colon));
  const secret = decodeFormComponent(decoded.slice(colon + 1));
  return id && secret !== null ? { id, secret } : null;
}

/**
 * Whether a presented secret matches a client's stored hash.
 *
 * @param client - the client
 * @param secret - presented secret
 * @returns true when the client has a secret and it matches
 */
function secretMatches(client: OAuthClient, secret: string): boolean {
  return (
    client.clientSecretHash !== null &&
    constantTimeEqual(hashSecret(secret), client.clientSecretHash)
  );
}

/**
 * Authenticate the client making a token or revocation request.
 *
 * @param db - database connection
 * @param authorization - the request's Authorization header, if any
 * @param params - the request's string parameters
 * @returns the authenticated client, or a failure
 */
export function authenticateClient(
  db: Database,
  authorization: string | undefined,
  params: Record<string, string>,
): ClientAuthResult {
  const postedSecret = params.client_secret || undefined;
  const basicMatch = BASIC_PATTERN.exec(authorization ?? "");
  if (basicMatch) {
    const fail: ClientAuthResult = { ok: false, basicAttempted: true };
    const credentials = parseBasic(basicMatch[1] ?? "");
    if (
      !credentials ||
      postedSecret !== undefined ||
      (params.client_id !== undefined && params.client_id !== credentials.id)
    ) {
      return fail;
    }
    const client = getOAuthClient(db, credentials.id);
    return client &&
      client.tokenEndpointAuthMethod === "client_secret_basic" &&
      secretMatches(client, credentials.secret)
      ? { ok: true, client }
      : fail;
  }

  const fail: ClientAuthResult = { ok: false, basicAttempted: false };
  const client = params.client_id ? getOAuthClient(db, params.client_id) : null;
  if (!client) return fail;
  switch (client.tokenEndpointAuthMethod) {
    case "none":
      return postedSecret === undefined ? { ok: true, client } : fail;
    case "client_secret_post":
      return postedSecret !== undefined && secretMatches(client, postedSecret)
        ? { ok: true, client }
        : fail;
    case "client_secret_basic":
      return fail;
  }
}
