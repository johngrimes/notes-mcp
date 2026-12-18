/**
 * OAuth 2.1 authorization server routes for MCP clients, mounted at "/":
 *
 * - RFC 9728 protected resource metadata and RFC 8414 authorization
 *   server metadata under `/.well-known/`;
 * - `POST /oauth/register`: open RFC 7591 dynamic registration of public
 *   (`none`) and confidential (`client_secret_basic`/`_post`) clients;
 * - `GET /oauth/authorize`: validates the request and hands the user to
 *   the consent page (`/authorize?request=<id>`, the web routes), which
 *   creates the grant and the code;
 * - `POST /oauth/token`: authorization code (PKCE S256) and rotating
 *   refresh token grants; reuse of a code or refresh token revokes the
 *   grant;
 * - `POST /oauth/revoke`: RFC 7009 revocation of a whole grant.
 *
 * Codes and tokens are opaque and stored only as SHA-256 hashes.
 */
import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppConfig } from "../config";
import {
  createOAuthAccessToken,
  createOAuthAuthorizationRequest,
  createOAuthClient,
  createOAuthRefreshToken,
  deleteOAuthGrant,
  getOAuthAccessToken,
  getOAuthClient,
  getOAuthCode,
  getOAuthGrant,
  getOAuthRefreshToken,
  markOAuthCodeUsed,
  markOAuthRefreshTokenUsed,
} from "../db/repository";
import type { OAuthClient, TokenEndpointAuthMethod } from "../db/repository";
import type { ServerEnv } from "../env";
import {
  ALL_SCOPES,
  SCOPE_READ,
  areKnownScopes,
  formatScope,
  parseScope,
} from "../auth/scopes";
import { isRecord } from "../mcp/protocol";
import { audit } from "../log";
import { authenticateClient } from "../oauth/clientAuth";
import {
  authorizationServerMetadata,
  isAllowedRedirectUri,
  protectedResourceMetadata,
} from "../oauth/metadata";
import {
  ACCESS_TOKEN_TTL_SECONDS,
  AUTHORIZATION_REQUEST_TTL_SECONDS,
  REFRESH_TOKEN_TTL_SECONDS,
  appendQuery,
  generateSecret,
  hashSecret,
  verifyPkceS256,
} from "../oauth/secrets";
import { clientAddress, createRateLimiter } from "../security/rateLimit";
import type { RateLimit } from "../security/rateLimit";

/** Maximum number of redirect URIs one client may register. */
const MAX_REDIRECT_URIS = 10;

/** Maximum client name length, after trimming. */
const MAX_CLIENT_NAME_LENGTH = 100;

/** Name given to a client that does not declare one. */
const DEFAULT_CLIENT_NAME = "Unnamed client";

/** A PKCE S256 challenge: base64url SHA-256 (43 characters). */
const CODE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** Longest `state` accepted at /oauth/authorize (it is stored). */
const MAX_STATE_LENGTH = 1024;

/**
 * Largest body accepted by the unauthenticated POST endpoints. A maximal
 * registration (10 redirect URIs of 2048 characters, about 20.5 KiB of
 * JSON, plus a 100-character name) fits.
 */
const MAX_BODY_BYTES = 32 * 1024;

/** Registration rate per client address. */
const REGISTER_RATE: RateLimit = { perMinute: 10, burst: 10 };

/** Token endpoint rate per client address. */
const TOKEN_RATE: RateLimit = { perMinute: 60, burst: 30 };

/** Client authentication methods a client may register. */
const AUTH_METHODS: Record<string, TokenEndpointAuthMethod> = {
  none: "none",
  client_secret_basic: "client_secret_basic",
  client_secret_post: "client_secret_post",
};

/** Grant types a client may register. */
const GRANT_TYPES = ["authorization_code", "refresh_token"];

/** Dependencies for {@link oauthRoutes}. */
export interface OAuthRouteDeps {
  config: AppConfig;
  db: Database;
  /** Clock in epoch milliseconds (tests); defaults to Date.now. */
  now?: () => number;
  /**
   * Render a full HTML error page, for authorization errors that must not
   * redirect (unknown client or unregistered redirect URI).
   */
  renderError: (title: string, message: string) => string;
}

/** A successful token endpoint response. */
interface TokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
}

