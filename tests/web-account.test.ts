import { afterEach, describe, expect, test } from "bun:test";
import {
  createOAuthClient,
  createOAuthGrant,
  getOAuthGrant,
  getSessionByTokenHash,
  getUserById,
  touchOAuthGrant,
} from "../src/db/repository";
import { hashSecret } from "../src/oauth/secrets";
import type { SyncSnapshot } from "../src/obsidian/types";
import {
  ALICE,
  BOB,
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

/**
 * Register a client and grant it to a user.
 *
 * @param h - harness
 * @param userId - owner
 * @param options - ids, name, scope
 * @returns the grant id
 */
function seedGrant(
  h: Harness,
  userId: string,
  options: { id: string; clientId: string; name: string; scope: string },
): string {
  createOAuthClient(h.db, {
    clientId: options.clientId,
    clientName: options.name,
    redirectUris: [`https://${options.clientId}.example/callback`],
    tokenEndpointAuthMethod: "none",
    clientSecretHash: null,
    createdAt: "2026-12-10T00:00:00.000Z",
  });
  createOAuthGrant(h.db, {
    id: options.id,
    userId,
    clientId: options.clientId,
    scope: options.scope,
    createdAt: "2026-12-12T00:00:00.000Z",
  });
  return options.id;
}

/**
 * @param overrides - fields to replace
 * @returns a sync snapshot
 */
function snapshot(overrides: Partial<SyncSnapshot> = {}): SyncSnapshot {
  return {
    state: "running",
    message: null,
    since: "2026-12-15T00:00:00.000Z",
    usageBytes: 1.5 * 1024 * 1024,
    quotaBytes: 5 * 1024 * 1024 * 1024,
    ...overrides,
  };
}

describe("GET /account", () => {
  test("needs a session, then a vault", async () => {
    harness = createHarness();
    const anonymous = await harness.request("/account");
    expect(anonymous.headers.get("location")).toBe("/sign-in?next=%2Faccount");
    harness.signInAs(ALICE);
    const noVault = await harness.request("/account");
    expect(noVault.status).toBe(303);
    expect(noVault.headers.get("location")).toBe("/vault");
  });

  test("shows the vault, its sync and disk use", async () => {
    harness = createHarness();
    const { user, csrf } = harness.signInAs(ALICE, PERSONAL);
    const response = await harness.request("/account");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(harness.calls).toContain(`snapshot:${user.id}`);
    expect(html).toContain("gambol-topbar");
    expect(html).toContain("Sign out");
    expect(html).toContain('action="/sign-out"');
    expect(hiddenValue(html, "csrf")).toBe(csrf);
    expect(html).toContain(ALICE);
    expect(html).toContain("Personal");
    expect(html).toContain('data-state="running"');
    expect(html).toContain("Syncing");
    expect(html).toContain("1.5 MB of 5 GB");
    expect(html).toContain('class="gambol-progress"');
    expect(html).toContain("15 December 2026");
    expect(html).toContain('href="/vault"');
    expect(html).toContain("Choose a different vault");
    expect(html).toContain('href="/account/delete"');
    expect(html).not.toContain("style=");
    expect(html).not.toContain("<script");
  });

  test("names every sync state in words", async () => {
    const states: Array<[SyncSnapshot["state"], string]> = [
      ["restarting", "Reconnecting"],
      ["sign_in_required", "Sign-in needed"],
      ["over_quota", "Over quota"],
      ["stopped", "Stopped"],
      ["not_connected", "Not syncing"],
    ];
    for (const [state, words] of states) {
      harness = createHarness({
        snapshot: () => snapshot({ state, message: `Because ${state}.` }),
      });
      harness.signInAs(ALICE, PERSONAL);
      const html = await (await harness.request("/account")).text();
      expect(html).toContain(words);
      expect(html).toContain(`Because ${state}.`);
      harness.close();
      harness = null;
    }
  });

  test("shows an unmeasured disk use plainly", async () => {
    harness = createHarness({
      snapshot: () => snapshot({ usageBytes: null }),
    });
    harness.signInAs(ALICE, PERSONAL);
    const html = await (await harness.request("/account")).text();
    expect(html).toContain("Not measured yet");
    expect(html).not.toContain("gambol-progress");
  });

  test("warns when Obsidian needs a fresh sign-in", async () => {
    harness = createHarness({
      snapshot: () => snapshot({ state: "sign_in_required" }),
    });
    harness.signInAs(ALICE, PERSONAL);
    const html = await (await harness.request("/account")).text();
    expect(html).toContain("gambol-alert-warning");
    expect(html).toContain('href="/sign-in?next=%2Faccount"');
    expect(html).toContain("Sign in again");
  });

  test("warns from the stored flag too", async () => {
    harness = createHarness();
    const { user } = harness.signInAs(ALICE, PERSONAL);
    harness.db
      .query("UPDATE users SET obsidianSignInRequired = 1 WHERE id = ?")
      .run(user.id);
    const html = await (await harness.request("/account")).text();
    expect(html).toContain("Sign in again");
  });

  test("lists connected apps with their access and use", async () => {
    harness = createHarness();
    const { user, csrf } = harness.signInAs(ALICE, PERSONAL);
    seedGrant(harness, user.id, {
      id: "grant-r",
      clientId: "reader",
      name: "Reader App",
      scope: "notes.read",
    });
    seedGrant(harness, user.id, {
      id: "grant-w",
      clientId: "writer",
      name: "Writer App",
      scope: "notes.read notes.write",
    });
    touchOAuthGrant(harness.db, "grant-w", "2026-12-14T00:00:00.000Z");
    const html = await (await harness.request("/account")).text();
    expect(html).toContain(`value="${harness.config.mcpResource}"`);
    expect(html).toContain("readonly");
    expect(html).toContain("Reader App");
    expect(html).toContain("reader.example");
    expect(html).toContain(">Read<");
    expect(html).toContain("Writer App");
    expect(html).toContain(">Read and write<");
    expect(html).toContain("Never used");
    expect(html).toContain("14 December 2026");
    expect(html).toContain("12 December 2026");
    expect(html).toContain('action="/account/connections/grant-r/revoke"');
    expect(html).toContain('action="/account/connections/grant-w/revoke"');
    expect(html).toContain("gambol-btn-danger-quiet");
    expect(html.split(`value="${csrf}"`).length).toBeGreaterThanOrEqual(3);
  });

  test("shows an empty state with no connected apps", async () => {
    harness = createHarness();
    harness.signInAs(ALICE, PERSONAL);
    const html = await (await harness.request("/account")).text();
    expect(html).toContain("No apps connected yet");
    expect(html).toContain("custom connector");
  });

  test("shows notices as status alerts", async () => {
    harness = createHarness();
    harness.signInAs(ALICE, PERSONAL);
    const connected = await (
      await harness.request("/account?notice=vault-connected")
    ).text();
    expect(connected).toContain("gambol-alert-success");
    expect(connected).toContain('role="status"');
    expect(connected).toContain("Vault connected");
    const revoked = await (
      await harness.request("/account?notice=revoked")
    ).text();
    expect(revoked).toContain("App disconnected");
    const unknown = await (
      await harness.request("/account?notice=%3Cb%3E")
    ).text();
    expect(unknown).not.toContain("gambol-alert-success");
  });
});

describe("POST /account/connections/:id/revoke", () => {
  test("revokes the user's own grant", async () => {
    harness = createHarness();
    const { user, csrf } = harness.signInAs(ALICE, PERSONAL);
    seedGrant(harness, user.id, {
      id: "grant-1",
      clientId: "c1",
      name: "App",
      scope: "notes.read",
    });
    const response = await harness.request(
      "/account/connections/grant-1/revoke",
      { form: { csrf } },
    );
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/account?notice=revoked");
    expect(getOAuthGrant(harness.db, "grant-1")).toBeNull();
    expect(harness.audits).toContainEqual(
      expect.objectContaining({
        event: "grant_revoke",
        userId: user.id,
        grantId: "grant-1",
      }),
    );
  });

  test("never revokes another user's grant", async () => {
    harness = createHarness();
    const bob = harness.signInAs(BOB, PERSONAL);
    seedGrant(harness, bob.user.id, {
      id: "grant-bob",
      clientId: "c2",
      name: "Bob's app",
      scope: "notes.read",
    });
    const { csrf } = harness.signInAs(ALICE, PERSONAL);
    const response = await harness.request(
      "/account/connections/grant-bob/revoke",
      { form: { csrf } },
    );
    expect(response.headers.get("location")).toBe("/account?notice=not-found");
    expect(getOAuthGrant(harness.db, "grant-bob")).not.toBeNull();
  });

  test("needs the CSRF token", async () => {
    harness = createHarness();
    const { user } = harness.signInAs(ALICE, PERSONAL);
    seedGrant(harness, user.id, {
      id: "grant-1",
      clientId: "c1",
      name: "App",
      scope: "notes.read",
    });
    const response = await harness.request(
      "/account/connections/grant-1/revoke",
      { form: { csrf: "nope" } },
    );
    expect(response.status).toBe(403);
    expect(getOAuthGrant(harness.db, "grant-1")).not.toBeNull();
  });
});

describe("deleting the account", () => {
  test("the confirmation page names the consequences", async () => {
    harness = createHarness();
    const { csrf } = harness.signInAs(ALICE, PERSONAL);
    const html = await (await harness.request("/account/delete")).text();
    expect(html).toContain("Stops syncing");
    expect(html).toContain("Obsidian Sync");
    expect(html).toContain("disconnects every app");
    expect(html).toContain('href="/account"');
    expect(html).toContain("Cancel");
    expect(html).toContain("gambol-btn-danger");
    expect(html).toContain('action="/account/delete"');
    expect(hiddenValue(html, "csrf")).toBe(csrf);
  });

  test("stops sync, deletes the data, then the user and everything it owns", async () => {
    harness = createHarness();
    const { user, csrf, token } = harness.signInAs(ALICE, PERSONAL);
    seedGrant(harness, user.id, {
      id: "grant-1",
      clientId: "c1",
      name: "App",
      scope: "notes.read",
    });
    const response = await harness.request("/account/delete", {
      form: { csrf },
    });
    expect(response.status).toBe(200);
    expect(harness.calls).toEqual([
      `stop:${user.id}`,
      `deleteUserData:${user.id}`,
    ]);
    expect(getUserById(harness.db, user.id)).toBeNull();
    expect(getSessionByTokenHash(harness.db, hashSecret(token))).toBeNull();
    expect(getOAuthGrant(harness.db, "grant-1")).toBeNull();
    expect(harness.cookies.has("notes_mcp_session")).toBe(false);
    const html = await response.text();
    expect(html).toContain("Your account has been deleted");
    expect(html).toContain('href="/sign-in"');
    expect(harness.audits).toContainEqual(
      expect.objectContaining({ event: "account_delete", userId: user.id }),
    );
  });

  test("needs the CSRF token", async () => {
    harness = createHarness();
    const { user } = harness.signInAs(ALICE, PERSONAL);
    const response = await harness.request("/account/delete", {
      form: { csrf: "" },
    });
    expect(response.status).toBe(403);
    expect(getUserById(harness.db, user.id)).not.toBeNull();
    expect(harness.calls).toEqual([]);
  });
});
