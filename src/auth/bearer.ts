/**
 * Bearer-token authentication for `/mcp`.
 *
 * An access token (issued by /oauth/token) is looked up by its SHA-256
 * hash; it must be unexpired and its grant and user must still exist
 * (revoking a grant or deleting a user cascades its tokens away). The
 * user's email must still be on the allowlist, and the grant must carry
 * `notes.read`. Failures carry RFC 6750 / RFC 9728 challenges so MCP
 * clients can discover the authorization server.
 */
import type { Database } from "bun:sqlite";
import type { MiddlewareHandler } from "hono";
import type { AppConfig } from "../config";
import {
  getOAuthAccessToken,
  getOAuthGrant,
  getUserById,
  touchOAuthGrant,
} from "../db/repository";
import type { ServerEnv } from "../env";
import { bearerChallenge } from "../oauth/metadata";
import { hashSecret } from "../oauth/secrets";
import { SCOPE_READ, parseScope } from "./scopes";

/** `Authorization: Bearer <token>`, scheme case-insensitive. */
const BEARER_PATTERN = /^Bearer[ ]+(\S+)\s*$/i;

/** Dependencies for {@link requireBearer}. */
export interface BearerDeps {
  config: AppConfig;
  db: Database;
  /** Clock in epoch milliseconds (tests); defaults to Date.now. */
  now?: () => number;
}

/**
 * Middleware: validate `Authorization: Bearer <access token>`, set the
 * `user` and `grant` variables and record the grant's use.
 *
 * - No bearer token: 401 with the bare challenge.
 * - Unknown, expired or revoked token, or a deleted user: 401 with
 *   `error="invalid_token"`.
 * - User no longer on the allowlist: 403 `account_not_allowed`.
 * - Grant without `notes.read`: 403 with an `insufficient_scope`
 *   challenge.
 *
 * @param deps - configuration, database and optional clock
 * @returns a Hono middleware handler
 */
export function requireBearer(deps: BearerDeps): MiddlewareHandler<ServerEnv> {
  const { config, db } = deps;
  const now = deps.now ?? Date.now;
  return async (c, next) => {
    const match = BEARER_PATTERN.exec(c.req.header("authorization") ?? "");
    if (!match) {
      c.header("WWW-Authenticate", bearerChallenge(config));
      return c.json(
        { error: "A bearer token is required", code: "unauthorized" },
        401,
      );
    }
    const at = new Date(now()).toISOString();
    const token = getOAuthAccessToken(db, hashSecret(match[1] ?? ""));
    const grant =
      token && token.expiresAt > at ? getOAuthGrant(db, token.grantId) : null;
    const user = grant ? getUserById(db, grant.userId) : null;
    if (!grant || !user) {
      c.header(
        "WWW-Authenticate",
        bearerChallenge(config, { error: "invalid_token" }),
      );
      return c.json(
        {
          error: "The access token is invalid or has expired",
          code: "invalid_token",
        },
        401,
      );
    }
    if (!config.allowedEmails.has(user.email)) {
      return c.json(
        {
          error: "This account is no longer allowed to use notes-mcp",
          code: "account_not_allowed",
        },
        403,
      );
    }
    if (!parseScope(grant.scope).has(SCOPE_READ)) {
      c.header(
        "WWW-Authenticate",
        bearerChallenge(config, {
          error: "insufficient_scope",
          scope: SCOPE_READ,
        }),
      );
      return c.json(
        {
          error: "This access token does not allow reading notes",
          code: "insufficient_scope",
        },
        403,
      );
    }
    touchOAuthGrant(db, grant.id, at);
    c.set("user", user);
    c.set("grant", grant);
    await next();
  };
}
