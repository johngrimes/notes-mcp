-- notes-mcp schema. Timestamps are ISO 8601 UTC strings, so string
-- comparison orders them. Every secret (session token, client secret,
-- authorization code, access and refresh token) is stored only as its
-- SHA-256 hex digest, never raw.

-- One row per Obsidian account that has signed in (allowlisted emails
-- only). The vault columns are null until the user picks a remote vault.
CREATE TABLE users (
  id                 TEXT PRIMARY KEY,
  -- Lowercased Obsidian account email.
  email              TEXT NOT NULL UNIQUE,
  createdAt          TEXT NOT NULL,
  lastSignInAt       TEXT NOT NULL,
  -- The connected Obsidian Sync remote vault.
  vaultId            TEXT,
  vaultName          TEXT,
  -- Directory name of the synced copy under the user's directory.
  vaultDir           TEXT,
  vaultConnectedAt   TEXT,
  -- 1 when ob reported that the Obsidian session is no longer valid;
  -- cleared by the next successful sign-in.
  obsidianSignInRequired INTEGER NOT NULL DEFAULT 0
);

-- Web sessions (httpOnly cookie). csrfToken is echoed in every form.
CREATE TABLE sessions (
  tokenHash  TEXT PRIMARY KEY,
  userId     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrfToken  TEXT NOT NULL,
  createdAt  TEXT NOT NULL,
  expiresAt  TEXT NOT NULL
);

CREATE INDEX idx_sessions_user_id ON sessions(userId);

-- RFC 7591 dynamically registered clients. tokenEndpointAuthMethod is
-- "none" (public, PKCE only), "client_secret_basic" or
-- "client_secret_post" (confidential; clientSecretHash set).
CREATE TABLE oauth_clients (
  clientId                 TEXT PRIMARY KEY,
  clientName               TEXT NOT NULL,
  -- JSON array of exact redirect URIs.
  redirectUris             TEXT NOT NULL,
  tokenEndpointAuthMethod  TEXT NOT NULL,
  clientSecretHash         TEXT,
  createdAt                TEXT NOT NULL,
  -- Set whenever a grant is created. Never granted: swept a day after
  -- registration; otherwise 30 days after the last grant once the client
  -- holds no grants.
  lastGrantedAt            TEXT
);

-- Pending consent: created by /oauth/authorize, consumed by the consent
-- page's Allow or Deny.
CREATE TABLE oauth_authorization_requests (
  id             TEXT PRIMARY KEY,
  clientId       TEXT NOT NULL REFERENCES oauth_clients(clientId) ON DELETE CASCADE,
  redirectUri    TEXT NOT NULL,
  state          TEXT,
  codeChallenge  TEXT NOT NULL,
  resource       TEXT NOT NULL,
  -- Space-separated scopes the client asked for.
  scope          TEXT NOT NULL,
  createdAt      TEXT NOT NULL,
  expiresAt      TEXT NOT NULL
);

-- One per approved consent. Every code and token hangs off a grant (the
-- refresh-token family), so deleting the grant revokes them all.
CREATE TABLE oauth_grants (
  id          TEXT PRIMARY KEY,
  userId      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  clientId    TEXT NOT NULL REFERENCES oauth_clients(clientId) ON DELETE CASCADE,
  -- Space-separated scopes the user granted.
  scope       TEXT NOT NULL,
  createdAt   TEXT NOT NULL,
  lastUsedAt  TEXT
);

CREATE INDEX idx_oauth_grants_user_id ON oauth_grants(userId);
CREATE INDEX idx_oauth_grants_client_id ON oauth_grants(clientId);

-- Single-use codes; usedAt is kept until expiry so a replay can revoke
-- the grant it issued.
CREATE TABLE oauth_codes (
  codeHash       TEXT PRIMARY KEY,
  grantId        TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  redirectUri    TEXT NOT NULL,
  codeChallenge  TEXT NOT NULL,
  resource       TEXT NOT NULL,
  expiresAt      TEXT NOT NULL,
  usedAt         TEXT
);

CREATE INDEX idx_oauth_codes_grant_id ON oauth_codes(grantId);

CREATE TABLE oauth_access_tokens (
  tokenHash  TEXT PRIMARY KEY,
  grantId    TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  expiresAt  TEXT NOT NULL
);

CREATE INDEX idx_oauth_access_tokens_grant_id ON oauth_access_tokens(grantId);

-- Rotated on use: usedAt marks a token already exchanged; presenting it
-- again deletes the whole grant.
CREATE TABLE oauth_refresh_tokens (
  tokenHash  TEXT PRIMARY KEY,
  grantId    TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  expiresAt  TEXT NOT NULL,
  usedAt     TEXT
);

CREATE INDEX idx_oauth_refresh_tokens_grant_id ON oauth_refresh_tokens(grantId);
