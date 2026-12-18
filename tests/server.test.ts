/**
 * The assembled app (`createApp`) end to end, with the real Obsidian
 * service and sync supervisor driving the fake `ob`: an allowlisted user
 * signs in with two-factor authentication, connects a vault, approves an
 * MCP client, and the client reads and writes the synced vault through
 * `/mcp`. Guards the wiring between the web pages, the authorization
 * server and the MCP endpoint (route order, shared state, scopes).
 */
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { loadConfig } from "../src/config";
import { openMigratedDatabase } from "../src/db/migrate";
import { setAuditSink } from "../src/log";
import { pkceS256Challenge } from "../src/oauth/secrets";
import { createObsidianService } from "../src/obsidian/service";
import { createSyncSupervisor } from "../src/obsidian/supervisor";
import { createApp } from "../src/server";
import { createFakeOb } from "./fixtures/fake-ob";

const ORIGIN = "https://notes.example.org";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const VERIFIER = "e2e-verifier-0123456789-abcdefghijklmnopqrstuvwxyz";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A cookie-keeping client for the web pages. */
function browser(app: {
  request: (path: string, init?: RequestInit) => Response | Promise<Response>;
}) {
  const cookies = new Map<string, string>();
  return async (path: string, init: RequestInit = {}): Promise<Response> => {
    const headers = new Headers(init.headers);
    if (cookies.size > 0) {
      headers.set(
        "Cookie",
        [...cookies].map(([name, value]) => `${name}=${value}`).join("; "),
      );
    }
    if (init.method === "POST") headers.set("Origin", ORIGIN);
    const res = await app.request(path, { ...init, headers });
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const [name, value] = (pair ?? "").split("=");
      if (!name) continue;
      if (value === "" || /max-age=0/i.test(line)) cookies.delete(name);
      else cookies.set(name, value ?? "");
    }
    return res;
  };
}

/**
 * @param res - a page response
 * @returns the CSRF token in its first form
 */
async function csrfOf(res: Response): Promise<string> {
  const match = /name="csrf" value="([^"]+)"/.exec(await res.text());
  if (!match?.[1]) throw new Error("no csrf field");
  return match[1];
}

/**
 * Wait until a condition holds. Sync runs in a real `ob` child process
 * whose file writes no promise exposes, so this polls the filesystem.
 *
 * @param check - the condition
 */
async function eventually(check: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if (check()) return;
    await Bun.sleep(50);
  }
  throw new Error("condition not met in time");
}

/** Build the whole app over a scratch data directory and a fake `ob`. */
function setup() {
  const restoreAudit = setAuditSink(() => {});
  const root = mkdtempSync(join(tmpdir(), "notes-mcp-e2e-"));
  const fake = createFakeOb(root, {
    accounts: [
      { email: "alice@example.com", password: "pw-alice", mfa: "424242" },
    ],
    vaults: [
      {
        id: "v1",
        name: "Personal",
        region: "asia",
        files: { "Projects/Plan.md": "# Plan\nShip notes-mcp.\n" },
      },
    ],
  });
  const config = loadConfig({
    NODE_ENV: "test",
    NOTES_MCP_PUBLIC_ORIGIN: ORIGIN,
    NOTES_MCP_ALLOWED_EMAILS: "alice@example.com",
    NOTES_MCP_DATA_DIR: join(root, "data"),
    NOTES_MCP_OB_COMMAND: fake.command,
  });
  const db: Database = openMigratedDatabase(":memory:");
  const supervisor = createSyncSupervisor({
    config,
    onSignInRequired: () => {},
  });
  const obsidian = createObsidianService({ config });
  const app = createApp({ config, db, obsidian, supervisor });
  cleanups.push(async () => {
    await supervisor.stopAll();
    db.close();
    rmSync(root, { recursive: true, force: true });
    setAuditSink(restoreAudit);
  });
  return { app, config, fake };
}

