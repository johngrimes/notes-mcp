/**
 * Data access for every table: plain functions over a `bun:sqlite`
 * connection returning plain objects. No business rules live here beyond
 * what the SQL itself expresses; callers hash secrets before they arrive.
 */
import type { Database } from "bun:sqlite";

/** A user: one allowlisted Obsidian account that has signed in. */
export interface User {
  id: string;
  /** Lowercased Obsidian account email. */
  email: string;
  createdAt: string;
  lastSignInAt: string;
  /** Connected remote vault id, or null before one is picked. */
  vaultId: string | null;
  vaultName: string | null;
  /** Directory name of the synced copy inside the user's directory. */
  vaultDir: string | null;
  vaultConnectedAt: string | null;
  /** Whether `ob` reported the Obsidian session as no longer valid. */
  obsidianSignInRequired: boolean;
}

/** A web session. */
export interface Session {
  tokenHash: string;
  userId: string;
  csrfToken: string;
  createdAt: string;
  expiresAt: string;
}

/** How a client authenticates at the token endpoint. */
export type TokenEndpointAuthMethod =
  "none" | "client_secret_basic" | "client_secret_post";

/** A dynamically registered OAuth client. */
export interface OAuthClient {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  tokenEndpointAuthMethod: TokenEndpointAuthMethod;
  /** SHA-256 hex of the client secret; null for public clients. */
  clientSecretHash: string | null;
  createdAt: string;
  lastGrantedAt: string | null;
}

/** A pending authorization awaiting the user's consent. */
export interface OAuthAuthorizationRequest {
  id: string;
  clientId: string;
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
  resource: string;
  /** Space-separated requested scopes. */
  scope: string;
  createdAt: string;
  expiresAt: string;
}

/** An approved consent: the family every code and token belongs to. */
export interface OAuthGrant {
  id: string;
  userId: string;
  clientId: string;
  /** Space-separated granted scopes. */
  scope: string;
  createdAt: string;
  lastUsedAt: string | null;
}

/** A grant with its client's display details, for the account page. */
export interface OAuthGrantWithClient extends OAuthGrant {
  clientName: string;
  redirectUris: string[];
}

/** A stored authorization code. */
export interface OAuthCode {
  codeHash: string;
  grantId: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
  expiresAt: string;
  usedAt: string | null;
}

/** A stored access token. */
export interface OAuthAccessToken {
  tokenHash: string;
  grantId: string;
  expiresAt: string;
}

/** A stored refresh token. */
export interface OAuthRefreshToken {
  tokenHash: string;
  grantId: string;
  expiresAt: string;
  usedAt: string | null;
}

type UserRow = Omit<User, "obsidianSignInRequired"> & {
  obsidianSignInRequired: number;
};

type ClientRow = Omit<OAuthClient, "redirectUris"> & { redirectUris: string };

/**
 * @param row - a users row
 * @returns the user
 */
function toUser(row: UserRow): User {
  return { ...row, obsidianSignInRequired: row.obsidianSignInRequired === 1 };
}

/**
 * @param row - an oauth_clients row
 * @returns the client
 */
function toClient(row: ClientRow): OAuthClient {
  return { ...row, redirectUris: JSON.parse(row.redirectUris) as string[] };
}

// ---------------------------------------------------------------- users

/**
 * @param db - database connection
 * @param id - user id
 * @returns the user, or null
 */
export function getUserById(db: Database, id: string): User | null {
  const row = db
    .query("SELECT * FROM users WHERE id = ?")
    .get(id) as UserRow | null;
  return row ? toUser(row) : null;
}

/**
 * @param db - database connection
 * @param email - email address (matched lowercased)
 * @returns the user, or null
 */
export function getUserByEmail(db: Database, email: string): User | null {
  const row = db
    .query("SELECT * FROM users WHERE email = ?")
    .get(email.toLowerCase()) as UserRow | null;
  return row ? toUser(row) : null;
}

/**
 * Record a successful Obsidian sign-in: create the user on first sign-in,
 * otherwise update `lastSignInAt`. Either way the "sign-in required" flag
 * is cleared.
 *
 * @param db - database connection
 * @param input - lowercased email, a new id to use if the user is new, and
 *   the sign-in time
 * @returns the user and whether it was created now
 */
export function recordSignIn(
  db: Database,
  input: { email: string; newId: string; at: string },
): { user: User; created: boolean } {
  const email = input.email.toLowerCase();
  const existing = getUserByEmail(db, email);
  if (existing) {
    db.query(
      "UPDATE users SET lastSignInAt = ?, obsidianSignInRequired = 0 WHERE id = ?",
    ).run(input.at, existing.id);
    return { user: getUserById(db, existing.id) as User, created: false };
  }
  db.query(
    "INSERT INTO users (id, email, createdAt, lastSignInAt) VALUES (?, ?, ?, ?)",
  ).run(input.newId, email, input.at, input.at);
  return { user: getUserById(db, input.newId) as User, created: true };
}

