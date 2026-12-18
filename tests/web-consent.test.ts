import { afterEach, describe, expect, test } from "bun:test";
import {
  createOAuthAuthorizationRequest,
  createOAuthClient,
  getOAuthAuthorizationRequest,
  getOAuthCode,
  listOAuthGrantsForUser,
} from "../src/db/repository";
import { hashSecret } from "../src/oauth/secrets";
import {
  ALICE,
  ORIGIN,
  PERSONAL,
  createHarness,
  hiddenValue,
  type Harness,
} from "./web-fixtures";

let harness: Harness | null = null;

afterEach(() => {
  harness?.close();
  harness = null;
});

const REDIRECT = "https://claude.ai/api/mcp/auth_callback";

/**
 * Register a client and a pending authorization request.
 *
 * @param h - harness
 * @param options - scope, client name, expiry offset in ms
 * @returns the request id
 */
function seedRequest(
  h: Harness,
  options: { scope?: string; clientName?: string; expiresInMs?: number } = {},
): string {
  const at = new Date(h.clock.now).toISOString();
  createOAuthClient(h.db, {
    clientId: "client-1",
    clientName: options.clientName ?? "Claude",
    redirectUris: [REDIRECT],
    tokenEndpointAuthMethod: "none",
    clientSecretHash: null,
    createdAt: at,
  });
  const id = `request-${Math.random().toString(36).slice(2)}`;
  createOAuthAuthorizationRequest(h.db, {
    id,
    clientId: "client-1",
    redirectUri: REDIRECT,
    state: "state-xyz",
    codeChallenge: "challenge-abc",
    resource: `${ORIGIN}/mcp`,
    scope: options.scope ?? "notes.read notes.write",
    createdAt: at,
    expiresAt: new Date(
      h.clock.now + (options.expiresInMs ?? 600_000),
    ).toISOString(),
  });
  return id;
}

