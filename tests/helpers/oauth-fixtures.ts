/**
 * Shared fixtures for the OAuth and `/mcp` tests: a configuration, an app
 * (OAuth routes at "/", `/mcp` behind the bearer middleware) over a fresh
 * in-memory database with two signed-in users, a controllable clock, a
 * fake tool set, captured audit lines, and helpers that walk register ->
 * authorize -> (simulated) consent -> token.
 */
import { afterEach, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import type { AppConfig } from "../../src/config";
import { openMigratedDatabase } from "../../src/db/migrate";
import {
  createOAuthCode,
  createOAuthGrant,
  deleteOAuthAuthorizationRequest,
  getOAuthAuthorizationRequest,
  recordSignIn,
  setUserVault,
} from "../../src/db/repository";
import type { ServerEnv } from "../../src/env";
import { requireBearer } from "../../src/auth/bearer";
import { setAuditSink } from "../../src/log";
import type {
  ToolDefinition,
  ToolResult,
  ToolSet,
  VaultContext,
} from "../../src/mcp/protocol";
import type { SyncSnapshot } from "../../src/obsidian/types";
import {
  AUTHORIZATION_CODE_TTL_SECONDS,
  generateSecret,
  hashSecret,
  pkceS256Challenge,
} from "../../src/oauth/secrets";
import { mcpRoutes } from "../../src/routes/mcp";
import { oauthRoutes } from "../../src/routes/oauth";

/** The configured public origin (issuer). */
export const ORIGIN = "https://notes.example.test";

/** The MCP resource URL. */
export const RESOURCE = `${ORIGIN}/mcp`;

/** The protected resource metadata URL named in bearer challenges. */
export const METADATA_URL = `${ORIGIN}/.well-known/oauth-protected-resource/mcp`;

/** A redirect URI registered by the default test client. */
export const REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";

/** A PKCE verifier (43+ unreserved characters) used by the flow helpers. */
export const VERIFIER = "test-verifier-0123456789-abcdefghijklmnopqrstuvwxyz";

/** Alice: allowlisted, with a connected vault. */
export const ALICE_EMAIL = "alice@example.com";

/** Bob: allowlisted, no vault yet. */
export const BOB_EMAIL = "bob@example.com";

/** The start time of every test clock. */
export const START = Date.parse("2026-12-01T00:00:00.000Z");

/**
 * Build a test configuration.
 *
 * @param overrides - fields to replace
 * @returns the configuration
 */
export function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    nodeEnv: "test",
    port: 3000,
    publicOrigin: ORIGIN,
    mcpResource: RESOURCE,
    dataDir: "/nonexistent/notes-mcp",
    dbPath: ":memory:",
    usersDir: "/nonexistent/notes-mcp/users",
    tmpDir: "/nonexistent/notes-mcp/tmp",
    obCommand: "ob",
    deviceName: "notes-mcp",
    allowedEmails: new Set([ALICE_EMAIL, BOB_EMAIL]),
    userQuotaBytes: 1024 * 1024,
    quotaCheckSeconds: 60,
    sessionTtlDays: 30,
    trustProxy: false,
    ...overrides,
  };
}

/** One recorded fake tool call. */
export interface RecordedCall {
  vault: VaultContext;
  name: string;
  args: Record<string, unknown>;
}

/**
 * @param name - tool name
 * @param readOnly - whether the tool only reads
 * @returns a minimal tool definition
 */
function definition(name: string, readOnly: boolean): ToolDefinition {
  return {
    name,
    title: name,
    description: `The ${name} tool`,
    inputSchema: { type: "object" },
    annotations: {
      readOnlyHint: readOnly,
      destructiveHint: false,
      idempotentHint: readOnly,
      openWorldHint: false,
    },
  };
}

/**
 * A fake tool set: two read tools and one write tool. Calls are recorded;
 * `args.fail === true` yields a tool error.
 *
 * @param calls - list that records every call
 * @returns the tool set
 */