/**
 * Connect a remote vault to a user, replacing any previous one.
 *
 * @param db - database connection
 * @param userId - user id
 * @param vault - remote vault id and name, local directory name, time
 */
export function setUserVault(
  db: Database,
  userId: string,
  vault: { vaultId: string; vaultName: string; vaultDir: string; at: string },
): void {
  db.query(
    "UPDATE users SET vaultId = ?, vaultName = ?, vaultDir = ?, vaultConnectedAt = ? WHERE id = ?",
  ).run(vault.vaultId, vault.vaultName, vault.vaultDir, vault.at, userId);
}

/**
 * Set or clear the flag recording that the Obsidian session expired.
 *
 * @param db - database connection
 * @param userId - user id
 * @param required - whether the user must sign in again
 */
export function setObsidianSignInRequired(
  db: Database,
  userId: string,
  required: boolean,
): void {
  db.query("UPDATE users SET obsidianSignInRequired = ? WHERE id = ?").run(
    required ? 1 : 0,
    userId,
  );
}

/**
 * @param db - database connection
 * @returns every user with a connected vault
 */
export function listUsersWithVault(db: Database): User[] {
  return (
    db
      .query("SELECT * FROM users WHERE vaultDir IS NOT NULL ORDER BY email")
      .all() as UserRow[]
  ).map(toUser);
}

/**
 * Delete a user; sessions, grants, codes and tokens cascade.
 *
 * @param db - database connection
 * @param userId - user id
 */
export function deleteUser(db: Database, userId: string): void {
  db.query("DELETE FROM users WHERE id = ?").run(userId);
}

// ------------------------------------------------------------- sessions

/**
 * @param db - database connection
 * @param session - the session to store
 */
export function createSessionRecord(db: Database, session: Session): void {
  db.query(
    "INSERT INTO sessions (tokenHash, userId, csrfToken, createdAt, expiresAt) VALUES (?, ?, ?, ?, ?)",
  ).run(
    session.tokenHash,
    session.userId,
    session.csrfToken,
    session.createdAt,
    session.expiresAt,
  );
}

/**
 * @param db - database connection
 * @param tokenHash - SHA-256 hex of the session token
 * @returns the session, or null
 */
export function getSessionByTokenHash(
  db: Database,
  tokenHash: string,
): Session | null {
  return db
    .query("SELECT * FROM sessions WHERE tokenHash = ?")
    .get(tokenHash) as Session | null;
}

/**
 * @param db - database connection
 * @param tokenHash - SHA-256 hex of the session token
 */
export function deleteSession(db: Database, tokenHash: string): void {
  db.query("DELETE FROM sessions WHERE tokenHash = ?").run(tokenHash);
}

/**
 * @param db - database connection
 * @param nowIso - current time
 * @returns how many sessions were deleted
 */
export function deleteExpiredSessions(db: Database, nowIso: string): number {
  return db.query("DELETE FROM sessions WHERE expiresAt <= ?").run(nowIso)
    .changes;
}

// -------------------------------------------------------- oauth clients

/**
 * @param db - database connection
 * @param client - the client to store
 * @returns the stored client
 */
export function createOAuthClient(
  db: Database,
  client: Omit<OAuthClient, "lastGrantedAt">,
): OAuthClient {
  db.query(
    "INSERT INTO oauth_clients (clientId, clientName, redirectUris, tokenEndpointAuthMethod, clientSecretHash, createdAt) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(
    client.clientId,
    client.clientName,
    JSON.stringify(client.redirectUris),
    client.tokenEndpointAuthMethod,
    client.clientSecretHash,
    client.createdAt,
  );
  return { ...client, lastGrantedAt: null };
}

/**
 * @param db - database connection
 * @param clientId - client id
 * @returns the client, or null
 */
export function getOAuthClient(
  db: Database,
  clientId: string,
): OAuthClient | null {
  const row = db
    .query("SELECT * FROM oauth_clients WHERE clientId = ?")
    .get(clientId) as ClientRow | null;
  return row ? toClient(row) : null;
}

// ------------------------------------------------ authorization requests

/**
 * @param db - database connection
 * @param request - the pending request
 * @returns the stored request
 */
export function createOAuthAuthorizationRequest(
  db: Database,
  request: OAuthAuthorizationRequest,
): OAuthAuthorizationRequest {
  db.query(
    "INSERT INTO oauth_authorization_requests (id, clientId, redirectUri, state, codeChallenge, resource, scope, createdAt, expiresAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    request.id,
    request.clientId,
    request.redirectUri,
    request.state,
    request.codeChallenge,
    request.resource,
    request.scope,
    request.createdAt,
    request.expiresAt,
  );
  return request;
}