describe("notes-mcp end to end", () => {
  it("signs in, connects a vault, authorises a client and serves the vault over /mcp", async () => {
    const { app, fake } = setup();
    const page = browser(app);
    const form = (fields: Record<string, string>) => ({
      method: "POST",
      body: new URLSearchParams(fields),
    });

    // Sign in: the password alone asks for the two-factor code.
    let res = await page(
      "/sign-in",
      form({ email: "alice@example.com", password: "pw-alice" }),
    );
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toStartWith("/sign-in/code");
    res = await page("/sign-in/code", form({ code: "424242" }));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toStartWith("/vault");

    // Connect the vault; sync materialises it.
    const csrf = await csrfOf(await page("/vault"));
    res = await page("/vault", form({ csrf, vaultId: "v1" }));
    expect(res.status).toBe(303);
    expect(
      fake.invocations().every((run) => !run.args.includes("pw-alice")),
    ).toBe(true);

    // An MCP client registers and the user approves it with write access.
    res = await app.request("/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Claude",
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: "none",
      }),
    });
    const { client_id: clientId } = (await res.json()) as { client_id: string };
    const authorize = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: pkceS256Challenge(VERIFIER),
      code_challenge_method: "S256",
      state: "xyz",
      resource: `${ORIGIN}/mcp`,
    });
    res = await page(`/oauth/authorize?${authorize}`);
    const consentPath = res.headers.get("location") ?? "";
    expect(consentPath).toStartWith("/authorize?request=");
    const consent = await page(consentPath);
    const consentHtml = await consent.text();
    const request =
      /name="request" value="([^"]+)"/.exec(consentHtml)?.[1] ?? "";
    const consentCsrf =
      /name="csrf" value="([^"]+)"/.exec(consentHtml)?.[1] ?? "";
    res = await page(
      "/authorize",
      form({ csrf: consentCsrf, request, decision: "allow", write: "on" }),
    );
    const callback = new URL(res.headers.get("location") ?? "");
    expect(callback.origin + callback.pathname).toBe(REDIRECT);
    expect(callback.searchParams.get("state")).toBe("xyz");

    res = await app.request("/oauth/token", {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: callback.searchParams.get("code") ?? "",
        redirect_uri: REDIRECT,
        client_id: clientId,
        code_verifier: VERIFIER,
      }),
    });
    expect(res.status).toBe(200);
    const token = (await res.json()) as { access_token: string; scope: string };
    expect(token.scope).toBe("notes.read notes.write");

    const rpc = async (method: string, params: Record<string, unknown>) => {
      const response = await app.request("/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token.access_token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      expect(response.status).toBe(200);
      return ((await response.json()) as { result: Record<string, unknown> })
        .result;
    };

    const listed = (await rpc("tools/list", {})) as {
      tools: Array<{ name: string }>;
    };
    expect(listed.tools.map((tool) => tool.name)).toContain("edit_note");

    const setupRun = fake
      .invocations()
      .find((run) => run.args[0] === "sync-setup");
    const vaultDir = setupRun?.args[setupRun.args.indexOf("--path") + 1] ?? "";
    await eventually(() => existsSync(join(vaultDir, "Projects/Plan.md")));

    const read = (await rpc("tools/call", {
      name: "read_note",
      arguments: { path: "Plan" },
    })) as { structuredContent: { hash: string; path: string } };
    expect(read.structuredContent.path).toBe("Projects/Plan.md");

    const edited = (await rpc("tools/call", {
      name: "edit_note",
      arguments: {
        path: "Projects/Plan.md",
        hash: read.structuredContent.hash,
        old_text: "Ship notes-mcp.",
        new_text: "Shipped notes-mcp.",
      },
    })) as { isError?: boolean };
    expect(edited.isError).toBeUndefined();
    expect(readFileSync(join(vaultDir, "Projects/Plan.md"), "utf8")).toBe(
      "# Plan\nShipped notes-mcp.\n",
    );
  });

  it("serves the health check and the discovery metadata beside the pages", async () => {
    const { app } = setup();
    expect(await (await app.request("/healthcheck")).text()).toBe("ok");
    const unauthorised = await app.request("/mcp", {
      method: "POST",
      body: "{}",
    });
    expect(unauthorised.status).toBe(401);
    expect(unauthorised.headers.get("WWW-Authenticate")).toContain(
      `${ORIGIN}/.well-known/oauth-protected-resource/mcp`,
    );
    const metadata = await app.request(
      "/.well-known/oauth-authorization-server",
    );
    expect(((await metadata.json()) as { issuer: string }).issuer).toBe(ORIGIN);
    expect((await app.request("/sign-in")).status).toBe(200);
  });
});
