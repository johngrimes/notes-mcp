/**
 * The remote MCP endpoint, mounted at `/mcp`: stateless Streamable HTTP
 * carrying one JSON-RPC 2.0 message per `POST` with `application/json`
 * responses (no SSE, no sessions). Requests are authenticated by the
 * bearer middleware and run the vault tools against the token owner's
 * own synced vault.
 *
 * Transport rules: an `Origin` header other than the app's own origin is
 * refused with 403 (DNS-rebinding guard); an unsupported
 * `MCP-Protocol-Version` header with 400, except on `initialize`, which
 * precedes negotiation; notifications and responses are acknowledged
 * with 202 and no body; malformed messages get a JSON-RPC error with HTTP
 * 400; `GET` and `DELETE` answer 405 (no SSE stream, no sessions to end).
 *
 * Scope rules: `tools/list` shows only the tools the grant may call;
 * calling a write tool without `notes.write` is an HTTP 403
 * `insufficient_scope` and the tool never runs. Every `tools/call` is
 * audited with identifiers, the tool name, the `path`/`folder` arguments
 * and the outcome - never other arguments.
 */
import type { Database } from "bun:sqlite";
import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppConfig } from "../config";
import type { ServerEnv } from "../env";
import {
  ALL_SCOPES,
  SCOPE_WRITE,
  formatScope,
  parseScope,
} from "../auth/scopes";
import { audit } from "../log";
import {
  RPC_ERRORS,
  dispatchRequest,
  isRecord,
  isSupportedVersion,
  parseMessage,
  rpcError,
  serverInfo,
} from "../mcp/protocol";
import type { RpcResponse, ToolResult, ToolSet } from "../mcp/protocol";
import { bearerChallenge } from "../oauth/metadata";
import { vaultPath } from "../obsidian/paths";
import type { SyncSnapshot } from "../obsidian/types";

/**
 * Maximum `POST /mcp` body size in bytes (8 MiB): a generous bound on a
 * note write plus JSON escaping and the envelope. It only bounds memory;
 * the tools apply their own content limits.
 */
export const MCP_MAX_BODY_BYTES = 8 * 1024 * 1024;

/** Dependencies for {@link mcpRoutes}. */
export interface McpRouteDeps {
  config: AppConfig;
  db: Database;
  /** Validates the access token and sets `user` and `grant`. */
  requireBearer: MiddlewareHandler<ServerEnv>;
  /** The vault tools. */
  tools: ToolSet;
  /** The user's current sync state, handed to every tool call. */
  syncSnapshot: (userId: string) => SyncSnapshot;
}

/** How a `tools/call` ended, as audited. */
type ToolOutcome = "ok" | "error" | "forbidden";

/**
 * Answer a method the endpoint does not serve.
 *
 * @param c - Hono context
 * @returns 405 with `Allow: POST`
 */
function methodNotAllowed(c: Context<ServerEnv>): Response {
  c.header("Allow", "POST");
  return c.json(
    {
      error: "Method not allowed; send JSON-RPC with POST",
      code: "method_not_allowed",
    },
    405,
  );
}

/**
 * The paths a tool call names, for the audit log: the string values of
 * `path` and `folder` only.
 *
 * @param args - tool arguments
 * @returns the paths
 */
function auditPaths(args: Record<string, unknown>): string[] {
  return [args.path, args.folder].filter(
    (value): value is string => typeof value === "string",
  );
}

/**
 * The outcome of an answered `tools/call`.
 *
 * @param response - the JSON-RPC response
 * @returns "error" for JSON-RPC errors and tool errors, otherwise "ok"
 */
function responseOutcome(response: RpcResponse): ToolOutcome {
  return "error" in response || response.result.isError === true
    ? "error"
    : "ok";
}

/**
 * Create the MCP route module (mounted by the server at `/mcp`).
 *
 * @param deps - configuration, database, bearer middleware, tools and
 *   sync state
 * @returns a Hono app serving `POST /`, with 405 for `GET`/`DELETE`
 */