/**
 * @param db - database connection
 * @param id - request id
 * @returns the request (expired or not), or null
 */
export function getOAuthAuthorizationRequest(
  db: Database,
  id: string,
): OAuthAuthorizationRequest | null {
  return db
    .query("SELECT * FROM oauth_authorization_requests WHERE id = ?")
    .get(id) as OAuthAuthorizationRequest | null;
}

/**
 * Delete a pending request (consumed by Allow or Deny).
 *
 * @param db - database connection
 * @param id - request id
 * @returns whether a row was deleted (false: already consumed)
 */
export function deleteOAuthAuthorizationRequest(
  db: Database,
  id: string,
): boolean {
  return (
    db.query("DELETE FROM oauth_authorization_requests WHERE id = ?").run(id)
      .changes > 0
  );
}

// --------------------------------------------------------------- grants

/**
 * Create a grant and stamp the client's `lastGrantedAt`.
 *
 * @param db - database connection
 * @param grant - the grant to store
 * @returns the stored grant
 */
export function createOAuthGrant(
  db: Database,
  grant: Omit<OAuthGrant, "lastUsedAt">,
): OAuthGrant {
  db.transaction(() => {
    db.query(
      "INSERT INTO oauth_grants (id, userId, clientId, scope, createdAt) VALUES (?, ?, ?, ?, ?)",
    ).run(grant.id, grant.userId, grant.clientId, grant.scope, grant.createdAt);
    db.query(
      "UPDATE oauth_clients SET lastGrantedAt = ? WHERE clientId = ?",
    ).run(grant.createdAt, grant.clientId);
  })();
  return { ...grant, lastUsedAt: null };
}

/**
 * @param db - database connection
 * @param id - grant id
 * @returns the grant, or null
 */
export function getOAuthGrant(db: Database, id: string): OAuthGrant | null {
  return db
    .query("SELECT * FROM oauth_grants WHERE id = ?")
    .get(id) as OAuthGrant | null;
}

/**
 * Delete a grant; its codes and tokens cascade.
 *
 * @param db - database connection
 * @param id - grant id
 */
export function deleteOAuthGrant(db: Database, id: string): void {
  db.query("DELETE FROM oauth_grants WHERE id = ?").run(id);
}

/**
 * Delete a grant only if it belongs to the given user.
 *
 * @param db - database connection
 * @param id - grant id
 * @param userId - the user who must own it
 * @returns whether a grant was deleted
 */
export function deleteOAuthGrantForUser(
  db: Database,
  id: string,
  userId: string,
): boolean {
  return (
    db
      .query("DELETE FROM oauth_grants WHERE id = ? AND userId = ?")
      .run(id, userId).changes > 0
  );
}

/**
 * Record that a grant's access token was used.
 *
 * @param db - database connection
 * @param id - grant id
 * @param at - time of use
 */
export function touchOAuthGrant(db: Database, id: string, at: string): void {
  db.query("UPDATE oauth_grants SET lastUsedAt = ? WHERE id = ?").run(at, id);
}

/**
 * @param db - database connection
 * @param userId - user id
 * @returns the user's grants with client details, newest first
 */
export function listOAuthGrantsForUser(
  db: Database,
  userId: string,
): OAuthGrantWithClient[] {
  const rows = db
    .query(
      `SELECT g.*, c.clientName AS clientName, c.redirectUris AS redirectUris
         FROM oauth_grants g JOIN oauth_clients c ON c.clientId = g.clientId
        WHERE g.userId = ? ORDER BY g.createdAt DESC`,
    )
    .all(userId) as Array<
    OAuthGrant & { clientName: string; redirectUris: string }
  >;
  return rows.map((row) => ({
    ...row,
    redirectUris: JSON.parse(row.redirectUris) as string[],
  }));
}

// ----------------------------------------------------- codes and tokens

/**
 * @param db - database connection
 * @param code - the code to store (usedAt starts null)
 */
export function createOAuthCode(
  db: Database,
  code: Omit<OAuthCode, "usedAt">,
): void {
  db.query(
    "INSERT INTO oauth_codes (codeHash, grantId, redirectUri, codeChallenge, resource, expiresAt) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(
    code.codeHash,
    code.grantId,
    code.redirectUri,
    code.codeChallenge,
    code.resource,
    code.expiresAt,
  );
}

/**
 * @param db - database connection
 * @param codeHash - SHA-256 hex of the code
 * @returns the code, or null
 */
export function getOAuthCode(db: Database, codeHash: string): OAuthCode | null {
  return db
    .query("SELECT * FROM oauth_codes WHERE codeHash = ?")
    .get(codeHash) as OAuthCode | null;
}

/**
 * Mark a code used, only if it was unused.
 *
 * @param db - database connection
 * @param codeHash - SHA-256 hex of the code
 * @param at - time of use
 * @returns whether this call consumed it
 */
