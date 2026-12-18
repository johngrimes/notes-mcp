/**
 * The bearer middleware guarding `/mcp`: RFC 6750 / RFC 9728 challenges,
 * token expiry and revocation, the email allowlist and the read scope.
 */
import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { requireBearer } from "../src/auth/bearer";
import {
  deleteOAuthGrant,
  deleteUser,
  getOAuthGrant,
} from "../src/db/repository";
import type { ServerEnv } from "../src/env";
import {
  ALICE_EMAIL,
  BOB_EMAIL,
  METADATA_URL,
  START,
  connect,
  createOAuthTestApp,
  testConfig,
  useTestHooks,
} from "./helpers/oauth-fixtures";
import type { OAuthTestApp } from "./helpers/oauth-fixtures";

const { databases } = useTestHooks();

/**
 * A tiny app behind the middleware echoing the user and grant ids.
 *
 * @param t - fixtures (db and clock)
 * @param allowedEmails - the allowlist to apply
 * @returns the app
 */
function guarded(
  t: OAuthTestApp,
  allowedEmails: ReadonlySet<string> = t.config.allowedEmails,
): Hono<ServerEnv> {
  const app = new Hono<ServerEnv>();
  app.use(
    "*",
    requireBearer({
      config: testConfig({ allowedEmails }),
      db: t.db,
      now: () => t.clock.now,
    }),
  );
  app.get("/", (c) =>
    c.json({ userId: c.get("user").id, grantId: c.get("grant").id }),
  );
  return app;
}

/**
 * @param app - guarded app
 * @param authorization - Authorization header, if any
 * @returns the response
 */
function call(app: Hono<ServerEnv>, authorization?: string) {
  return app.request(
    "/",
    authorization ? { headers: { authorization } } : undefined,
  );
}

describe("requireBearer", () => {
  it("passes a valid token, sets user and grant, and touches the grant", async () => {
    const t = createOAuthTestApp(databases);
    const { grantId, tokens } = await connect(t);
    t.clock.now += 5000;
    const res = await call(guarded(t), `Bearer ${tokens.access_token}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ userId: t.aliceId, grantId });
    expect(getOAuthGrant(t.db, grantId)?.lastUsedAt).toBe(
      new Date(START + 5000).toISOString(),
    );
  });

  it("accepts the scheme in any case", async () => {
    const t = createOAuthTestApp(databases);
    const { tokens } = await connect(t);
    const res = await call(guarded(t), `bEaReR ${tokens.access_token}`);
    expect(res.status).toBe(200);
  });

  it("challenges a request without a bearer token", async () => {
    const t = createOAuthTestApp(databases);
    for (const header of [undefined, "Basic abc", "Bearer", "Bearer "]) {
      const res = await call(guarded(t), header);
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe(
        `Bearer resource_metadata="${METADATA_URL}"`,
      );
    }
  });

  it("rejects an unknown token with invalid_token", async () => {
    const t = createOAuthTestApp(databases);
    const res = await call(guarded(t), "Bearer not-a-token");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(
      `Bearer error="invalid_token", resource_metadata="${METADATA_URL}"`,
    );
  });

  it("rejects an expired access token", async () => {
    const t = createOAuthTestApp(databases);
    const { tokens } = await connect(t);
    t.clock.now += 3600 * 1000;
    const res = await call(guarded(t), `Bearer ${tokens.access_token}`);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(
      'error="invalid_token"',
    );
  });

  it("rejects a token whose grant was revoked", async () => {
    const t = createOAuthTestApp(databases);
    const { grantId, tokens } = await connect(t);
    deleteOAuthGrant(t.db, grantId);
    const res = await call(guarded(t), `Bearer ${tokens.access_token}`);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("invalid_token");
  });

  it("rejects a token whose user was deleted", async () => {
    const t = createOAuthTestApp(databases);
    const { tokens } = await connect(t);
    deleteUser(t.db, t.aliceId);
    const res = await call(guarded(t), `Bearer ${tokens.access_token}`);
    expect(res.status).toBe(401);
  });

  it("forbids a user removed from the allowlist", async () => {
    const t = createOAuthTestApp(databases);
    const { tokens } = await connect(t);
    const app = guarded(t, new Set([BOB_EMAIL]));
    const res = await call(app, `Bearer ${tokens.access_token}`);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: expect.any(String),
      code: "account_not_allowed",
    });
    // Still allowed with alice on the list.
    const ok = await call(
      guarded(t, new Set([ALICE_EMAIL])),
      `Bearer ${tokens.access_token}`,
    );
    expect(ok.status).toBe(200);
  });

  it("forbids a grant without notes.read", async () => {
    const t = createOAuthTestApp(databases);
    const { grantId, tokens } = await connect(t);
    t.db
      .query("UPDATE oauth_grants SET scope = ? WHERE id = ?")
      .run("notes.write", grantId);
    const res = await call(guarded(t), `Bearer ${tokens.access_token}`);
    expect(res.status).toBe(403);
    expect(res.headers.get("www-authenticate")).toBe(
      `Bearer error="insufficient_scope", scope="notes.read", resource_metadata="${METADATA_URL}"`,
    );
  });
});
