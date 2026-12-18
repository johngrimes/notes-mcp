/**
 * POST /oauth/token: client authentication by registered method, the
 * authorization code grant (PKCE, expiry, replay, resource), refresh
 * token rotation with reuse detection and scope checks, other grant
 * types, headers, body limit and rate limit.
 */
import { describe, expect, it } from "bun:test";
import {
  getOAuthAccessToken,
  getOAuthGrant,
  getOAuthRefreshToken,
} from "../src/db/repository";
import { hashSecret } from "../src/oauth/secrets";
import {
  REDIRECT_URI,
  START,
  VERIFIER,
  approve,
  basicAuth,
  captureAudit,
  connect,
  createOAuthTestApp,
  exchangeCode,
  refresh,
  registerClient,
  startAuthorization,
  tokenRequest,
  useTestHooks,
} from "./helpers/oauth-fixtures";
import type {
  OAuthErrorBody,
  OAuthTestApp,
  TestClient,
  TokenBody,
} from "./helpers/oauth-fixtures";

const { databases, restores } = useTestHooks();

/**
 * Register a client, authorize and approve for alice.
 *
 * @param t - app under test
 * @param method - client auth method
 * @param scope - requested scope
 * @returns the client, code and grant id
 */
async function codeFor(
  t: OAuthTestApp,
  method = "none",
  scope?: string,
): Promise<{ client: TestClient; code: string; grantId: string }> {
  const client = await registerClient(t.app, method);
  const requestId = await startAuthorization(
    t.app,
    client.clientId,
    scope === undefined ? {} : { scope },
  );
  return { client, ...approve(t.db, requestId, t.aliceId, t.clock.now) };
}

/**
 * @param res - an error response
 * @returns its OAuth error code
 */
async function errorOf(res: Response): Promise<string> {
  return ((await res.json()) as OAuthErrorBody).error;
}