export function markOAuthCodeUsed(
  db: Database,
  codeHash: string,
  at: string,
): boolean {
  return (
    db
      .query(
        "UPDATE oauth_codes SET usedAt = ? WHERE codeHash = ? AND usedAt IS NULL",
      )
      .run(at, codeHash).changes > 0
  );
}

/**
 * @param db - database connection
 * @param token - the access token to store
 */
export function createOAuthAccessToken(
  db: Database,
  token: OAuthAccessToken,
): void {
  db.query(
    "INSERT INTO oauth_access_tokens (tokenHash, grantId, expiresAt) VALUES (?, ?, ?)",
  ).run(token.tokenHash, token.grantId, token.expiresAt);
}

/**
 * @param db - database connection
 * @param tokenHash - SHA-256 hex of the token
 * @returns the access token, or null
 */
export function getOAuthAccessToken(
  db: Database,
  tokenHash: string,
): OAuthAccessToken | null {
  return db
    .query("SELECT * FROM oauth_access_tokens WHERE tokenHash = ?")
    .get(tokenHash) as OAuthAccessToken | null;
}

/**
 * @param db - database connection
 * @param token - the refresh token to store (usedAt starts null)
 */
export function createOAuthRefreshToken(
  db: Database,
  token: Omit<OAuthRefreshToken, "usedAt">,
): void {
  db.query(
    "INSERT INTO oauth_refresh_tokens (tokenHash, grantId, expiresAt) VALUES (?, ?, ?)",
  ).run(token.tokenHash, token.grantId, token.expiresAt);
}

/**
 * @param db - database connection
 * @param tokenHash - SHA-256 hex of the token
 * @returns the refresh token, or null
 */
export function getOAuthRefreshToken(
  db: Database,
  tokenHash: string,
): OAuthRefreshToken | null {
  return db
    .query("SELECT * FROM oauth_refresh_tokens WHERE tokenHash = ?")
    .get(tokenHash) as OAuthRefreshToken | null;
}

/**
 * Mark a refresh token used (rotated), only if it was unused.
 *
 * @param db - database connection
 * @param tokenHash - SHA-256 hex of the token
 * @param at - time of use
 * @returns whether this call consumed it
 */
export function markOAuthRefreshTokenUsed(
  db: Database,
  tokenHash: string,
  at: string,
): boolean {
  return (
    db
      .query(
        "UPDATE oauth_refresh_tokens SET usedAt = ? WHERE tokenHash = ? AND usedAt IS NULL",
      )
      .run(at, tokenHash).changes > 0
  );
}

// ---------------------------------------------------------------- sweep

/** Ages that bound what anonymous registration and dead grants keep. */
export interface OAuthSweepAges {
  /** A never-granted client is deleted this long after registering. */
  neverGrantedClientMs: number;
  /** A client with no grants is deleted this long after its last grant. */
  unusedClientMs: number;
}

/**
 * Delete expired authorization requests, codes and tokens, grants left
 * with no live refresh token or code, and clients nobody uses.
 *
 * @param db - database connection
 * @param now - current time in epoch milliseconds
 * @param ages - client retention ages
 */
export function sweepOAuth(
  db: Database,
  now: number,
  ages: OAuthSweepAges,
): void {
  const nowIso = new Date(now).toISOString();
  db.transaction(() => {
    db.query(
      "DELETE FROM oauth_authorization_requests WHERE expiresAt <= ?",
    ).run(nowIso);
    db.query("DELETE FROM oauth_codes WHERE expiresAt <= ?").run(nowIso);
    db.query("DELETE FROM oauth_access_tokens WHERE expiresAt <= ?").run(
      nowIso,
    );
    db.query("DELETE FROM oauth_refresh_tokens WHERE expiresAt <= ?").run(
      nowIso,
    );
    db.query(
      `DELETE FROM oauth_grants
        WHERE NOT EXISTS (SELECT 1 FROM oauth_refresh_tokens r WHERE r.grantId = oauth_grants.id AND r.usedAt IS NULL)
          AND NOT EXISTS (SELECT 1 FROM oauth_codes c WHERE c.grantId = oauth_grants.id AND c.usedAt IS NULL)
          AND NOT EXISTS (SELECT 1 FROM oauth_access_tokens a WHERE a.grantId = oauth_grants.id)`,
    ).run();
    db.query(
      `DELETE FROM oauth_clients
        WHERE NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.clientId = oauth_clients.clientId)
          AND ((lastGrantedAt IS NULL AND createdAt <= ?) OR lastGrantedAt <= ?)`,
    ).run(
      new Date(now - ages.neverGrantedClientMs).toISOString(),
      new Date(now - ages.unusedClientMs).toISOString(),
    );
  })();
}
