/**
 * RFC 7591 dynamic client registration: redirect URI rules, client
 * authentication methods, metadata validation, body limit, rate limit and
 * the audit line.
 */
import { describe, expect, it } from "bun:test";
import { getOAuthClient } from "../src/db/repository";
import { hashSecret } from "../src/oauth/secrets";
import {
  REDIRECT_URI,
  START,
  captureAudit,
  createOAuthTestApp,
  register,
  useTestHooks,
} from "./helpers/oauth-fixtures";
import type {
  OAuthErrorBody,
  RegistrationBody,
} from "./helpers/oauth-fixtures";

const { databases, restores } = useTestHooks();

describe("POST /oauth/register", () => {
  it("registers a public client", async () => {
    const t = createOAuthTestApp(databases);
    const res = await register(t.app, {
      client_name: "  Claude  ",
      redirect_uris: [REDIRECT_URI, "http://localhost:3333/callback"],
      token_endpoint_auth_method: "none",
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as RegistrationBody;
    expect(body).toEqual({
      client_id: expect.any(String),
      client_id_issued_at: Math.floor(START / 1000),
      client_name: "Claude",
      redirect_uris: [REDIRECT_URI, "http://localhost:3333/callback"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
    const stored = getOAuthClient(t.db, body.client_id);
    expect(stored?.tokenEndpointAuthMethod).toBe("none");
    expect(stored?.clientSecretHash).toBeNull();
  });

  it("defaults to client_secret_basic and issues a hashed secret", async () => {
    const t = createOAuthTestApp(databases);
    const res = await register(t.app, { redirect_uris: [REDIRECT_URI] });
    expect(res.status).toBe(201);
    const body = (await res.json()) as RegistrationBody;
    expect(body.token_endpoint_auth_method).toBe("client_secret_basic");
    expect(body.client_name).toBe("Unnamed client");
    expect(body.client_secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(body.client_secret_expires_at).toBe(0);
    const stored = getOAuthClient(t.db, body.client_id);
    expect(stored?.clientSecretHash).toBe(hashSecret(body.client_secret ?? ""));
  });

  it("issues a secret to client_secret_post clients", async () => {
    const t = createOAuthTestApp(databases);
    const res = await register(t.app, {
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "client_secret_post",
      grant_types: ["authorization_code"],
      response_types: ["code"],
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as RegistrationBody;
    expect(body.token_endpoint_auth_method).toBe("client_secret_post");
    expect(typeof body.client_secret).toBe("string");
  });

  it("audits the registration without the secret", async () => {
    const audit = captureAudit();
    restores.push(audit.restore);
    const t = createOAuthTestApp(databases);
    const res = await register(t.app, { redirect_uris: [REDIRECT_URI] });
    const body = (await res.json()) as RegistrationBody;
    expect(audit.lines).toEqual([
      {
        time: expect.any(String),
        event: "client_register",
        clientId: body.client_id,
        method: "client_secret_basic",
      },
    ]);
    expect(audit.raw.join("\n")).not.toContain(body.client_secret ?? "x");
  });

  const badRedirects: Array<[string, unknown]> = [
    ["missing", undefined],
    ["empty list", []],
    ["not a list", REDIRECT_URI],
    ["non-string", [42]],
    ["plain http on a public host", ["http://example.com/cb"]],
    ["a fragment", ["https://example.com/cb#frag"]],
    ["a relative URI", ["/callback"]],
    ["a custom scheme", ["myapp://callback"]],
    ["too long", [`https://example.com/${"a".repeat(2048)}`]],
    [
      "more than ten",
      Array.from({ length: 11 }, (_, i) => `https://example.com/${i}`),
    ],
  ];
  for (const [label, uris] of badRedirects) {
    it(`refuses redirect_uris: ${label}`, async () => {
      const t = createOAuthTestApp(databases);
      const res = await register(t.app, { redirect_uris: uris });
      expect(res.status).toBe(400);
      expect(((await res.json()) as OAuthErrorBody).error).toBe(
        "invalid_redirect_uri",
      );
    });
  }

  it("accepts http on every loopback host", async () => {
    const t = createOAuthTestApp(databases);
    const res = await register(t.app, {
      redirect_uris: [
        "http://localhost/cb",
        "http://127.0.0.1:8080/cb",
        "http://[::1]:9000/cb",
      ],
      token_endpoint_auth_method: "none",
    });
    expect(res.status).toBe(201);
  });

  const badMetadata: Array<[string, Record<string, unknown>]> = [
    [
      "an unknown auth method",
      { token_endpoint_auth_method: "private_key_jwt" },
    ],
    ["a non-string auth method", { token_endpoint_auth_method: 1 }],
    ["an unknown grant type", { grant_types: ["client_credentials"] }],
    [
      "grant types without authorization_code",
      { grant_types: ["refresh_token"] },
    ],
    ["grant types that are not a list", { grant_types: "authorization_code" }],
    ["response types other than code", { response_types: ["token"] }],
    ["response types with extras", { response_types: ["code", "token"] }],
    ["a non-string client_name", { client_name: 7 }],
    ["a client_name over 100 characters", { client_name: "x".repeat(101) }],
  ];
  for (const [label, extra] of badMetadata) {
    it(`refuses ${label}`, async () => {
      const t = createOAuthTestApp(databases);
      const res = await register(t.app, {
        redirect_uris: [REDIRECT_URI],
        ...extra,
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as OAuthErrorBody).error).toBe(
        "invalid_client_metadata",
      );
    });
  }

  it("refuses a body that is not a JSON object", async () => {
    const t = createOAuthTestApp(databases);
    for (const body of ["not json", "[1]", "null"]) {
      const res = await t.app.request("/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as OAuthErrorBody).error).toBe(
        "invalid_client_metadata",
      );
    }
  });

  it("refuses a body over 32 KiB", async () => {
    const t = createOAuthTestApp(databases);
    const res = await register(t.app, {
      redirect_uris: [REDIRECT_URI],
      padding: "x".repeat(33 * 1024),
    });
    expect(res.status).toBe(413);
  });

  it("rate limits registrations per client address", async () => {
    const t = createOAuthTestApp(databases);
    const headers = { "x-forwarded-for": "203.0.113.9" };
    for (let i = 0; i < 10; i++) {
      const ok = await register(
        t.app,
        { redirect_uris: [REDIRECT_URI] },
        headers,
      );
      expect(ok.status).toBe(201);
    }
    const limited = await register(
      t.app,
      { redirect_uris: [REDIRECT_URI] },
      headers,
    );
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(((await limited.json()) as OAuthErrorBody).error).toBeString();
    // Six seconds later one token has refilled (10 per minute).
    t.clock.now += 6000;
    const again = await register(t.app, { redirect_uris: [REDIRECT_URI] });
    expect(again.status).toBe(201);
  });
});