describe("authorization_code grant", () => {
  it("issues an access and refresh token pair stored as hashes", async () => {
    const t = createOAuthTestApp(databases);
    const { client, code, grantId } = await codeFor(t);
    const res = await exchangeCode(t.app, client, code);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("pragma")).toBe("no-cache");
    const body = (await res.json()) as TokenBody;
    expect(body).toEqual({
      access_token: expect.any(String),
      token_type: "Bearer",
      expires_in: 3600,
      refresh_token: expect.any(String),
      scope: "notes.read notes.write",
    });
    expect(getOAuthAccessToken(t.db, hashSecret(body.access_token))).toEqual({
      tokenHash: hashSecret(body.access_token),
      grantId,
      expiresAt: new Date(START + 3600 * 1000).toISOString(),
    });
    expect(
      getOAuthRefreshToken(t.db, hashSecret(body.refresh_token))?.expiresAt,
    ).toBe(new Date(START + 30 * 86400 * 1000).toISOString());
  });

  it("accepts a JSON body", async () => {
    const t = createOAuthTestApp(databases);
    const { client, code } = await codeFor(t);
    const res = await t.app.request("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT_URI,
        code_verifier: VERIFIER,
        client_id: client.clientId,
      }),
    });
    expect(res.status).toBe(200);
  });

  it("returns the narrower granted scope", async () => {
    const t = createOAuthTestApp(databases);
    const { client, code } = await codeFor(t, "none", "notes.read");
    const res = await exchangeCode(t.app, client, code);
    expect(((await res.json()) as TokenBody).scope).toBe("notes.read");
  });

  it("audits the issue without codes or tokens", async () => {
    const audit = captureAudit();
    restores.push(audit.restore);
    const t = createOAuthTestApp(databases);
    const { client, code, grantId } = await codeFor(t);
    const body = (await (
      await exchangeCode(t.app, client, code)
    ).json()) as TokenBody;
    expect(audit.lines.at(-1)).toEqual({
      time: expect.any(String),
      event: "token_issue",
      clientId: client.clientId,
      grantId,
      grantType: "authorization_code",
    });
    const all = audit.raw.join("\n");
    for (const secret of [code, body.access_token, body.refresh_token]) {
      expect(all).not.toContain(secret);
    }
  });

  it("refuses a replayed code and revokes its grant", async () => {
    const audit = captureAudit();
    restores.push(audit.restore);
    const t = createOAuthTestApp(databases);
    const { client, code, grantId } = await codeFor(t);
    const first = (await (
      await exchangeCode(t.app, client, code)
    ).json()) as TokenBody;
    const replay = await exchangeCode(t.app, client, code);
    expect(replay.status).toBe(400);
    expect(await errorOf(replay)).toBe("invalid_grant");
    expect(getOAuthGrant(t.db, grantId)).toBeNull();
    expect(
      getOAuthAccessToken(t.db, hashSecret(first.access_token)),
    ).toBeNull();
    expect(audit.lines.at(-1)).toMatchObject({
      event: "token_revoke",
      reason: "code_reuse",
      grantId,
      clientId: client.clientId,
    });
  });

  it("refuses an expired code", async () => {
    const t = createOAuthTestApp(databases);
    const { client, code } = await codeFor(t);
    t.clock.now += 60_000;
    const res = await exchangeCode(t.app, client, code);
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toBe("invalid_grant");
  });

  it("refuses a PKCE verifier that does not match", async () => {
    const t = createOAuthTestApp(databases);
    const { client, code } = await codeFor(t);
    const res = await exchangeCode(t.app, client, code, {
      code_verifier: `${VERIFIER}-wrong`,
    });
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toBe("invalid_grant");
    // The code was not consumed by the failed attempt.
    expect((await exchangeCode(t.app, client, code)).status).toBe(200);
  });

  it("refuses a different redirect_uri", async () => {
    const t = createOAuthTestApp(databases);
    const { client, code } = await codeFor(t);
    const res = await exchangeCode(t.app, client, code, {
      redirect_uri: "https://claude.ai/other",
    });
    expect(await errorOf(res)).toBe("invalid_grant");
  });

  it("refuses another client's code without revoking it", async () => {
    const t = createOAuthTestApp(databases);
    const { client, code, grantId } = await codeFor(t);
    const other = await registerClient(t.app);
    const res = await exchangeCode(t.app, other, code);
    expect(await errorOf(res)).toBe("invalid_grant");
    expect(getOAuthGrant(t.db, grantId)).not.toBeNull();
    expect((await exchangeCode(t.app, client, code)).status).toBe(200);
  });

  it("refuses an unknown code", async () => {
    const t = createOAuthTestApp(databases);
    const { client } = await codeFor(t);
    const res = await exchangeCode(t.app, client, "nope");
    expect(await errorOf(res)).toBe("invalid_grant");
  });

  it("refuses a resource other than the MCP endpoint", async () => {
    const t = createOAuthTestApp(databases);
    const { client, code } = await codeFor(t);
    const res = await exchangeCode(t.app, client, code, {
      resource: "https://other.example/mcp",
    });
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toBe("invalid_target");
  });

  it("accepts an exchange without resource", async () => {
    const t = createOAuthTestApp(databases);
    const { client, code } = await codeFor(t);
    const res = await tokenRequest(t.app, {
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      code_verifier: VERIFIER,
      client_id: client.clientId,
    });
    expect(res.status).toBe(200);
  });

  for (const missing of ["code", "redirect_uri", "code_verifier"]) {
    it(`requires ${missing}`, async () => {
      const t = createOAuthTestApp(databases);
      const { client, code } = await codeFor(t);
      const params: Record<string, string> = {
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT_URI,
        code_verifier: VERIFIER,
        client_id: client.clientId,
      };
      delete params[missing];
      const res = await tokenRequest(t.app, params);
      expect(res.status).toBe(400);
      expect(await errorOf(res)).toBe("invalid_request");
    });
  }
});

