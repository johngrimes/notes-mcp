import { afterEach, describe, expect, test } from "bun:test";
import { getUserById } from "../src/db/repository";
import type { ConnectVaultResult } from "../src/obsidian/types";
import {
  ALICE,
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

const E2E_PASSWORD = "vault-encryption-secret-5521";

describe("GET /vault", () => {
  test("needs a session", async () => {
    harness = createHarness();
    const response = await harness.request("/vault?next=%2Faccount");
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(
      "/sign-in?next=%2Fvault%3Fnext%3D%252Faccount",
    );
  });

  test("lists the remote vaults as radios", async () => {
    harness = createHarness();
    const { user, csrf } = harness.signInAs(ALICE, PERSONAL);
    const response = await harness.request(
      "/vault?next=%2Fauthorize%3Frequest%3Dr",
    );
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(harness.calls).toEqual([`listRemoteVaults:${user.id}`]);
    expect(html).toContain("Personal");
    expect(html).toContain("Family");
    expect(html).toContain("Europe");
    expect(html).toContain(">Shared<");
    expect(html).toContain(">Connected<");
    expect(html).toContain('type="radio"');
    expect(html).toMatch(/value="v1"[^>]*checked|checked[^>]*value="v1"/);
    expect(html).toContain("Connect vault");
    expect(html).toContain("gambol-fieldset");
    expect(hiddenValue(html, "csrf")).toBe(csrf);
    expect(hiddenValue(html, "next")).toBe("/authorize?request=r");
    expect(html).toContain("Sign out");
    expect(html).not.toContain("style=");
  });

  test("shows an empty state when the account has no vaults", async () => {
    harness = createHarness({
      obsidian: { listRemoteVaults: async () => ({ kind: "ok", vaults: [] }) },
    });
    harness.signInAs(ALICE);
    const html = await (await harness.request("/vault")).text();
    expect(html).toContain("Your Obsidian account has no synced vaults yet");
    expect(html).toContain("gambol-empty");
    expect(html).not.toContain("Connect vault");
  });

  test("sends the user to sign in again when the Obsidian session ended", async () => {
    harness = createHarness({
      obsidian: {
        listRemoteVaults: async () => ({ kind: "sign_in_required" }),
      },
    });
    const { user } = harness.signInAs(ALICE);
    const response = await harness.request("/vault");
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(
      "/sign-in?next=%2Fvault&notice=sign-in-again",
    );
    expect(getUserById(harness.db, user.id)!.obsidianSignInRequired).toBe(true);
    const html = await (
      await harness.request("/sign-in?next=%2Fvault&notice=sign-in-again")
    ).text();
    expect(html).toContain("Sign in again");
  });

  test("offers a retry when Obsidian can't be reached", async () => {
    harness = createHarness({
      obsidian: {
        listRemoteVaults: async () => ({ kind: "error", message: "timeout x" }),
      },
    });
    harness.signInAs(ALICE);
    const response = await harness.request("/vault?next=%2Faccount");
    expect(response.status).toBe(502);
    const html = await response.text();
    expect(html).toContain("gambol-alert-danger");
    expect(html).toContain("Try again");
    expect(html).toContain('href="/vault?next=%2Faccount"');
    expect(html).not.toContain("timeout x");
  });
});

describe("POST /vault", () => {
  test("needs the CSRF token and the app's origin", async () => {
    harness = createHarness();
    const { csrf } = harness.signInAs(ALICE);
    const noCsrf = await harness.request("/vault", { form: { vaultId: "v1" } });
    expect(noCsrf.status).toBe(403);
    const otherOrigin = await harness.request("/vault", {
      form: { vaultId: "v1", csrf },
      origin: "https://evil.example",
    });
    expect(otherOrigin.status).toBe(403);
    expect(harness.calls).toEqual([]);
  });

  test("without a session sends the user to sign in", async () => {
    harness = createHarness();
    const response = await harness.request("/vault", {
      form: { vaultId: "v1", csrf: "x" },
    });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/sign-in");
    expect(harness.calls).toEqual([]);
  });

  test("connects a first vault and starts syncing it", async () => {
    harness = createHarness();
    const { user, csrf } = harness.signInAs(ALICE);
    const response = await harness.request("/vault", {
      form: { vaultId: "v1", csrf, next: "" },
    });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(
      "/account?notice=vault-connected",
    );
    expect(harness.calls).toEqual([
      `connectVault:${user.id},v1`,
      `start:${user.id},dir-v1`,
    ]);
    const stored = getUserById(harness.db, user.id)!;
    expect(stored.vaultId).toBe("v1");
    expect(stored.vaultName).toBe("Personal");
    expect(stored.vaultDir).toBe("dir-v1");
    expect(harness.audits).toContainEqual(
      expect.objectContaining({
        event: "vault_connect",
        userId: user.id,
        vaultId: "v1",
      }),
    );
  });

  test("returns to a safe next after connecting", async () => {
    harness = createHarness();
    const { csrf } = harness.signInAs(ALICE);
    const response = await harness.request("/vault", {
      form: { vaultId: "v1", csrf, next: "/authorize?request=r" },
    });
    expect(response.headers.get("location")).toBe("/authorize?request=r");
    const unsafe = await harness.request("/vault", {
      form: { vaultId: "v2", csrf, next: "https://evil.example" },
    });
    expect(unsafe.headers.get("location")).toBe(
      "/account?notice=vault-connected",
    );
  });

  test("switching connects the new vault before stopping and removing the old", async () => {
    harness = createHarness();
    const { user, csrf } = harness.signInAs(ALICE, PERSONAL);
    await harness.request("/vault", { form: { vaultId: "v2", csrf } });
    expect(harness.calls).toEqual([
      `connectVault:${user.id},v2`,
      `stop:${user.id}`,
      `disconnectVault:${user.id},dir-v1`,
      `start:${user.id},dir-v2`,
    ]);
    expect(getUserById(harness.db, user.id)!.vaultDir).toBe("dir-v2");
  });

  test("choosing the current vault changes nothing", async () => {
    harness = createHarness();
    const { csrf } = harness.signInAs(ALICE, PERSONAL);
    const response = await harness.request("/vault", {
      form: { vaultId: "v1", csrf, next: "/authorize?request=r" },
    });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/authorize?request=r");
    expect(harness.calls).toEqual([]);
  });

  test("asks for a vault when none is chosen", async () => {
    harness = createHarness();
    const { csrf } = harness.signInAs(ALICE);
    const response = await harness.request("/vault", { form: { csrf } });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Choose a vault");
    expect(harness.calls.some((call) => call.startsWith("connectVault"))).toBe(
      false,
    );
  });

  test("prompts for the encryption password, then passes it on", async () => {
    const results: ConnectVaultResult[] = [
      { kind: "e2e_password_required" },
      { kind: "e2e_password_invalid" },
      { kind: "ok", vaultDir: "dir-v2", vaultName: "Family" },
    ];
    harness = createHarness({
      obsidian: { connectVault: async () => results.shift()! },
    });
    const { user, csrf } = harness.signInAs(ALICE);
    const prompt = await harness.request("/vault", {
      form: { vaultId: "v2", csrf, next: "" },
    });
    expect(prompt.status).toBe(200);
    const promptHtml = await prompt.text();
    expect(promptHtml).toContain(
      "This vault uses end-to-end encryption. Enter its encryption password.",
    );
    expect(promptHtml).toContain('name="e2ePassword"');
    expect(promptHtml).toMatch(/value="v2"[^>]*checked|checked[^>]*value="v2"/);

    const wrong = await harness.request("/vault", {
      form: { vaultId: "v2", csrf, e2ePassword: E2E_PASSWORD },
    });
    expect(wrong.status).toBe(400);
    const wrongHtml = await wrong.text();
    expect(wrongHtml).toContain("That encryption password didn’t work");
    expect(wrongHtml).toContain('aria-invalid="true"');

    const ok = await harness.request("/vault", {
      form: { vaultId: "v2", csrf, e2ePassword: E2E_PASSWORD },
    });
    expect(ok.status).toBe(303);
    expect(harness.calls).toContain(`connectVault:${user.id},v2,e2e`);
    expect(harness.transcript.join("\n")).not.toContain(E2E_PASSWORD);
  });

  test("explains a vault that is gone or a failure", async () => {
    const results: ConnectVaultResult[] = [
      { kind: "not_found" },
      { kind: "error", message: "boom detail" },
    ];
    harness = createHarness({
      obsidian: { connectVault: async () => results.shift()! },
    });
    const { csrf } = harness.signInAs(ALICE);
    const gone = await harness.request("/vault", {
      form: { vaultId: "v9", csrf },
    });
    expect(gone.status).toBe(404);
    expect(await gone.text()).toContain("isn’t available");
    const failed = await harness.request("/vault", {
      form: { vaultId: "v1", csrf },
    });
    expect(failed.status).toBe(502);
    const html = await failed.text();
    expect(html).toContain("Couldn’t connect");
    expect(html).not.toContain("boom detail");
  });

  test("sends the user to sign in again when Obsidian needs it", async () => {
    harness = createHarness({
      obsidian: { connectVault: async () => ({ kind: "sign_in_required" }) },
    });
    const { user, csrf } = harness.signInAs(ALICE);
    const response = await harness.request("/vault", {
      form: { vaultId: "v1", csrf, next: "/account" },
    });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(
      "/sign-in?next=%2Fvault%3Fnext%3D%252Faccount&notice=sign-in-again",
    );
    expect(getUserById(harness.db, user.id)!.obsidianSignInRequired).toBe(true);
  });
});
