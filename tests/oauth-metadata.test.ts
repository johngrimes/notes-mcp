/**
 * RFC 9728 protected resource metadata and RFC 8414 authorization server
 * metadata.
 */
import { describe, expect, it } from "bun:test";
import {
  ORIGIN,
  RESOURCE,
  createOAuthTestApp,
  testConfig,
  useTestHooks,
} from "./helpers/oauth-fixtures";
import {
  bearerChallenge,
  protectedResourceMetadataUrl,
} from "../src/oauth/metadata";

const { databases } = useTestHooks();

describe("protected resource metadata", () => {
  for (const path of [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp",
  ]) {
    it(`is served at ${path}`, async () => {
      const { app } = createOAuthTestApp(databases);
      const res = await app.request(path);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        resource: RESOURCE,
        authorization_servers: [ORIGIN],
        scopes_supported: ["notes.read", "notes.write"],
        bearer_methods_supported: ["header"],
        resource_name: "Obsidian notes",
      });
    });
  }
});

describe("authorization server metadata", () => {
  it("describes every endpoint and capability", async () => {
    const { app } = createOAuthTestApp(databases);
    const res = await app.request("/.well-known/oauth-authorization-server");
    expect(res.status).toBe(200);
    const methods = ["none", "client_secret_basic", "client_secret_post"];
    expect(await res.json()).toEqual({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/oauth/authorize`,
      token_endpoint: `${ORIGIN}/oauth/token`,
      registration_endpoint: `${ORIGIN}/oauth/register`,
      revocation_endpoint: `${ORIGIN}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: methods,
      revocation_endpoint_auth_methods_supported: methods,
      scopes_supported: ["notes.read", "notes.write"],
      authorization_response_iss_parameter_supported: true,
    });
  });
});

describe("bearer challenges", () => {
  const config = testConfig();
  const url = `${ORIGIN}/.well-known/oauth-protected-resource/mcp`;

  it("points at the protected resource metadata", () => {
    expect(protectedResourceMetadataUrl(config)).toBe(url);
    expect(bearerChallenge(config)).toBe(`Bearer resource_metadata="${url}"`);
  });

  it("adds an error and scope when given", () => {
    expect(bearerChallenge(config, { error: "invalid_token" })).toBe(
      `Bearer error="invalid_token", resource_metadata="${url}"`,
    );
    expect(
      bearerChallenge(config, {
        error: "insufficient_scope",
        scope: "notes.read notes.write",
      }),
    ).toBe(
      `Bearer error="insufficient_scope", scope="notes.read notes.write", resource_metadata="${url}"`,
    );
  });
});
