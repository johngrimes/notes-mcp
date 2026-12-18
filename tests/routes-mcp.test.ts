/**
 * The `/mcp` route: transport rules (Origin guard, 405s, version header,
 * notifications, parse errors, body limit), scope filtering of tools,
 * 403 insufficient_scope for write tools, the no-vault tool error, the
 * vault context handed to tools, the audit line, and the whole OAuth flow
 * end to end.
 */
import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import type { Hono } from "hono";
import { getOAuthGrant } from "../src/db/repository";
import type { ServerEnv } from "../src/env";
import {
  BOB_EMAIL,
  METADATA_URL,
  ORIGIN,
  SNAPSHOT,
  approve,
  captureAudit,
  connect,
  createOAuthTestApp,
  exchangeCode,
  refresh,
  registerClient,
  startAuthorization,
  testConfig,
  useTestHooks,
} from "./helpers/oauth-fixtures";
import type { OAuthErrorBody, TokenBody } from "./helpers/oauth-fixtures";

const { databases, restores } = useTestHooks();

/** A parsed JSON-RPC response body. */
interface RpcBody {
  jsonrpc: string;
  id: string | number | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

/**
 * POST one JSON-RPC message to /mcp.
 *
 * @param app - app under test
 * @param token - access token (omitted: no Authorization header)
 * @param body - message (string bodies are sent verbatim)
 * @param headers - extra headers
 * @returns the response
 */
function post(
  app: Hono<ServerEnv>,
  token: string | null,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return Promise.resolve(
    app.request("/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}

/**
 * @param method - JSON-RPC method
 * @param params - params
 * @returns a request message with id 1
 */
function request(method: string, params: Record<string, unknown> = {}) {
  return { jsonrpc: "2.0", id: 1, method, params };
}

/**
 * @param res - response
 * @returns the names of the listed tools
 */
async function toolNames(res: Response): Promise<string[]> {
  const body = (await res.json()) as RpcBody;
  return (body.result?.tools as Array<{ name: string }>).map((t) => t.name);
}

describe("/mcp transport", () => {
  it("refuses a foreign Origin", async () => {
    const t = createOAuthTestApp(databases);
    const { tokens } = await connect(t);
    const res = await post(t.app, tokens.access_token, request("ping"), {
      origin: "https://evil.example",
    });
    expect(res.status).toBe(403);
    const get = await t.app.request("/mcp", {
      headers: { origin: "https://evil.example" },
    });
    expect(get.status).toBe(403);
    const same = await post(t.app, tokens.access_token, request("ping"), {
      origin: ORIGIN,
    });
    expect(same.status).toBe(200);
  });

  it("answers GET and DELETE with 405", async () => {
    const t = createOAuthTestApp(databases);
    for (const method of ["GET", "DELETE"]) {
      const res = await t.app.request("/mcp", { method });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
    }
  });

  it("challenges an unauthenticated POST, even an oversized one", async () => {
    const t = createOAuthTestApp(databases);
    const res = await post(t.app, null, request("ping"));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${METADATA_URL}"`,
    );
    const big = await post(t.app, null, "x".repeat(9 * 1024 * 1024));
    expect(big.status).toBe(401);
  });

  it("refuses an authenticated body over 8 MiB", async () => {
    const t = createOAuthTestApp(databases);
    const { tokens } = await connect(t);
    const res = await post(
      t.app,
      tokens.access_token,
      "x".repeat(8 * 1024 * 1024 + 1),
    );
    expect(res.status).toBe(413);
  });

  it("rejects an expired access token with invalid_token", async () => {
    const t = createOAuthTestApp(databases);
    const { tokens } = await connect(t);
    t.clock.now += 3600 * 1000 + 1;
    const res = await post(t.app, tokens.access_token, request("ping"));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(
      `Bearer error="invalid_token", resource_metadata="${METADATA_URL}"`,
    );
  });

  it("forbids a user removed from the allowlist", async () => {
    const t = createOAuthTestApp(databases, {
      config: testConfig({ allowedEmails: new Set([BOB_EMAIL]) }),
    });
    const { tokens } = await connect(t);
    const res = await post(t.app, tokens.access_token, request("tools/list"));
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe(
      "account_not_allowed",
    );
  });

  it("applies the MCP-Protocol-Version header after initialize", async () => {
    const t = createOAuthTestApp(databases);
    const { tokens } = await connect(t);
    const bad = await post(t.app, tokens.access_token, request("ping"), {
      "mcp-protocol-version": "1999-01-01",
    });
    expect(bad.status).toBe(400);
    const good = await post(t.app, tokens.access_token, request("ping"), {
      "mcp-protocol-version": "2025-06-18",
    });
    expect(good.status).toBe(200);
    const init = await post(
      t.app,
      tokens.access_token,
      request("initialize", { protocolVersion: "1999-01-01" }),
      { "mcp-protocol-version": "1999-01-01" },
    );
    expect(init.status).toBe(200);
    const body = (await init.json()) as RpcBody;
    expect(body.result?.protocolVersion).toBe("2025-11-25");
    expect(body.result?.instructions).toBe("Fake notes tools.");
  });

  it("acknowledges notifications with 202 and no body", async () => {
    const t = createOAuthTestApp(databases);
    const { tokens } = await connect(t);
    const res = await post(t.app, tokens.access_token, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(res.status).toBe(202);
    expect(await res.text()).toBe("");
  });

  it("answers malformed messages with 400", async () => {
    const t = createOAuthTestApp(databases);
    const { tokens } = await connect(t);
    const parse = await post(t.app, tokens.access_token, "{nope");
    expect(parse.status).toBe(400);
    expect(((await parse.json()) as RpcBody).error?.code).toBe(-32700);
    const batch = await post(t.app, tokens.access_token, [request("ping")]);
    expect(batch.status).toBe(400);
  });
});

describe("/mcp scopes", () => {
  it("lists every tool for a read-write grant", async () => {
    const t = createOAuthTestApp(databases);
    const { tokens } = await connect(t);
    const res = await post(t.app, tokens.access_token, request("tools/list"));
    expect(await toolNames(res)).toEqual([
      "list_folder",
      "read_note",
      "create_note",
    ]);
  });

  it("hides write tools from a read-only grant", async () => {
    const t = createOAuthTestApp(databases);
    const { tokens } = await connect(t, { scope: "notes.read" });
    const res = await post(t.app, tokens.access_token, request("tools/list"));
    expect(await toolNames(res)).toEqual(["list_folder", "read_note"]);
  });

  it("refuses a write tool for a read-only grant with 403 insufficient_scope", async () => {
    const audit = captureAudit();
    restores.push(audit.restore);
    const t = createOAuthTestApp(databases);
    const { client, grantId, tokens } = await connect(t, {
      scope: "notes.read",
    });
    const res = await post(
      t.app,
      tokens.access_token,
      request("tools/call", {
        name: "create_note",
        arguments: { path: "New.md", content: "secret words" },
      }),
    );
    expect(res.status).toBe(403);
    expect(res.headers.get("www-authenticate")).toBe(
      `Bearer error="insufficient_scope", scope="notes.read notes.write", resource_metadata="${METADATA_URL}"`,
    );
    const body = (await res.json()) as OAuthErrorBody;
    expect(body.error).toBe("insufficient_scope");
    expect(body.error_description).toBeString();
    expect(t.calls).toEqual([]);
    expect(audit.lines.at(-1)).toEqual({
      time: expect.any(String),
      event: "tool_call",
      userId: t.aliceId,
      clientId: client.clientId,
      grantId,
      tool: "create_note",
      paths: ["New.md"],
      outcome: "forbidden",
    });
    expect(audit.raw.join("\n")).not.toContain("secret words");
  });

  it("runs a read tool for a read-only grant", async () => {
    const t = createOAuthTestApp(databases);
    const { tokens } = await connect(t, { scope: "notes.read" });
    const res = await post(
      t.app,
      tokens.access_token,
      request("tools/call", { name: "read_note", arguments: { path: "A.md" } }),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as RpcBody).result).toEqual({
      content: [{ type: "text", text: "ran read_note" }],
    });
  });
});

describe("/mcp tools/call", () => {
  it("runs a write tool against the user's vault", async () => {
    const t = createOAuthTestApp(databases);
    const { tokens } = await connect(t);
    const res = await post(
      t.app,
      tokens.access_token,
      request("tools/call", {
        name: "create_note",
        arguments: { path: "New.md", content: "hello" },
      }),
    );
    expect(res.status).toBe(200);
    expect(t.calls).toEqual([
      {
        vault: {
          vaultRoot: join(t.config.usersDir, t.aliceId, "vault"),
          sync: SNAPSHOT,
        },
        name: "create_note",
        args: { path: "New.md", content: "hello" },
      },
    ]);
  });

  it("returns a tool error when no vault is connected", async () => {
    const audit = captureAudit();
    restores.push(audit.restore);
    const t = createOAuthTestApp(databases);
    const { tokens } = await connect(t, { userId: t.bobId });
    const res = await post(
      t.app,
      tokens.access_token,
      request("tools/call", { name: "list_folder", arguments: {} }),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as RpcBody).result).toEqual({
      content: [
        {
          type: "text",
          text: `No vault is connected yet. Sign in at ${ORIGIN} and choose a vault, then try again.`,
        },
      ],
      isError: true,
    });
    expect(t.calls).toEqual([]);
    expect(audit.lines.at(-1)).toMatchObject({
      event: "tool_call",
      userId: t.bobId,
      tool: "list_folder",
      paths: [],
      outcome: "error",
    });
  });

  it("audits only identifiers, the tool, paths and the outcome", async () => {
    const audit = captureAudit();
    restores.push(audit.restore);
    const t = createOAuthTestApp(databases);
    const { client, grantId, tokens } = await connect(t);
    await post(
      t.app,
      tokens.access_token,
      request("tools/call", {
        name: "list_folder",
        arguments: { folder: "Projects", query: "private search", path: 7 },
      }),
    );
    await post(
      t.app,
      tokens.access_token,
      request("tools/call", {
        name: "read_note",
        arguments: { path: "Secret.md", fail: true },
      }),
    );
    await post(
      t.app,
      tokens.access_token,
      request("tools/call", { name: "no_such_tool", arguments: {} }),
    );
    const calls = audit.lines.filter((line) => line.event === "tool_call");
    const base = {
      time: expect.any(String),
      event: "tool_call",
      userId: t.aliceId,
      clientId: client.clientId,
      grantId,
    };
    expect(calls).toEqual([
      { ...base, tool: "list_folder", paths: ["Projects"], outcome: "ok" },
      { ...base, tool: "read_note", paths: ["Secret.md"], outcome: "error" },
      { ...base, tool: "no_such_tool", paths: [], outcome: "error" },
    ]);
    const all = audit.raw.join("\n");
    expect(all).not.toContain("private search");
    expect(all).not.toContain(tokens.access_token);
  });
});

describe("the whole flow", () => {
  it("registers, authorizes, uses /mcp, rotates and revokes on reuse", async () => {
    const t = createOAuthTestApp(databases);
    const client = await registerClient(t.app, "client_secret_basic");
    const requestId = await startAuthorization(t.app, client.clientId, {
      scope: null,
    });
    const { code, grantId } = approve(t.db, requestId, t.aliceId, t.clock.now);
    const tokenRes = await exchangeCode(t.app, client, code);
    expect(tokenRes.status).toBe(200);
    const tokens = (await tokenRes.json()) as TokenBody;
    expect(tokens.scope).toBe("notes.read notes.write");

    const init = await post(
      t.app,
      tokens.access_token,
      request("initialize", { protocolVersion: "2025-06-18" }),
    );
    expect(((await init.json()) as RpcBody).result?.protocolVersion).toBe(
      "2025-06-18",
    );
    const list = await post(t.app, tokens.access_token, request("tools/list"));
    expect(await toolNames(list)).toContain("create_note");
    const call = await post(
      t.app,
      tokens.access_token,
      request("tools/call", { name: "read_note", arguments: { path: "A.md" } }),
    );
    expect(call.status).toBe(200);

    t.clock.now += 3600 * 1000;
    expect(
      (await post(t.app, tokens.access_token, request("ping"))).status,
    ).toBe(401);
    const rotated = await refresh(t.app, client, tokens.refresh_token);
    expect(rotated.status).toBe(200);
    const next = (await rotated.json()) as TokenBody;
    expect((await post(t.app, next.access_token, request("ping"))).status).toBe(
      200,
    );

    const reuse = await refresh(t.app, client, tokens.refresh_token);
    expect(reuse.status).toBe(400);
    expect(getOAuthGrant(t.db, grantId)).toBeNull();
    expect((await post(t.app, next.access_token, request("ping"))).status).toBe(
      401,
    );
    expect((await refresh(t.app, client, next.refresh_token)).status).toBe(400);
  });
});