export function fakeTools(calls: RecordedCall[]): ToolSet {
  return {
    definitions: [
      definition("list_folder", true),
      definition("read_note", true),
      definition("create_note", false),
    ],
    writeToolNames: new Set(["create_note"]),
    instructions: "Fake notes tools.",
    async call(vault, name, args): Promise<ToolResult> {
      calls.push({ vault, name, args });
      if (args.fail === true) {
        return { content: [{ type: "text", text: "failed" }], isError: true };
      }
      return { content: [{ type: "text", text: `ran ${name}` }] };
    },
  };
}

/** The sync snapshot the fake supervisor reports. */
export const SNAPSHOT: SyncSnapshot = {
  state: "running",
  message: null,
  since: "2026-12-01T00:00:00.000Z",
  usageBytes: 10,
  quotaBytes: 1024 * 1024,
};

/** A mutable clock in epoch milliseconds. */
export interface TestClock {
  now: number;
}

/** An app under test plus everything the tests inspect. */
export interface OAuthTestApp {
  app: Hono<ServerEnv>;
  db: Database;
  config: AppConfig;
  clock: TestClock;
  aliceId: string;
  bobId: string;
  calls: RecordedCall[];
}

/**
 * Create an app over a fresh, migrated in-memory database with alice
 * (vault "vault") and bob (no vault) signed in.
 *
 * @param databases - list collecting the db for closing in afterEach
 * @param options - config override
 * @returns the app and its fixtures
 */
export function createOAuthTestApp(
  databases: Database[],
  options: { config?: AppConfig } = {},
): OAuthTestApp {
  const config = options.config ?? testConfig();
  const db = openMigratedDatabase(":memory:");
  databases.push(db);
  const at = new Date(START).toISOString();
  const alice = recordSignIn(db, {
    email: ALICE_EMAIL,
    newId: "alice-id",
    at,
  }).user;
  setUserVault(db, alice.id, {
    vaultId: "remote-vault",
    vaultName: "Alice vault",
    vaultDir: "vault",
    at,
  });
  const bob = recordSignIn(db, { email: BOB_EMAIL, newId: "bob-id", at }).user;
  const clock: TestClock = { now: START };
  const now = () => clock.now;
  const calls: RecordedCall[] = [];
  const app = new Hono<ServerEnv>();
  app.route(
    "/mcp",
    mcpRoutes({
      config,
      db,
      requireBearer: requireBearer({ config, db, now }),
      tools: fakeTools(calls),
      syncSnapshot: () => SNAPSHOT,
    }),
  );
  app.route(
    "/",
    oauthRoutes({
      config,
      db,
      now,
      renderError: (title, message) =>
        `<!doctype html><title>${title}</title><p>${message}</p>`,
    }),
  );
  return {
    app,
    db,
    config,
    clock,
    aliceId: alice.id,
    bobId: bob.id,
    calls,
  };
}

/**
 * Register per-test hooks: audit output is silenced before each test,
 * and afterwards every collected database is closed and every captured
 * audit sink restored (newest first).
 *
 * @returns the lists tests push databases and audit restores onto
 */
export function useTestHooks(): {
  databases: Database[];
  restores: Array<() => void>;
} {
  const databases: Database[] = [];
  const restores: Array<() => void> = [];
  beforeEach(() => {
    restores.push(captureAudit().restore);
  });
  afterEach(() => {
    for (const db of databases.splice(0)) db.close();
    for (const restore of restores.splice(0).reverse()) restore();
  });
  return { databases, restores };
}

/**
 * Capture audit lines until restored.
 *
 * @returns the captured lines (parsed) and a restore function
 */
export function captureAudit(): {
  lines: Record<string, unknown>[];
  raw: string[];
  restore: () => void;
} {
  const lines: Record<string, unknown>[] = [];
  const raw: string[] = [];
  const previous = setAuditSink((line) => {
    raw.push(line);
    lines.push(JSON.parse(line) as Record<string, unknown>);
  });
  return { lines, raw, restore: () => void setAuditSink(previous) };
}

