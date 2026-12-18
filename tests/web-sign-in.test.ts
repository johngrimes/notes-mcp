import { afterEach, describe, expect, test } from "bun:test";
import {
  getSessionByTokenHash,
  getUserByEmail,
  setUserVault,
} from "../src/db/repository";
import { hashSecret } from "../src/oauth/secrets";
import type { LoginResult } from "../src/obsidian/types";
import {
  ALICE,
  BOB,
  ORIGIN,
  PASSWORD,
  PERSONAL,
  createHarness,
  hiddenValue,
  testConfig,
  type Harness,
} from "./web-fixtures";

let harness: Harness | null = null;

afterEach(() => {
  harness?.close();
  harness = null;
});

/**
 * A login fake answering from a queue of results.
 *
 * @param results - answers in order; the last repeats
 * @returns the login function
 */
function loginQueue(...results: LoginResult[]) {
  return async () => (results.length > 1 ? results.shift() : results[0])!;
}

/**
 * @param h - harness
 * @param form - extra fields
 * @returns the POST /sign-in response
 */
function postSignIn(h: Harness, form: Record<string, string> = {}) {
  return h.request("/sign-in", {
    form: { email: ALICE, password: PASSWORD, code: "", next: "", ...form },
  });
}

describe("GET /", () => {
  test("sends visitors to sign in, and signed-in users to their account", async () => {
    harness = createHarness();
    const anonymous = await harness.request("/");
    expect(anonymous.status).toBe(302);
    expect(anonymous.headers.get("location")).toBe("/sign-in");
    harness.signInAs(ALICE, PERSONAL);
    const signedIn = await harness.request("/");
    expect(signedIn.headers.get("location")).toBe("/account");
  });
});

describe("GET /sign-in", () => {
  test("renders the Gambol auth page with the three fields", async () => {
    harness = createHarness();
    const response = await harness.request(
      "/sign-in?next=%2Fauthorize%3Frequest%3Dabc",
    );
    const html = await response.text();
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain('<html lang="en-AU"');
    expect(html).toContain("viewport-fit=cover");
    expect(html).toContain('href="/design-system/tokens.css"');
    expect(html).toContain('href="/design-system/components.css"');
    expect(html).toContain('href="/app.css"');
    expect(html).toContain('href="/icon.svg"');
    expect(html).toContain('class="gambol-skip-link" href="#main"');
    expect(html).toContain('id="main" tabindex="-1"');
    expect(html).toContain("gambol-auth");
    expect(html).toContain("Your Obsidian notes for your AI assistants");
    expect(html).toContain('type="email"');
    expect(html).toContain('type="password"');
    expect(html).toContain("Two-factor code");
    expect(html).toContain(
      "Only if your Obsidian account uses two-factor authentication",
    );
    expect(html).toContain("Sign in with Obsidian");
    expect(html).toContain("isn’t stored");
    expect(hiddenValue(html, "next")).toBe("/authorize?request=abc");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("style=");
  });

  test("drops an unsafe next", async () => {
    harness = createHarness();
    const html = await (
      await harness.request("/sign-in?next=%2F%2Fevil.example")
    ).text();
    expect(html).not.toContain("evil.example");
  });

  test("shows the signed-out notice", async () => {
    harness = createHarness();
    const html = await (
      await harness.request("/sign-in?notice=signed-out")
    ).text();
    expect(html).toContain("You’re signed out");
    expect(html).toContain('role="status"');
  });
});