export function mcpRoutes(deps: McpRouteDeps): Hono<ServerEnv> {
  const { config, tools, requireBearer, syncSnapshot } = deps;
  const origin = config.publicOrigin;
  const info = serverInfo(origin);
  const readTools = tools.definitions.filter(
    (tool) => !tools.writeToolNames.has(tool.name),
  );
  const noVaultMessage = `No vault is connected yet. Sign in at ${origin} and choose a vault, then try again.`;
  const app = new Hono<ServerEnv>();

  // DNS-rebinding guard: browsers always send Origin on cross-origin
  // requests; a foreign one must never reach the tools.
  app.use("*", async (c, next) => {
    const requestOrigin = c.req.header("origin");
    if (requestOrigin !== undefined && requestOrigin !== origin) {
      return c.json({ error: "Origin not allowed", code: "forbidden" }, 403);
    }
    await next();
  });

  app.get("/", methodNotAllowed);
  app.delete("/", methodNotAllowed);

  app.post(
    "/",
    requireBearer,
    // After authentication, so an unauthenticated request still gets 401.
    bodyLimit({
      maxSize: MCP_MAX_BODY_BYTES,
      onError: (c) =>
        c.json(
          rpcError(
            null,
            RPC_ERRORS.invalidRequest,
            `Request body too large (limit ${MCP_MAX_BODY_BYTES} bytes)`,
          ),
          413,
        ),
    }),
    async (c) => {
      const message = parseMessage(await c.req.text());
      // The header carries the negotiated version, so it only binds
      // requests after `initialize`; `initialize` negotiates from its body.
      const version = c.req.header("mcp-protocol-version");
      const isInitialize =
        message.kind === "request" && message.method === "initialize";
      if (
        !isInitialize &&
        version !== undefined &&
        !isSupportedVersion(version)
      ) {
        return c.json(
          {
            error: `Unsupported MCP-Protocol-Version: ${version}`,
            code: "unsupported_protocol_version",
          },
          400,
        );
      }
      if (message.kind === "invalid") {
        // Errors to well-formed requests (e.g. bad params) keep the
        // request's id and are ordinary JSON-RPC responses (200); parse
        // and envelope errors carry a null id and are HTTP 400.
        return c.json(
          message.response,
          message.response.id === null ? 400 : 200,
        );
      }
      if (message.kind === "accepted") return c.body(null, 202);

      const user = c.get("user");
      const grant = c.get("grant");
      const canWrite = parseScope(grant.scope).has(SCOPE_WRITE);
      const isToolCall = message.method === "tools/call";
      const toolName = message.params.name;
      const args = isRecord(message.params.arguments)
        ? message.params.arguments
        : {};
      const auditCall = (outcome: ToolOutcome): void =>
        audit("tool_call", {
          userId: user.id,
          clientId: grant.clientId,
          grantId: grant.id,
          tool: typeof toolName === "string" ? toolName : null,
          paths: auditPaths(args),
          outcome,
        });

      if (
        isToolCall &&
        typeof toolName === "string" &&
        tools.writeToolNames.has(toolName) &&
        !canWrite
      ) {
        auditCall("forbidden");
        c.header(
          "WWW-Authenticate",
          bearerChallenge(config, {
            error: "insufficient_scope",
            scope: formatScope(ALL_SCOPES),
          }),
        );
        return c.json(
          {
            error: "insufficient_scope",
            error_description: `${toolName} changes notes, which needs the notes.write scope. Reconnect and allow changes to notes.`,
          },
          403,
        );
      }

      const response = await dispatchRequest(message, {
        tools: canWrite ? tools.definitions : readTools,
        instructions: tools.instructions,
        serverInfo: info,
        callTool: async (name, toolArgs): Promise<ToolResult> => {
          if (user.vaultDir === null) {
            return {
              content: [{ type: "text", text: noVaultMessage }],
              isError: true,
            };
          }
          return tools.call(
            {
              vaultRoot: vaultPath(config, user.id, user.vaultDir),
              sync: syncSnapshot(user.id),
            },
            name,
            toolArgs,
          );
        },
      });
      if (isToolCall) auditCall(responseOutcome(response));
      return c.json(response, 200);
    },
  );

  return app;
}