/** The RFC 7591 registration response. */
export interface RegistrationBody {
  client_id: string;
  client_id_issued_at: number;
  client_name: string;
  redirect_uris: string[];
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: string;
  client_secret?: string;
  client_secret_expires_at?: number;
}

/** The successful token response. */
export interface TokenBody {
  access_token: string;
  token_type: string;
  expires_in: number;
  refresh_token: string;
  scope: string;
}

/** An RFC 6749 error body. */
export interface OAuthErrorBody {
  error: string;
  error_description?: string;
}

/** A registered client as the tests use it. */
export interface TestClient {
  clientId: string;
  clientSecret: string | null;
  method: string;
}

/**
 * POST a JSON registration request.
 *
 * @param app - app under test
 * @param body - registration metadata
 * @param headers - extra headers
 * @returns the response
 */
export function register(
  app: Hono<ServerEnv>,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return Promise.resolve(
    app.request("/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
  );
}

/**
 * Register a client with {@link REDIRECT_URI}.
 *
 * @param app - app under test
 * @param method - token endpoint auth method (default "none")
 * @returns the client id and secret
 */
export async function registerClient(
  app: Hono<ServerEnv>,
  method = "none",
): Promise<TestClient> {
  const res = await register(app, {
    client_name: "Claude",
    redirect_uris: [REDIRECT_URI],
    token_endpoint_auth_method: method,
  });
  if (res.status !== 201) throw new Error(`register failed: ${res.status}`);
  const body = (await res.json()) as RegistrationBody;
  return {
    clientId: body.client_id,
    clientSecret: body.client_secret ?? null,
    method,
  };
}

/**
 * Build a valid /oauth/authorize URL for a client.
 *
 * @param clientId - registered client id
 * @param overrides - parameters to replace (null removes one)
 * @returns the path with query string
 */
export function authorizeUrl(
  clientId: string,
  overrides: Record<string, string | null> = {},
): string {
  const params: Record<string, string | null> = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    code_challenge: pkceS256Challenge(VERIFIER),
    code_challenge_method: "S256",
    state: "xyz",
    resource: RESOURCE,
    scope: "notes.read notes.write",
    ...overrides,
  };
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== null) search.set(key, value);
  }
  return `/oauth/authorize?${search.toString()}`;
}

/**
 * Start an authorization and return the pending request id.
 *
 * @param app - app under test
 * @param clientId - registered client id
 * @param overrides - authorize parameter overrides
 * @returns the authorization request id from the consent redirect
 */
export async function startAuthorization(
  app: Hono<ServerEnv>,
  clientId: string,
  overrides: Record<string, string | null> = {},
): Promise<string> {
  const res = await app.request(authorizeUrl(clientId, overrides));
  const location = res.headers.get("location") ?? "";
  const id = new URL(location, ORIGIN).searchParams.get("request");
  if (res.status !== 302 || !id) {
    throw new Error(`authorize failed: ${res.status} ${location}`);
  }
  return id;
}

/**
 * Simulate the consent page's Allow: create the grant and a code for a
 * pending request, as the web slice does.
 *
 * @param db - database
 * @param requestId - pending request id
 * @param userId - consenting user
 * @param now - current time in epoch milliseconds
 * @returns the raw code and the grant id
 */
export function approve(
  db: Database,
  requestId: string,
  userId: string,
  now: number,
): { code: string; grantId: string } {
  const request = getOAuthAuthorizationRequest(db, requestId);
  if (!request) throw new Error("no such request");
  deleteOAuthAuthorizationRequest(db, requestId);
  const grant = createOAuthGrant(db, {
    id: randomUUID(),
    userId,
    clientId: request.clientId,
    scope: request.scope,
    createdAt: new Date(now).toISOString(),
  });
  const code = generateSecret();
  createOAuthCode(db, {
    codeHash: hashSecret(code),
    grantId: grant.id,
    redirectUri: request.redirectUri,
    codeChallenge: request.codeChallenge,
    resource: request.resource,
    expiresAt: new Date(
      now + AUTHORIZATION_CODE_TTL_SECONDS * 1000,
    ).toISOString(),
  });
  return { code, grantId: grant.id };
}