/**
 * Build an RFC 6749 JSON error response.
 *
 * @param c - Hono context
 * @param error - OAuth error code
 * @param description - human-readable description
 * @param status - HTTP status (400 unless given)
 * @returns the JSON response
 */
function oauthError(
  c: Context<ServerEnv>,
  error: string,
  description: string,
  status: 400 | 401 | 413 | 429 = 400,
): Response {
  return c.json({ error, error_description: description }, status);
}

/**
 * Read a form-encoded (or JSON) request body as string parameters;
 * non-string values and unparseable bodies yield no parameters.
 *
 * @param c - Hono context
 * @returns the string-valued parameters
 */
async function readParams(
  c: Context<ServerEnv>,
): Promise<Record<string, string>> {
  let body: unknown;
  try {
    const type = c.req.header("content-type") ?? "";
    body = type.includes("application/json")
      ? await c.req.json()
      : await c.req.parseBody();
  } catch {
    return {};
  }
  const params: Record<string, string> = {};
  if (body && typeof body === "object" && !Array.isArray(body)) {
    for (const [key, value] of Object.entries(body)) {
      if (typeof value === "string") params[key] = value;
    }
  }
  return params;
}

/**
 * Validate optional registration metadata that must name a subset of
 * allowed values.
 *
 * @param value - the registered value
 * @param allowed - values it may contain
 * @param required - a value it must contain
 * @returns true when absent, or a list of allowed strings containing
 *   `required`
 */
function isValidList(
  value: unknown,
  allowed: readonly string[],
  required: string,
): boolean {
  return (
    value === undefined ||
    (Array.isArray(value) &&
      value.every(
        (item) => typeof item === "string" && allowed.includes(item),
      ) &&
      value.includes(required))
  );
}

/**
 * Create the OAuth authorization server routes.
 *
 * @param deps - configuration, database, optional clock and error page
 * @returns a Hono app to mount at "/"
 */