describe("GET /authorize", () => {
  test("sends a visitor to sign in and back", async () => {
    harness = createHarness();
    const id = seedRequest(harness);
    const response = await harness.request(`/authorize?request=${id}`);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(
      `/sign-in?next=${encodeURIComponent(`/authorize?request=${id}`)}`,
    );
  });

  test("sends a user without a vault to pick one first", async () => {
    harness = createHarness();
    harness.signInAs(ALICE);
    const id = seedRequest(harness);
    const response = await harness.request(`/authorize?request=${id}`);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(
      `/vault?next=${encodeURIComponent(`/authorize?request=${id}`)}`,
    );
  });

  test("explains a missing or expired request", async () => {
    harness = createHarness();
    harness.signInAs(ALICE, PERSONAL);
    const expired = seedRequest(harness, { expiresInMs: -1 });
    for (const path of [
      "/authorize",
      "/authorize?request=unknown",
      `/authorize?request=${expired}`,
    ]) {
      const response = await harness.request(path);
      expect(response.status).toBe(400);
      expect(await response.text()).toContain(
        "This connection request has expired. Go back to your app and connect again.",
      );
    }
  });

  test("shows who is asking and what it may do", async () => {
    harness = createHarness();
    const { csrf } = harness.signInAs(ALICE, PERSONAL);
    const id = seedRequest(harness, { clientName: "Claude <b>x</b>" });
    const response = await harness.request(`/authorize?request=${id}`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("gambol-consent");
    expect(html).toContain("Claude &lt;b&gt;x&lt;/b&gt;");
    expect(html).not.toContain("<b>x</b>");
    expect(html).toContain("claude.ai");
    expect(html).toContain("gambol-alert-warning");
    expect(html).toContain(`Signed in as ${ALICE}`);
    expect(html).toContain("Read and search your notes");
    expect(html).toContain("Create and edit notes");
    expect(html).toMatch(/role="switch"[^>]*checked|checked[^>]*role="switch"/);
    expect(html).toContain('value="deny"');
    expect(html).toContain('value="allow"');
    expect(hiddenValue(html, "csrf")).toBe(csrf);
    expect(hiddenValue(html, "request")).toBe(id);
    expect(html).not.toContain("style=");
  });

  test("a read-only request has no write switch", async () => {
    harness = createHarness();
    harness.signInAs(ALICE, PERSONAL);
    const id = seedRequest(harness, { scope: "notes.read" });
    const html = await (
      await harness.request(`/authorize?request=${id}`)
    ).text();
    expect(html).toContain("Read and search your notes");
    expect(html).not.toContain("Create and edit notes");
  });
});

describe("POST /authorize", () => {
  test("Allow creates a grant and a hashed single-use code", async () => {
    harness = createHarness();
    const { user, csrf } = harness.signInAs(ALICE, PERSONAL);
    const id = seedRequest(harness);
    const response = await harness.request("/authorize", {
      form: { csrf, request: id, decision: "allow", write: "on" },
    });
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get("location")!);
    expect(`${location.origin}${location.pathname}`).toBe(REDIRECT);
    expect(location.searchParams.get("state")).toBe("state-xyz");
    expect(location.searchParams.get("iss")).toBe(ORIGIN);
    const code = location.searchParams.get("code")!;
    expect(code.length).toBeGreaterThanOrEqual(43);

    const grants = listOAuthGrantsForUser(harness.db, user.id);
    expect(grants).toHaveLength(1);
    expect(grants[0]!.scope).toBe("notes.read notes.write");
    expect(grants[0]!.clientId).toBe("client-1");

    expect(getOAuthCode(harness.db, code)).toBeNull();
    const stored = getOAuthCode(harness.db, hashSecret(code))!;
    expect(stored.grantId).toBe(grants[0]!.id);
    expect(stored.redirectUri).toBe(REDIRECT);
    expect(stored.codeChallenge).toBe("challenge-abc");
    expect(stored.resource).toBe(`${ORIGIN}/mcp`);
    expect(stored.expiresAt).toBe(
      new Date(harness.clock.now + 60_000).toISOString(),
    );
    expect(getOAuthAuthorizationRequest(harness.db, id)).toBeNull();
    expect(harness.audits).toContainEqual(
      expect.objectContaining({
        event: "consent",
        userId: user.id,
        clientId: "client-1",
        scope: "notes.read notes.write",
        outcome: "allowed",
      }),
    );
    expect(JSON.stringify(harness.audits)).not.toContain(code);
  });

  test("turning the write switch off grants read only", async () => {
    harness = createHarness();
    const { user, csrf } = harness.signInAs(ALICE, PERSONAL);
    const id = seedRequest(harness);
    await harness.request("/authorize", {
      form: { csrf, request: id, decision: "allow" },
    });
    expect(listOAuthGrantsForUser(harness.db, user.id)[0]!.scope).toBe(
      "notes.read",
    );
  });

  test("a forged write field cannot widen a read-only request", async () => {
    harness = createHarness();
    const { user, csrf } = harness.signInAs(ALICE, PERSONAL);
    const id = seedRequest(harness, { scope: "notes.read" });
    await harness.request("/authorize", {
      form: { csrf, request: id, decision: "allow", write: "on" },
    });
    expect(listOAuthGrantsForUser(harness.db, user.id)[0]!.scope).toBe(
      "notes.read",
    );
  });

  test("Deny redirects with access_denied and grants nothing", async () => {
    harness = createHarness();
    const { user, csrf } = harness.signInAs(ALICE, PERSONAL);
    const id = seedRequest(harness);
    const response = await harness.request("/authorize", {
      form: { csrf, request: id, decision: "deny" },
    });
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get("location")!);
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(location.searchParams.get("state")).toBe("state-xyz");
    expect(location.searchParams.get("iss")).toBe(ORIGIN);
    expect(location.searchParams.get("code")).toBeNull();
    expect(listOAuthGrantsForUser(harness.db, user.id)).toHaveLength(0);
    expect(getOAuthAuthorizationRequest(harness.db, id)).toBeNull();
    expect(harness.audits).toContainEqual(
      expect.objectContaining({ event: "consent", outcome: "denied" }),
    );
  });

  test("a request can be answered once only", async () => {
    harness = createHarness();
    const { user, csrf } = harness.signInAs(ALICE, PERSONAL);
    const id = seedRequest(harness);
    await harness.request("/authorize", {
      form: { csrf, request: id, decision: "allow" },
    });
    const again = await harness.request("/authorize", {
      form: { csrf, request: id, decision: "allow" },
    });
    expect(again.status).toBe(400);
    expect(await again.text()).toContain("This connection request has expired");
    expect(listOAuthGrantsForUser(harness.db, user.id)).toHaveLength(1);
  });

  test("an expired request grants nothing", async () => {
    harness = createHarness();
    const { user, csrf } = harness.signInAs(ALICE, PERSONAL);
    const id = seedRequest(harness);
    harness.clock.now += 600_000;
    const response = await harness.request("/authorize", {
      form: { csrf, request: id, decision: "allow" },
    });
    expect(response.status).toBe(400);
    expect(listOAuthGrantsForUser(harness.db, user.id)).toHaveLength(0);
  });

  test("refuses a missing CSRF token or a foreign origin", async () => {
    harness = createHarness();
    const { user, csrf } = harness.signInAs(ALICE, PERSONAL);
    const id = seedRequest(harness);
    const noCsrf = await harness.request("/authorize", {
      form: { request: id, decision: "allow" },
    });
    expect(noCsrf.status).toBe(403);
    const foreign = await harness.request("/authorize", {
      form: { csrf, request: id, decision: "allow" },
      origin: "https://evil.example",
    });
    expect(foreign.status).toBe(403);
    expect(listOAuthGrantsForUser(harness.db, user.id)).toHaveLength(0);
    expect(getOAuthAuthorizationRequest(harness.db, id)).not.toBeNull();
  });

  test("an unknown decision consumes nothing", async () => {
    harness = createHarness();
    const { csrf } = harness.signInAs(ALICE, PERSONAL);
    const id = seedRequest(harness);
    const response = await harness.request("/authorize", {
      form: { csrf, request: id, decision: "maybe" },
    });
    expect(response.status).toBe(400);
    expect(getOAuthAuthorizationRequest(harness.db, id)).not.toBeNull();
  });
});