/**
 * Basic authorization header value for a client (RFC 6749 §2.3.1).
 *
 * @param clientId - client id
 * @param secret - client secret
 * @returns the header value
 */
export function basicAuth(clientId: string, secret: string): string {
  const encode = (value: string) =>
    encodeURIComponent(value).replace(/%20/g, "+");
  return `Basic ${Buffer.from(`${encode(clientId)}:${encode(secret)}`).toString("base64")}`;
}

/**
 * POST a form-encoded token request.
 *
 * @param app - app under test
 * @param params - form fields
 * @param headers - extra headers
 * @returns the response
 */
export function tokenRequest(
  app: Hono<ServerEnv>,
  params: Record<string, string>,
  headers: Record<string, string> = {},
): Promise<Response> {
  return Promise.resolve(
    app.request("/oauth/token", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...headers,
      },
      body: new URLSearchParams(params).toString(),
    }),
  );
}

/**
 * Add a client's credentials to token or revoke parameters according to
 * its registered method.
 *
 * @param client - the client
 * @param params - request parameters
 * @returns the parameters and headers to send
 */
export function withClientAuth(
  client: TestClient,
  params: Record<string, string>,
): { params: Record<string, string>; headers: Record<string, string> } {
  if (client.method === "client_secret_basic") {
    return {
      params,
      headers: {
        authorization: basicAuth(client.clientId, client.clientSecret ?? ""),
      },
    };
  }
  if (client.method === "client_secret_post") {
    return {
      params: {
        ...params,
        client_id: client.clientId,
        client_secret: client.clientSecret ?? "",
      },
      headers: {},
    };
  }
  return { params: { ...params, client_id: client.clientId }, headers: {} };
}

/**
 * Exchange a code with the default verifier and redirect URI.
 *
 * @param app - app under test
 * @param client - the client
 * @param code - authorization code
 * @param overrides - parameters to replace
 * @returns the response
 */
export function exchangeCode(
  app: Hono<ServerEnv>,
  client: TestClient,
  code: string,
  overrides: Record<string, string> = {},
): Promise<Response> {
  const { params, headers } = withClientAuth(client, {
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT_URI,
    code_verifier: VERIFIER,
    resource: RESOURCE,
    ...overrides,
  });
  return tokenRequest(app, params, headers);
}

/**
 * Refresh tokens.
 *
 * @param app - app under test
 * @param client - the client
 * @param refreshToken - the refresh token
 * @param extra - extra parameters (e.g. scope)
 * @returns the response
 */
export function refresh(
  app: Hono<ServerEnv>,
  client: TestClient,
  refreshToken: string,
  extra: Record<string, string> = {},
): Promise<Response> {
  const { params, headers } = withClientAuth(client, {
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    ...extra,
  });
  return tokenRequest(app, params, headers);
}

/**
 * Walk the whole flow for a user and return tokens.
 *
 * @param t - app under test
 * @param options - consenting user, client auth method, requested scope
 * @returns the client, grant id and issued tokens
 */
export async function connect(
  t: OAuthTestApp,
  options: { userId?: string; method?: string; scope?: string } = {},
): Promise<{ client: TestClient; grantId: string; tokens: TokenBody }> {
  const client = await registerClient(t.app, options.method ?? "none");
  const requestId = await startAuthorization(
    t.app,
    client.clientId,
    options.scope === undefined ? {} : { scope: options.scope },
  );
  const { code, grantId } = approve(
    t.db,
    requestId,
    options.userId ?? t.aliceId,
    t.clock.now,
  );
  const res = await exchangeCode(t.app, client, code);
  if (res.status !== 200) {
    throw new Error(`token failed: ${res.status} ${await res.text()}`);
  }
  return { client, grantId, tokens: (await res.json()) as TokenBody };
}