describe("POST /sign-in", () => {
  test("refuses an email outside the allowlist without running ob", async () => {
    harness = createHarness();
    const response = await postSignIn(harness, {
      email: "mallory@example.com",
    });
    expect(response.status).toBe(403);
    const html = await response.text();
    expect(html).toContain(
      "This Obsidian account can’t use this server. Ask the administrator to add it.",
    );
    expect(harness.calls).toEqual([]);
    expect(harness.cookies.has("notes_mcp_session")).toBe(false);
  });

  test("asks for missing fields without running ob", async () => {
    harness = createHarness();
    const response = await postSignIn(harness, { email: "", password: "" });
    expect(response.status).toBe(400);
    const html = await response.text();
    expect(html).toContain("Enter your email");
    expect(html).toContain("Enter your password");
    expect(html).toContain('aria-invalid="true"');
    expect(harness.calls).toEqual([]);
  });

  test("refuses a POST from another origin, or with no origin at all", async () => {
    harness = createHarness();
    for (const origin of ["https://evil.example", "null", null]) {
      const response = await harness.request("/sign-in", {
        form: { email: ALICE, password: PASSWORD },
        origin,
      });
      expect(response.status).toBe(403);
    }
    expect(harness.calls).toEqual([]);
  });

  test("accepts a same-origin Referer when Origin is absent", async () => {
    harness = createHarness();
    const response = await harness.request("/sign-in", {
      form: { email: ALICE, password: PASSWORD },
      origin: null,
      headers: { referer: `${ORIGIN}/sign-in` },
    });
    expect(response.status).toBe(303);
  });

  test("a first sign-in adopts the login, starts a session and asks for a vault", async () => {
    harness = createHarness();
    const response = await postSignIn(harness, {
      email: " Alice@Example.com ",
      next: "/authorize?request=abc",
    });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(
      "/vault?next=%2Fauthorize%3Frequest%3Dabc",
    );
    const user = getUserByEmail(harness.db, ALICE)!;
    expect(user).not.toBeNull();
    expect(harness.calls).toEqual([
      `login:${ALICE},`,
      `adoptLogin:handle-1,${user.id}`,
    ]);
    const setCookie = response.headers
      .getSetCookie()
      .find((header) => header.startsWith("notes_mcp_session="))!;
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Path=/");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain(`Max-Age=${30 * 86400}`);
    const token = harness.cookies.get("notes_mcp_session")!;
    const session = getSessionByTokenHash(harness.db, hashSecret(token))!;
    expect(session.userId).toBe(user.id);
    expect(session.expiresAt).toBe(
      new Date(harness.clock.now + 30 * 86_400_000).toISOString(),
    );
    const raw = harness.db.query("SELECT * FROM sessions").all() as Array<
      Record<string, string>
    >;
    expect(JSON.stringify(raw)).not.toContain(token);
    expect(harness.audits).toContainEqual(
      expect.objectContaining({
        event: "sign_in",
        userId: user.id,
        outcome: "ok",
      }),
    );
  });

  test("a returning user with a vault restarts sync around the adopted login", async () => {
    harness = createHarness();
    const { user } = harness.signInAs(ALICE, PERSONAL);
    harness.cookies.clear();
    const response = await postSignIn(harness, {
      next: "/authorize?request=x",
    });
    expect(response.headers.get("location")).toBe("/authorize?request=x");
    expect(harness.calls).toEqual([
      `login:${ALICE},`,
      `stop:${user.id}`,
      `adoptLogin:handle-1,${user.id}`,
      `start:${user.id},dir-v1`,
    ]);
  });

  test("an unsafe next falls back to the account page", async () => {
    harness = createHarness();
    harness.signInAs(ALICE, PERSONAL);
    harness.cookies.clear();
    const response = await postSignIn(harness, { next: "//evil.example/x" });
    expect(response.headers.get("location")).toBe("/account");
  });

  test("a new sign-in replaces the session the browser already had", async () => {
    harness = createHarness();
    const { token } = harness.signInAs(ALICE, PERSONAL);
    await postSignIn(harness);
    expect(getSessionByTokenHash(harness.db, hashSecret(token))).toBeNull();
    expect(harness.cookies.get("notes_mcp_session")).not.toBe(token);
  });

  test("wrong credentials keep the email but never the password", async () => {
    harness = createHarness({
      obsidian: { login: loginQueue({ kind: "invalid_credentials" }) },
    });
    const response = await postSignIn(harness);
    expect(response.status).toBe(401);
    const html = await response.text();
    expect(html).toContain(
      "Obsidian didn’t accept that email and password. Check them and try again.",
    );
    expect(html).toContain(`value="${ALICE}"`);
    expect(html).not.toContain(PASSWORD);
    expect(harness.audits).toContainEqual(
      expect.objectContaining({
        event: "sign_in",
        outcome: "invalid_credentials",
      }),
    );
  });

  test("a wrong code on the first form says so", async () => {
    harness = createHarness({
      obsidian: { login: loginQueue({ kind: "mfa_invalid" }) },
    });
    const response = await postSignIn(harness, { code: "123456" });
    expect(response.status).toBe(401);
    const html = await response.text();
    expect(html).toContain("That two-factor code didn’t work");
    expect(harness.calls).toEqual([`login:${ALICE},123456`]);
  });

  test("an ob failure asks to try again", async () => {
    harness = createHarness({
      obsidian: {
        login: loginQueue({ kind: "error", message: "ENOTFOUND api" }),
      },
    });
    const response = await postSignIn(harness);
    expect(response.status).toBe(502);
    const html = await response.text();
    expect(html).toContain("Couldn’t reach Obsidian. Try again in a moment.");
    expect(html).not.toContain("ENOTFOUND");
  });

  test("limits attempts per address", async () => {
    harness = createHarness({
      obsidian: { login: loginQueue({ kind: "invalid_credentials" }) },
    });
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const email = attempt % 2 === 0 ? ALICE : BOB;
      statuses.push((await postSignIn(harness, { email })).status);
    }
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
    const last = await postSignIn(harness);
    expect(await last.text()).toContain(
      "Too many sign-in attempts. Wait a minute and try again.",
    );
    expect(
      harness.calls.filter((call) => call.startsWith("login")),
    ).toHaveLength(5);
  });

  test("limits attempts per email across addresses", async () => {
    harness = createHarness({
      config: testConfig({ trustProxy: true }),
      obsidian: { login: loginQueue({ kind: "invalid_credentials" }) },
    });
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const response = await harness.request("/sign-in", {
        form: { email: ALICE, password: PASSWORD },
        headers: { "x-forwarded-for": `203.0.113.${attempt}` },
      });
      statuses.push(response.status);
    }
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
  });

  test("the limit refills after a minute", async () => {
    harness = createHarness({
      obsidian: { login: loginQueue({ kind: "invalid_credentials" }) },
    });
    for (let attempt = 0; attempt < 5; attempt += 1) await postSignIn(harness);
    expect((await postSignIn(harness)).status).toBe(429);
    harness.clock.now += 60_000;
    expect((await postSignIn(harness)).status).toBe(401);
  });
});

