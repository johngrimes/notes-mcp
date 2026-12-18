/**
 * POST /oauth/revoke (RFC 7009): the authenticated owner of an access or
 * refresh token revokes its whole grant; anything else is a quiet 200,
 * except failed client authentication.
 */
import { describe, expect, it } from "bun:test";
import { getOAuthGrant } from "../src/db/repository";
import {
  captureAudit,
  connect,
  createOAuthTestApp,
  registerClient,
  withClientAuth,
  useTestHooks,
} from "./helpers/oauth-fixtures";
import type {
  OAuthErrorBody,
  OAuthTestApp,
  TestClient,
} from "./helpers/oauth-fixtures";

const { databases, restores } = useTestHooks();

/**
 * POST a revocation as a client.
 *
 * @param t - app under test
 * @param client - authenticating client
 * @param token - token to revoke
 * @returns the response
 */
function revoke(
  t: OAuthTestApp,
  client: TestClient,
  token: string,
): Promise<Response> {
  const { params, headers } = withClientAuth(client, { token });
  return Promise.resolve(
    t.app.request("/oauth/revoke", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...headers,
      },
      body: new URLSearchParams(params).toString(),
    }),
  );
}

describe("POST /oauth/revoke", () => {
  for (const kind of ["access_token", "refresh_token"] as const) {
    it(`revokes the grant behind a ${kind}`, async () => {
      const audit = captureAudit();
      restores.push(audit.restore);
      const t = createOAuthTestApp(databases);
      const { client, grantId, tokens } = await connect(t);
      const res = await revoke(t, client, tokens[kind]);
      expect(res.status).toBe(200);
      expect(getOAuthGrant(t.db, grantId)).toBeNull();
      expect(audit.lines.at(-1)).toEqual({
        time: expect.any(String),
        event: "token_revoke",
        reason: "client_request",
        clientId: client.clientId,
        grantId,
      });
      expect(audit.raw.join("\n")).not.toContain(tokens[kind]);
    });
  }

  it("revokes for a confidential client", async () => {
    const t = createOAuthTestApp(databases);
    const { client, grantId, tokens } = await connect(t, {
      method: "client_secret_basic",
    });
    expect((await revoke(t, client, tokens.refresh_token)).status).toBe(200);
    expect(getOAuthGrant(t.db, grantId)).toBeNull();
  });

  it("ignores another client's token", async () => {
    const t = createOAuthTestApp(databases);
    const { grantId, tokens } = await connect(t);
    const other = await registerClient(t.app);
    expect((await revoke(t, other, tokens.access_token)).status).toBe(200);
    expect(getOAuthGrant(t.db, grantId)).not.toBeNull();
  });

  it("answers 200 for unknown or missing tokens", async () => {
    const t = createOAuthTestApp(databases);
    const client = await registerClient(t.app);
    expect((await revoke(t, client, "unknown")).status).toBe(200);
    expect((await revoke(t, client, "")).status).toBe(200);
  });

  it("refuses failed client authentication", async () => {
    const t = createOAuthTestApp(databases);
    const { client, grantId, tokens } = await connect(t, {
      method: "client_secret_basic",
    });
    const res = await revoke(
      t,
      { ...client, clientSecret: "wrong" },
      tokens.access_token,
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toStartWith("Basic");
    expect(((await res.json()) as OAuthErrorBody).error).toBe("invalid_client");
    expect(getOAuthGrant(t.db, grantId)).not.toBeNull();
  });
});