describe("client authentication", () => {
  it("authenticates a client_secret_basic client", async () => {
    const t = createOAuthTestApp(databases);
    const { client, code } = await codeFor(t, "client_secret_basic");
    expect((await exchangeCode(t.app, client, code)).status).toBe(200);
  });

  it("refuses a wrong Basic secret with a Basic challenge", async () => {
    const t = createOAuthTestApp(databases);
    const { client, code } = await codeFor(t, "client_secret_basic");
    const res = await exchangeCode(
      t.app,
      { ...client, clientSecret: "wrong" },
      code,
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toStartWith("Basic");
    expect(await errorOf(res)).toBe("invalid_client");
  });

  it("refuses a malformed Basic header", async () => {
    const t = createOAuthTestApp(databases);
    const { code } = await codeFor(t, "client_secret_basic");
    for (const authorization of [
      "Basic !!!",
      `Basic ${Buffer.from("no-colon").toString("base64")}`,
      `Basic ${Buffer.from("%zz:secret").toString("base64")}`,
    ]) {
      const res = await tokenRequest(
        t.app,
        {
          grant_type: "authorization_code",
          code,
          redirect_uri: REDIRECT_URI,
          code_verifier: VERIFIER,
        },
        { authorization },
      );
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toStartWith("Basic");
    }
  });

  it("refuses a basic client sending its secret in the body", async () => {
    const t = createOAuthTestApp(databases);
    const { client, code } = await codeFor(t, "client_secret_basic");
    const res = await exchangeCode(
      t.app,
      { ...client, method: "client_secret_post" },
      code,
    );
    expect(res.status).toBe(401);
    expect(await errorOf(res)).toBe("invalid_client");
  });

  it("authenticates a client_secret_post client", async () => {
    const t = createOAuthTestApp(databases);
    const { client, code } = await codeFor(t, "client_secret_post");
    expect((await exchangeCode(t.app, client, code)).status).toBe(200);
  });

  it("refuses a wrong post secret", async () => {
    const t = createOAuthTestApp(databases);
    const { client, code } = await codeFor(t, "client_secret_post");
    const res = await exchangeCode(
      t.app,
      { ...client, clientSecret: "wrong" },
      code,
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBeNull();
    expect(await errorOf(res)).toBe("invalid_client");
  });

  it("refuses a post client using Basic", async () => {
    const t = createOAuthTestApp(databases);
    const { client, code } = await codeFor(t, "client_secret_post");
    const res = await exchangeCode(
      t.app,
      { ...client, method: "client_secret_basic" },
      code,
    );
    expect(res.status).toBe(401);
  });

  it("refuses a public client presenting a secret", async () => {
    const t = createOAuthTestApp(databases);
    const { client, code } = await codeFor(t);
    const post = await exchangeCode(t.app, client, code, {
      client_secret: "anything",
    });
    expect(post.status).toBe(401);
    expect(await errorOf(post)).toBe("invalid_client");
    const basic = await exchangeCode(
      t.app,
      { ...client, method: "client_secret_basic", clientSecret: "anything" },
      code,
    );
    expect(basic.status).toBe(401);
    expect(basic.headers.get("www-authenticate")).toStartWith("Basic");
  });

  it("refuses a missing or unknown client_id", async () => {
    const t = createOAuthTestApp(databases);
    const { code } = await codeFor(t);
    const base = {
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      code_verifier: VERIFIER,
    };
    for (const params of [base, { ...base, client_id: "unknown" }]) {
      const res = await tokenRequest(t.app, params);
      expect(res.status).toBe(401);
      expect(await errorOf(res)).toBe("invalid_client");
    }
  });

  it("refuses a Basic client id that differs from the body's", async () => {
    const t = createOAuthTestApp(databases);
    const { client, code } = await codeFor(t, "client_secret_basic");
    const res = await tokenRequest(
      t.app,
      {
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT_URI,
        code_verifier: VERIFIER,
        client_id: "someone-else",
      },
      { authorization: basicAuth(client.clientId, client.clientSecret ?? "") },
    );
    expect(res.status).toBe(401);
  });
});

describe("refresh_token grant", () => {
  it("rotates the pair and revokes the family on reuse", async () => {
    const audit = captureAudit();
    restores.push(audit.restore);
    const t = createOAuthTestApp(databases);
    const { client, grantId, tokens } = await connect(t);
    t.clock.now += 1000;
    const res = await refresh(t.app, client, tokens.refresh_token);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const next = (await res.json()) as TokenBody;
    expect(next.refresh_token).not.toBe(tokens.refresh_token);
    expect(next.access_token).not.toBe(tokens.access_token);
    expect(next.scope).toBe("notes.read notes.write");
    expect(
      getOAuthRefreshToken(t.db, hashSecret(next.refresh_token))?.expiresAt,
    ).toBe(new Date(START + 1000 + 30 * 86400 * 1000).toISOString());
    expect(audit.lines.at(-1)).toMatchObject({
      event: "token_issue",
      grantType: "refresh_token",
      grantId,
    });

    const reuse = await refresh(t.app, client, tokens.refresh_token);
    expect(reuse.status).toBe(400);
    expect(await errorOf(reuse)).toBe("invalid_grant");
    expect(getOAuthGrant(t.db, grantId)).toBeNull();
    expect(audit.lines.at(-1)).toMatchObject({
      event: "token_revoke",
      reason: "refresh_reuse",
      grantId,
    });
    const after = await refresh(t.app, client, next.refresh_token);
    expect(await errorOf(after)).toBe("invalid_grant");
  });

  it("allows a scope within the grant and reports the grant's scope", async () => {
    const t = createOAuthTestApp(databases);
    const { client, tokens } = await connect(t);
    const res = await refresh(t.app, client, tokens.refresh_token, {
      scope: "notes.read",
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as TokenBody).scope).toBe(
      "notes.read notes.write",
    );
  });

  it("refuses a scope beyond the grant", async () => {
    const t = createOAuthTestApp(databases);
    const { client, tokens } = await connect(t, { scope: "notes.read" });
    for (const scope of ["notes.write", "notes.read notes.admin"]) {
      const res = await refresh(t.app, client, tokens.refresh_token, { scope });
      expect(res.status).toBe(400);
      expect(await errorOf(res)).toBe("invalid_scope");
    }
    // The failed attempts did not consume the refresh token.
    expect((await refresh(t.app, client, tokens.refresh_token)).status).toBe(
      200,
    );
  });

  it("refuses an expired refresh token", async () => {
    const t = createOAuthTestApp(databases);
    const { client, tokens } = await connect(t);
    t.clock.now += 30 * 86400 * 1000;
    const res = await refresh(t.app, client, tokens.refresh_token);
    expect(await errorOf(res)).toBe("invalid_grant");
  });

  it("refuses another client's refresh token", async () => {
    const t = createOAuthTestApp(databases);
    const { grantId, tokens } = await connect(t);
    const other = await registerClient(t.app);
    const res = await refresh(t.app, other, tokens.refresh_token);
    expect(await errorOf(res)).toBe("invalid_grant");
    expect(getOAuthGrant(t.db, grantId)).not.toBeNull();
  });

  it("refuses a resource other than the MCP endpoint", async () => {
    const t = createOAuthTestApp(databases);
    const { client, tokens } = await connect(t);
    const res = await refresh(t.app, client, tokens.refresh_token, {
      resource: "https://other.example/mcp",
    });
    expect(await errorOf(res)).toBe("invalid_target");
  });

  it("requires refresh_token", async () => {
    const t = createOAuthTestApp(databases);
    const { client } = await connect(t);
    const res = await tokenRequest(t.app, {
      grant_type: "refresh_token",
      client_id: client.clientId,
    });
    expect(await errorOf(res)).toBe("invalid_request");
  });
});

describe("other requests", () => {
  it("refuses other grant types", async () => {
    const t = createOAuthTestApp(databases);
    const client = await registerClient(t.app);
    const res = await tokenRequest(t.app, {
      grant_type: "client_credentials",
      client_id: client.clientId,
    });
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toBe("unsupported_grant_type");
    const missing = await tokenRequest(t.app, { client_id: client.clientId });
    expect(await errorOf(missing)).toBe("invalid_request");
  });

  it("refuses a body over 32 KiB", async () => {
    const t = createOAuthTestApp(databases);
    const res = await tokenRequest(t.app, {
      grant_type: "refresh_token",
      padding: "x".repeat(33 * 1024),
    });
    expect(res.status).toBe(413);
  });

  it("rate limits per client address", async () => {
    const t = createOAuthTestApp(databases);
    const client = await registerClient(t.app);
    const params = { grant_type: "refresh_token", client_id: client.clientId };
    for (let i = 0; i < 30; i++) {
      expect((await tokenRequest(t.app, params)).status).toBe(400);
    }
    const limited = await tokenRequest(t.app, params);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(limited.headers.get("cache-control")).toBe("no-store");
  });
});