describe("two-factor sign-in", () => {
  /**
   * @param h - harness
   * @returns the response that started the two-factor step
   */
  async function startTwoFactor(h: Harness) {
    const response = await postSignIn(h, { next: "/authorize?request=abc" });
    expect(response.status).toBe(303);
    return response;
  }

  test("holds the password in memory only and asks for the code", async () => {
    harness = createHarness({
      obsidian: {
        login: loginQueue(
          { kind: "mfa_required" },
          { kind: "ok", handle: "handle-2" },
        ),
      },
    });
    const first = await startTwoFactor(harness);
    expect(first.headers.get("location")).toBe(
      "/sign-in/code?next=%2Fauthorize%3Frequest%3Dabc",
    );
    const pendingCookie = first.headers
      .getSetCookie()
      .find((header) => header.startsWith("notes_mcp_pending="))!;
    expect(pendingCookie).toContain("HttpOnly");
    expect(pendingCookie).toContain("SameSite=Lax");
    expect(pendingCookie).toContain("Path=/sign-in");
    expect(harness.cookies.has("notes_mcp_session")).toBe(false);

    const page = await harness.request(
      "/sign-in/code?next=%2Fauthorize%3Frequest%3Dabc",
    );
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Two-factor code");
    expect(html).toContain('inputmode="numeric"');
    expect(html).toContain('autocomplete="one-time-code"');
    expect(html).toContain("Verify code");
    expect(hiddenValue(html, "next")).toBe("/authorize?request=abc");

    const done = await harness.request("/sign-in/code", {
      form: { code: "654 321", next: "/authorize?request=abc" },
    });
    expect(done.status).toBe(303);
    const user = getUserByEmail(harness.db, ALICE)!;
    expect(done.headers.get("location")).toBe(
      "/vault?next=%2Fauthorize%3Frequest%3Dabc",
    );
    expect(harness.calls).toEqual([
      `login:${ALICE},`,
      `login:${ALICE},654321`,
      `adoptLogin:handle-2,${user.id}`,
    ]);
    expect(harness.cookies.has("notes_mcp_session")).toBe(true);
    expect(harness.cookies.has("notes_mcp_pending")).toBe(false);
    const again = await harness.request("/sign-in/code");
    expect(again.status).toBe(303);
    expect(again.headers.get("location")).toBe("/sign-in");
    expect(harness.transcript.join("\n")).not.toContain(PASSWORD);
  });

  test("a wrong code can be retried", async () => {
    harness = createHarness({
      obsidian: {
        login: loginQueue(
          { kind: "mfa_required" },
          { kind: "mfa_invalid" },
          { kind: "ok", handle: "handle-3" },
        ),
      },
    });
    await startTwoFactor(harness);
    const wrong = await harness.request("/sign-in/code", {
      form: { code: "111111", next: "" },
    });
    expect(wrong.status).toBe(401);
    const html = await wrong.text();
    expect(html).toContain("That code didn’t work");
    expect(html).toContain('aria-invalid="true"');
    const right = await harness.request("/sign-in/code", {
      form: { code: "222222", next: "" },
    });
    expect(right.status).toBe(303);
    expect(harness.transcript.join("\n")).not.toContain(PASSWORD);
  });

  test("rejects a malformed code without asking Obsidian", async () => {
    harness = createHarness({
      obsidian: { login: loginQueue({ kind: "mfa_required" }) },
    });
    await startTwoFactor(harness);
    const response = await harness.request("/sign-in/code", {
      form: { code: "12ab", next: "" },
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Enter the code");
    expect(harness.calls).toEqual([`login:${ALICE},`]);
  });

  test("gives up after five wrong codes", async () => {
    harness = createHarness({
      obsidian: {
        login: loginQueue({ kind: "mfa_required" }, { kind: "mfa_invalid" }),
      },
    });
    await startTwoFactor(harness);
    for (let attempt = 1; attempt < 5; attempt += 1) {
      const response = await harness.request("/sign-in/code", {
        form: { code: "111111", next: "" },
      });
      expect(response.status).toBe(401);
    }
    const fifth = await harness.request("/sign-in/code", {
      form: { code: "111111", next: "" },
    });
    expect(fifth.status).toBe(401);
    const html = await fifth.text();
    expect(html).toContain("Sign in with Obsidian");
    expect(html).toContain("Too many wrong codes");
    expect(harness.cookies.has("notes_mcp_pending")).toBe(false);
    harness.clock.now += 60_000;
    const sixth = await harness.request("/sign-in/code", {
      form: { code: "111111", next: "" },
    });
    expect(sixth.status).toBe(303);
    expect(
      harness.calls.filter((call) => call.startsWith("login")),
    ).toHaveLength(6);
  });

  test("expires after five minutes", async () => {
    harness = createHarness({
      obsidian: { login: loginQueue({ kind: "mfa_required" }) },
    });
    await startTwoFactor(harness);
    harness.clock.now += 5 * 60 * 1000;
    const page = await harness.request("/sign-in/code");
    expect(page.status).toBe(303);
    expect(page.headers.get("location")).toBe("/sign-in");
    const post = await harness.request("/sign-in/code", {
      form: { code: "123456", next: "/account" },
    });
    expect(post.status).toBe(303);
    expect(post.headers.get("location")).toBe(
      "/sign-in?next=%2Faccount&notice=sign-in-expired",
    );
    expect(harness.calls).toEqual([`login:${ALICE},`]);
    const html = await (
      await harness.request("/sign-in?notice=sign-in-expired")
    ).text();
    expect(html).toContain("That sign-in took too long");
  });

  test("the code step is rate limited too", async () => {
    harness = createHarness({
      obsidian: { login: loginQueue({ kind: "mfa_required" }) },
    });
    await startTwoFactor(harness);
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const response = await harness.request("/sign-in/code", {
        form: { code: "x", next: "" },
      });
      statuses.push(response.status);
    }
    expect(statuses).toEqual([400, 400, 400, 400, 400, 429]);
  });

  test("the code step also refuses cross-origin posts", async () => {
    harness = createHarness({
      obsidian: { login: loginQueue({ kind: "mfa_required" }) },
    });
    await startTwoFactor(harness);
    const response = await harness.request("/sign-in/code", {
      form: { code: "123456" },
      origin: "https://evil.example",
    });
    expect(response.status).toBe(403);
    expect(harness.calls).toEqual([`login:${ALICE},`]);
  });
});

describe("sessions", () => {
  test("sign-out needs the CSRF token, then ends the session", async () => {
    harness = createHarness();
    const { csrf, token, user } = harness.signInAs(ALICE, PERSONAL);
    const refused = await harness.request("/sign-out", {
      form: { csrf: "wrong" },
    });
    expect(refused.status).toBe(403);
    expect(getSessionByTokenHash(harness.db, hashSecret(token))).not.toBeNull();
    const response = await harness.request("/sign-out", { form: { csrf } });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/sign-in?notice=signed-out");
    expect(getSessionByTokenHash(harness.db, hashSecret(token))).toBeNull();
    expect(harness.cookies.has("notes_mcp_session")).toBe(false);
    expect(harness.audits).toContainEqual(
      expect.objectContaining({ event: "sign_out", userId: user.id }),
    );
  });

  test("an expired session counts as signed out and is deleted", async () => {
    harness = createHarness();
    const { token } = harness.signInAs(ALICE, PERSONAL);
    harness.clock.now += 30 * 86_400_000;
    const response = await harness.request("/account");
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/sign-in?next=%2Faccount");
    expect(getSessionByTokenHash(harness.db, hashSecret(token))).toBeNull();
  });

  test("removing an email from the allowlist ends its sessions", async () => {
    const allowed = new Set([ALICE, BOB]);
    harness = createHarness({ config: testConfig({ allowedEmails: allowed }) });
    const { token } = harness.signInAs(ALICE, PERSONAL);
    expect((await harness.request("/account")).status).toBe(200);
    allowed.delete(ALICE);
    const response = await harness.request("/account");
    expect(response.status).toBe(303);
    expect(getSessionByTokenHash(harness.db, hashSecret(token))).toBeNull();
  });

  test("an unknown session cookie is ignored", async () => {
    harness = createHarness();
    harness.cookies.set("notes_mcp_session", "forged");
    const response = await harness.request("/account");
    expect(response.headers.get("location")).toBe("/sign-in?next=%2Faccount");
  });

  test("no HTTPS origin, no Secure flag", async () => {
    harness = createHarness({
      config: testConfig({
        publicOrigin: "http://localhost:3000",
        mcpResource: "http://localhost:3000/mcp",
      }),
    });
    const response = await harness.request("/sign-in", {
      form: { email: ALICE, password: PASSWORD },
      origin: "http://localhost:3000",
    });
    expect(response.status).toBe(303);
    const cookie = response.headers
      .getSetCookie()
      .find((header) => header.startsWith("notes_mcp_session="))!;
    expect(cookie).not.toContain("Secure");
  });

  test("signing in again clears the Obsidian sign-in flag", async () => {
    harness = createHarness();
    const { user } = harness.signInAs(ALICE);
    setUserVault(harness.db, user.id, {
      ...PERSONAL,
      at: "2026-12-01T00:00:00.000Z",
    });
    harness.db
      .query("UPDATE users SET obsidianSignInRequired = 1 WHERE id = ?")
      .run(user.id);
    await postSignIn(harness);
    expect(getUserByEmail(harness.db, ALICE)!.obsidianSignInRequired).toBe(
      false,
    );
  });
});

describe("login adoption failure", () => {
  test("discards the scratch login when adopting it fails", async () => {
    harness = createHarness({
      obsidian: {
        adoptLogin: async () => {
          throw new Error("disk full");
        },
      },
    });
    const response = await postSignIn(harness);
    expect(response.status).toBe(502);
    expect(harness.calls).toContain("discardLogin:handle-1");
    expect(harness.cookies.has("notes_mcp_session")).toBe(false);
  });

  test("a notice name from Object.prototype renders no alert", async () => {
    harness = createHarness();
    harness.signInAs(ALICE, PERSONAL);
    for (const path of [
      "/account?notice=constructor",
      "/sign-in?notice=__proto__",
    ]) {
      const html = await (await harness.request(path)).text();
      expect(html).not.toContain("undefined");
    }
  });
});