export function oauthRoutes(deps: OAuthRouteDeps): Hono<ServerEnv> {
  const { config, db, renderError } = deps;
  const now = deps.now ?? Date.now;
  const issuer = config.publicOrigin;
  const resource = config.mcpResource;
  const app = new Hono<ServerEnv>();

  /**
   * Rate-limit a route per client address with a 429 RFC 6749-style body.
   *
   * @param limit - refill rate and burst
   * @returns the middleware
   */
  const rateLimit = (limit: RateLimit): MiddlewareHandler<ServerEnv> => {
    const limiter = createRateLimiter(limit, now);
    return async (c, next) => {
      const wait = limiter.take(clientAddress(c, config.trustProxy));
      if (wait !== null) {
        c.header("Retry-After", String(wait));
        return oauthError(
          c,
          "too_many_requests",
          `Too many requests. Try again in ${wait} seconds.`,
          429,
        );
      }
      await next();
    };
  };

  // Anonymous endpoints must not accept unbounded bodies (stored rows,
  // memory): over-limit requests get 413 with an RFC 6749-style body.
  const limitBody = bodyLimit({
    maxSize: MAX_BODY_BYTES,
    onError: (c) =>
      oauthError(
        c,
        "invalid_request",
        `Request body exceeds ${MAX_BODY_BYTES} bytes`,
        413,
      ),
  });

  /**
   * Answer a failed client authentication (RFC 6749 §5.2).
   *
   * @param c - Hono context
   * @param basicAttempted - whether the client tried HTTP Basic
   * @returns 401 invalid_client
   */
  const invalidClient = (
    c: Context<ServerEnv>,
    basicAttempted: boolean,
  ): Response => {
    if (basicAttempted) {
      c.header("WWW-Authenticate", 'Basic realm="notes-mcp"');
    }
    return oauthError(c, "invalid_client", "Client authentication failed", 401);
  };

  /**
   * Issue a fresh access and refresh token pair on a grant.
   *
   * @param grantId - grant the tokens belong to
   * @param scope - the grant's scope
   * @param at - issue time in epoch milliseconds
   * @returns the token response body
   */
  const issueTokens = (
    grantId: string,
    scope: string,
    at: number,
  ): TokenResponse => {
    const accessToken = generateSecret();
    const refreshToken = generateSecret();
    createOAuthAccessToken(db, {
      tokenHash: hashSecret(accessToken),
      grantId,
      expiresAt: new Date(at + ACCESS_TOKEN_TTL_SECONDS * 1000).toISOString(),
    });
    createOAuthRefreshToken(db, {
      tokenHash: hashSecret(refreshToken),
      grantId,
      expiresAt: new Date(at + REFRESH_TOKEN_TTL_SECONDS * 1000).toISOString(),
    });
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: refreshToken,
      scope,
    };
  };

  /**
   * Revoke a grant after a code or refresh token was presented again.
   *
   * @param grantId - the grant to delete
   * @param client - the presenting client
   * @param reason - "code_reuse" or "refresh_reuse"
   */
  const revokeOnReuse = (
    grantId: string,
    client: OAuthClient,
    reason: string,
  ): void => {
    deleteOAuthGrant(db, grantId);
    audit("token_revoke", { reason, clientId: client.clientId, grantId });
  };

  app.get("/.well-known/oauth-protected-resource", (c) =>
    c.json(protectedResourceMetadata(config)),
  );
  app.get("/.well-known/oauth-protected-resource/mcp", (c) =>
    c.json(protectedResourceMetadata(config)),
  );
  app.get("/.well-known/oauth-authorization-server", (c) =>
    c.json(authorizationServerMetadata(config)),
  );

  app.post(
    "/oauth/register",
    rateLimit(REGISTER_RATE),
    limitBody,
    async (c) => {
      let metadata: unknown;
      try {
        metadata = await c.req.json();
      } catch {
        return oauthError(c, "invalid_client_metadata", "Body must be JSON");
      }
      if (!isRecord(metadata)) {
        return oauthError(
          c,
          "invalid_client_metadata",
          "Body must be a JSON object",
        );
      }
      const uris = metadata.redirect_uris;
      if (
        !Array.isArray(uris) ||
        uris.length < 1 ||
        uris.length > MAX_REDIRECT_URIS ||
        !uris.every(
          (uri): uri is string =>
            typeof uri === "string" && isAllowedRedirectUri(uri),
        )
      ) {
        return oauthError(
          c,
          "invalid_redirect_uri",
          `redirect_uris must list 1-${MAX_REDIRECT_URIS} https (or loopback http) URLs without fragments`,
        );
      }
      const rawMethod =
        metadata.token_endpoint_auth_method ?? "client_secret_basic";
      const method =
        typeof rawMethod === "string" && Object.hasOwn(AUTH_METHODS, rawMethod)
          ? AUTH_METHODS[rawMethod]
          : undefined;
      if (!method) {
        return oauthError(
          c,
          "invalid_client_metadata",
          "token_endpoint_auth_method must be none, client_secret_basic or client_secret_post",
        );
      }
      if (
        !isValidList(metadata.grant_types, GRANT_TYPES, "authorization_code")
      ) {
        return oauthError(
          c,
          "invalid_client_metadata",
          "grant_types may only list authorization_code and refresh_token, and must include authorization_code",
        );
      }
      if (
        metadata.response_types !== undefined &&
        !(
          Array.isArray(metadata.response_types) &&
          metadata.response_types.length === 1 &&
          metadata.response_types[0] === "code"
        )
      ) {
        return oauthError(
          c,
          "invalid_client_metadata",
          'response_types must be ["code"]',
        );
      }
      const rawName = metadata.client_name;
      if (rawName !== undefined && typeof rawName !== "string") {
        return oauthError(
          c,
          "invalid_client_metadata",
          "client_name must be a string",
        );
      }
      const name = (rawName ?? "").trim();
      if (name.length > MAX_CLIENT_NAME_LENGTH) {
        return oauthError(
          c,
          "invalid_client_metadata",
          `client_name must be at most ${MAX_CLIENT_NAME_LENGTH} characters`,
        );
      }
      const at = now();
      const secret = method === "none" ? null : generateSecret();
      const client = createOAuthClient(db, {
        clientId: randomUUID(),
        clientName: name || DEFAULT_CLIENT_NAME,
        redirectUris: uris,
        tokenEndpointAuthMethod: method,
        clientSecretHash: secret === null ? null : hashSecret(secret),
        createdAt: new Date(at).toISOString(),
      });
      audit("client_register", { clientId: client.clientId, method });
      return c.json(
        {
          client_id: client.clientId,
          client_id_issued_at: Math.floor(at / 1000),
          client_name: client.clientName,
          redirect_uris: client.redirectUris,
          // The server supports exactly these for every client.
          grant_types: GRANT_TYPES,
          response_types: ["code"],
          token_endpoint_auth_method: method,
          ...(secret === null
            ? {}
            : { client_secret: secret, client_secret_expires_at: 0 }),
        },
        201,
      );
    },
  );

  // Until the client and redirect URI are verified nothing may redirect
  // (it would be an open redirector): those errors are an HTML page.
  app.get("/oauth/authorize", (c) => {
    const q = c.req.query();
    const client = q.client_id ? getOAuthClient(db, q.client_id) : null;
    if (!client) {
      return c.html(
        renderError(
          "Authorisation failed",
          "The app that sent you here isn't registered. Go back to it and try connecting again.",
        ),
        400,
      );
    }
    const redirectUri = q.redirect_uri;
    if (!redirectUri || !client.redirectUris.includes(redirectUri)) {
      return c.html(
        renderError(
          "Authorisation failed",
          "The app that sent you here gave a return address it didn't register. Go back to it and try connecting again.",
        ),
        400,
      );
    }
    // An oversized state is the invalid parameter, so it is not echoed.
    const stateOk = q.state === undefined || q.state.length <= MAX_STATE_LENGTH;
    const fail = (error: string, description: string) =>
      c.redirect(
        appendQuery(redirectUri, {
          error,
          error_description: description,
          state: stateOk ? q.state : undefined,
          iss: issuer,
        }),
        302,
      );
    if (!stateOk) {
      return fail(
        "invalid_request",
        `state must be at most ${MAX_STATE_LENGTH} characters`,
      );
    }
    if (q.response_type !== "code") {
      return fail("unsupported_response_type", "response_type must be code");
    }
    if (
      !q.code_challenge ||
      !CODE_CHALLENGE_PATTERN.test(q.code_challenge) ||
      q.code_challenge_method !== "S256"
    ) {
      return fail(
        "invalid_request",
        "A PKCE code_challenge with code_challenge_method S256 is required",
      );
    }
    if (q.resource === undefined || q.resource === "") {
      return fail("invalid_request", "resource is required");
    }
    if (q.resource !== resource) {
      return fail("invalid_target", `resource must be ${resource}`);
    }
    const requested = q.scope ?? "";
    if (!areKnownScopes(requested)) {
      return fail(
        "invalid_scope",
        "scope may only be notes.read and notes.write",
      );
    }
    const scopes = parseScope(requested);
    const scope =
      scopes.size === 0
        ? formatScope(ALL_SCOPES)
        : formatScope([...scopes, SCOPE_READ]);
    const at = now();
    const request = createOAuthAuthorizationRequest(db, {
      id: generateSecret(),
      clientId: client.clientId,
      redirectUri,
      state: q.state ?? null,
      codeChallenge: q.code_challenge,
      resource,
      scope,
      createdAt: new Date(at).toISOString(),
      expiresAt: new Date(
        at + AUTHORIZATION_REQUEST_TTL_SECONDS * 1000,
      ).toISOString(),
    });
    return c.redirect(
      `/authorize?request=${encodeURIComponent(request.id)}`,
      302,
    );
  });

  app.post(
    "/oauth/token",
    async (c, next) => {
      // Token responses, errors and 429s alike must never be cached.
      c.header("Cache-Control", "no-store");
      c.header("Pragma", "no-cache");
      await next();
    },
    rateLimit(TOKEN_RATE),
    limitBody,
    async (c) => {
      const params = await readParams(c);
      const auth = authenticateClient(
        db,
        c.req.header("authorization"),
        params,
      );
      if (!auth.ok) return invalidClient(c, auth.basicAttempted);
      const { client } = auth;
      const at = now();
      const iso = new Date(at).toISOString();
      if (params.resource !== undefined && params.resource !== resource) {
        return oauthError(c, "invalid_target", `resource must be ${resource}`);
      }

      if (params.grant_type === "authorization_code") {
        const { code, redirect_uri, code_verifier } = params;
        if (!code || !redirect_uri || !code_verifier) {
          return oauthError(
            c,
            "invalid_request",
            "code, redirect_uri and code_verifier are required",
          );
        }
        const codeHash = hashSecret(code);
        const stored = getOAuthCode(db, codeHash);
        const grant = stored ? getOAuthGrant(db, stored.grantId) : null;
        if (!stored || !grant || grant.clientId !== client.clientId) {
          return oauthError(c, "invalid_grant", "Invalid authorization code");
        }
        if (stored.usedAt) {
          // A replayed code may have leaked: revoke everything it issued.
          revokeOnReuse(grant.id, client, "code_reuse");
          return oauthError(
            c,
            "invalid_grant",
            "Authorization code already used",
          );
        }
        if (
          stored.expiresAt <= iso ||
          stored.redirectUri !== redirect_uri ||
          (params.resource !== undefined &&
            params.resource !== stored.resource) ||
          !verifyPkceS256(code_verifier, stored.codeChallenge)
        ) {
          return oauthError(c, "invalid_grant", "Invalid authorization code");
        }
        const tokens = db.transaction(() =>
          markOAuthCodeUsed(db, codeHash, iso)
            ? issueTokens(grant.id, grant.scope, at)
            : null,
        )();
        if (!tokens) {
          return oauthError(
            c,
            "invalid_grant",
            "Authorization code already used",
          );
        }
        audit("token_issue", {
          clientId: client.clientId,
          grantId: grant.id,
          grantType: "authorization_code",
        });
        return c.json(tokens);
      }

      if (params.grant_type === "refresh_token") {
        const { refresh_token } = params;
        if (!refresh_token) {
          return oauthError(c, "invalid_request", "refresh_token is required");
        }
        const tokenHash = hashSecret(refresh_token);
        const stored = getOAuthRefreshToken(db, tokenHash);
        const grant = stored ? getOAuthGrant(db, stored.grantId) : null;
        if (!stored || !grant || grant.clientId !== client.clientId) {
          return oauthError(c, "invalid_grant", "Invalid refresh token");
        }
        if (stored.usedAt) {
          // Reuse of a rotated refresh token: assume theft, revoke the family.
          revokeOnReuse(grant.id, client, "refresh_reuse");
          return oauthError(c, "invalid_grant", "Refresh token already used");
        }
        if (stored.expiresAt <= iso) {
          return oauthError(c, "invalid_grant", "Invalid refresh token");
        }
        const granted = parseScope(grant.scope);
        if (
          params.scope !== undefined &&
          ![...parseScope(params.scope)].every((item) => granted.has(item))
        ) {
          return oauthError(
            c,
            "invalid_scope",
            "scope may not exceed what was granted",
          );
        }
        const tokens = db.transaction(() =>
          markOAuthRefreshTokenUsed(db, tokenHash, iso)
            ? issueTokens(grant.id, grant.scope, at)
            : null,
        )();
        if (!tokens) {
          return oauthError(c, "invalid_grant", "Refresh token already used");
        }
        audit("token_issue", {
          clientId: client.clientId,
          grantId: grant.id,
          grantType: "refresh_token",
        });
        return c.json(tokens);
      }

      if (!params.grant_type) {
        return oauthError(c, "invalid_request", "grant_type is required");
      }
      return oauthError(
        c,
        "unsupported_grant_type",
        "grant_type must be authorization_code or refresh_token",
      );
    },
  );

  // RFC 7009: a token presented by the client that owns it revokes the
  // whole grant (access and refresh tokens alike); otherwise a quiet 200.
  app.post("/oauth/revoke", limitBody, async (c) => {
    const params = await readParams(c);
    const auth = authenticateClient(db, c.req.header("authorization"), params);
    if (!auth.ok) return invalidClient(c, auth.basicAttempted);
    const { token } = params;
    if (token) {
      const tokenHash = hashSecret(token);
      const grantId =
        getOAuthAccessToken(db, tokenHash)?.grantId ??
        getOAuthRefreshToken(db, tokenHash)?.grantId;
      const grant = grantId ? getOAuthGrant(db, grantId) : null;
      if (grant && grant.clientId === auth.client.clientId) {
        deleteOAuthGrant(db, grant.id);
        audit("token_revoke", {
          reason: "client_request",
          clientId: grant.clientId,
          grantId: grant.id,
        });
      }
    }
    return c.body(null, 200);
  });

  return app;
}
