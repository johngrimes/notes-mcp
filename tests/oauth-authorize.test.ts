/**
 * GET /oauth/authorize: client and redirect URI verification (never
 * redirecting before both are known), redirected errors, the required
 * resource, scope defaults, and the stored pending request.
 */
import { describe, expect, it } from "bun:test";
import { getOAuthAuthorizationRequest } from "../src/db/repository";
import {
  AUTHORIZATION_REQUEST_TTL_SECONDS,
  pkceS256Challenge,
} from "../src/oauth/secrets";
import {
  ORIGIN,
  REDIRECT_URI,
  RESOURCE,
  START,
  VERIFIER,
  authorizeUrl,
  createOAuthTestApp,
  registerClient,
  startAuthorization,
  useTestHooks,
} from "./helpers/oauth-fixtures";

const { databases } = useTestHooks();

/**
 * @param res - a redirect response
 * @returns the redirect's query parameters
 */
function redirectParams(res: Response): URLSearchParams {
  const location = res.headers.get("location") ?? "";
  expect(location.startsWith(REDIRECT_URI)).toBe(true);
  return new URL(location).searchParams;
}

describe("GET /oauth/authorize", () => {
  it("stores the pending request and sends the user to consent", async () => {
    const t = createOAuthTestApp(databases);
    const { clientId } = await registerClient(t.app);
    const res = await t.app.request(authorizeUrl(clientId));
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location") ?? "", ORIGIN);
    expect(location.pathname).toBe("/authorize");
    const id = location.searchParams.get("request") ?? "";
    expect(getOAuthAuthorizationRequest(t.db, id)).toEqual({
      id,
      clientId,
      redirectUri: REDIRECT_URI,
      state: "xyz",
      codeChallenge: pkceS256Challenge(VERIFIER),
      resource: RESOURCE,
      scope: "notes.read notes.write",
      createdAt: new Date(START).toISOString(),
      expiresAt: new Date(
        START + AUTHORIZATION_REQUEST_TTL_SECONDS * 1000,
      ).toISOString(),
    });
  });

  it("stores a null state when none is sent", async () => {
    const t = createOAuthTestApp(databases);
    const { clientId } = await registerClient(t.app);
    const id = await startAuthorization(t.app, clientId, { state: null });
    expect(getOAuthAuthorizationRequest(t.db, id)?.state).toBeNull();
  });

  it("shows an error page, never redirecting, for an unknown client", async () => {
    const t = createOAuthTestApp(databases);
    for (const url of [
      authorizeUrl("no-such-client"),
      authorizeUrl("x", { client_id: null }),
    ]) {
      const res = await t.app.request(url);
      expect(res.status).toBe(400);
      expect(res.headers.get("location")).toBeNull();
      expect(res.headers.get("content-type")).toContain("text/html");
      expect(await res.text()).toContain("<title>");
    }
  });

  it("shows an error page for a redirect_uri that is not registered", async () => {
    const t = createOAuthTestApp(databases);
    const { clientId } = await registerClient(t.app);
    for (const redirect of [
      "https://evil.example/cb",
      `${REDIRECT_URI}/extra`,
      null,
    ]) {
      const res = await t.app.request(
        authorizeUrl(clientId, { redirect_uri: redirect }),
      );
      expect(res.status).toBe(400);
      expect(res.headers.get("location")).toBeNull();
      expect(res.headers.get("content-type")).toContain("text/html");
    }
  });

  const redirected: Array<[string, Record<string, string | null>, string]> = [
    [
      "a missing response_type",
      { response_type: null },
      "unsupported_response_type",
    ],
    [
      "response_type token",
      { response_type: "token" },
      "unsupported_response_type",
    ],
    ["a missing code_challenge", { code_challenge: null }, "invalid_request"],
    [
      "a malformed code_challenge",
      { code_challenge: "short" },
      "invalid_request",
    ],
    [
      "a missing challenge method",
      { code_challenge_method: null },
      "invalid_request",
    ],
    [
      "the plain challenge method",
      { code_challenge_method: "plain" },
      "invalid_request",
    ],
    ["a missing resource", { resource: null }, "invalid_request"],
    [
      "another resource",
      { resource: "https://other.example/mcp" },
      "invalid_target",
    ],
    ["an unknown scope", { scope: "notes.read notes.delete" }, "invalid_scope"],
  ];
  for (const [label, overrides, error] of redirected) {
    it(`redirects ${error} for ${label}`, async () => {
      const t = createOAuthTestApp(databases);
      const { clientId } = await registerClient(t.app);
      const res = await t.app.request(authorizeUrl(clientId, overrides));
      expect(res.status).toBe(302);
      const params = redirectParams(res);
      expect(params.get("error")).toBe(error);
      expect(params.get("error_description")).toBeString();
      expect(params.get("state")).toBe("xyz");
      expect(params.get("iss")).toBe(ORIGIN);
    });
  }

  it("says resource is required when it is missing", async () => {
    const t = createOAuthTestApp(databases);
    const { clientId } = await registerClient(t.app);
    const res = await t.app.request(authorizeUrl(clientId, { resource: null }));
    expect(redirectParams(res).get("error_description")).toBe(
      "resource is required",
    );
  });

  it("refuses an oversized state without echoing it", async () => {
    const t = createOAuthTestApp(databases);
    const { clientId } = await registerClient(t.app);
    const res = await t.app.request(
      authorizeUrl(clientId, { state: "s".repeat(1025) }),
    );
    const params = redirectParams(res);
    expect(params.get("error")).toBe("invalid_request");
    expect(params.get("state")).toBeNull();
    expect(params.get("iss")).toBe(ORIGIN);
  });

  it("accepts a state of exactly 1024 characters", async () => {
    const t = createOAuthTestApp(databases);
    const { clientId } = await registerClient(t.app);
    const id = await startAuthorization(t.app, clientId, {
      state: "s".repeat(1024),
    });
    expect(getOAuthAuthorizationRequest(t.db, id)?.state).toHaveLength(1024);
  });

  const scopes: Array<[string, string | null, string]> = [
    ["absent", null, "notes.read notes.write"],
    ["empty", "", "notes.read notes.write"],
    ["read only", "notes.read", "notes.read"],
    ["write only (read is added)", "notes.write", "notes.read notes.write"],
    ["reordered", "notes.write notes.read", "notes.read notes.write"],
  ];
  for (const [label, scope, stored] of scopes) {
    it(`stores scope "${stored}" when the request's is ${label}`, async () => {
      const t = createOAuthTestApp(databases);
      const { clientId } = await registerClient(t.app);
      const id = await startAuthorization(t.app, clientId, { scope });
      expect(getOAuthAuthorizationRequest(t.db, id)?.scope).toBe(stored);
    });
  }
});
