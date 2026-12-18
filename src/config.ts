/**
 * Environment configuration for notes-mcp. Every variable uses the
 * `NOTES_MCP_` prefix; `NODE_ENV` is read unprefixed.
 */
import { join, resolve } from "node:path";

/** The validated application configuration. */
export interface AppConfig {
  nodeEnv: "development" | "production" | "test";
  port: number;
  /**
   * The app's public origin, e.g. "https://notes.grimes.id.au". It is the
   * OAuth issuer, the MCP resource is `<origin>/mcp`, and `/mcp` refuses
   * browser requests from any other origin.
   */
  publicOrigin: string;
  /** The MCP resource URL: `<publicOrigin>/mcp`. */
  mcpResource: string;
  /**
   * Root of all persistent state: the SQLite database, each user's synced
   * vault and `ob` configuration, and scratch space for sign-ins.
   */
  dataDir: string;
  /** SQLite database file: `<dataDir>/notes-mcp.db`. */
  dbPath: string;
  /** Per-user directories live at `<usersDir>/<userId>/`. */
  usersDir: string;
  /** Scratch directories for in-flight `ob login` runs: `<dataDir>/tmp`. */
  tmpDir: string;
  /** The `ob` executable (obsidian-headless), installed at pod start. */
  obCommand: string;
  /** Device name `ob` reports in Obsidian Sync's version history. */
  deviceName: string;
  /**
   * Lowercased Obsidian account emails allowed to sign in. Checked before
   * `ob` is ever run, and again on every MCP request.
   */
  allowedEmails: ReadonlySet<string>;
  /** Most bytes one user's directory (vault plus `ob` state) may hold. */
  userQuotaBytes: number;
  /** Seconds between disk-usage checks of each syncing user. */
  quotaCheckSeconds: number;
  /** Web session lifetime in days. */
  sessionTtlDays: number;
  /**
   * When true, the client address for rate limiting is the rightmost
   * `X-Forwarded-For` value (the one the ingress appended); otherwise the socket
   * address, ignoring the header.
   */
  trustProxy: boolean;
}

/** Default per-user quota: 5 GiB. */
const DEFAULT_USER_QUOTA_BYTES = 5 * 1024 * 1024 * 1024;

/**
 * Parse a positive integer, pushing an error when invalid.
 *
 * @param raw - the raw value
 * @param label - variable name for the error message
 * @param errors - collected validation problems
 * @returns the number, or null when invalid
 */
function parsePositiveInt(
  raw: string,
  label: string,
  errors: string[],
): number | null {
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value <= 0) {
    errors.push(`${label} must be a positive integer, got "${raw}"`);
    return null;
  }
  return value;
}

/**
 * Parse the public origin: an http(s) URL with no path, query or
 * fragment; https in production.
 *
 * @param raw - the raw value
 * @param isProduction - whether https is required
 * @param errors - collected validation problems
 * @returns the origin, or null when invalid
 */
function parseOrigin(
  raw: string | undefined,
  isProduction: boolean,
  errors: string[],
): string | null {
  if (!raw) {
    errors.push("NOTES_MCP_PUBLIC_ORIGIN must be set");
    return null;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    errors.push(`NOTES_MCP_PUBLIC_ORIGIN must be a URL, got "${raw}"`);
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    errors.push(`NOTES_MCP_PUBLIC_ORIGIN must be http(s), got "${raw}"`);
    return null;
  }
  if (isProduction && url.protocol !== "https:") {
    errors.push(`NOTES_MCP_PUBLIC_ORIGIN must use https in production`);
    return null;
  }
  if (
    (url.pathname !== "/" && url.pathname !== "") ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    errors.push(
      `NOTES_MCP_PUBLIC_ORIGIN must be an origin with no path, query or fragment, got "${raw}"`,
    );
    return null;
  }
  return url.origin;
}

/**
 * Parse the comma-separated email allowlist into lowercased addresses.
 *
 * @param raw - the raw value
 * @param errors - collected validation problems
 * @returns the set of allowed emails
 */
function parseAllowedEmails(
  raw: string | undefined,
  errors: string[],
): Set<string> {
  const emails = new Set(
    (raw ?? "")
      .split(",")
      .map((email) => email.trim().toLowerCase())
      .filter((email) => email !== ""),
  );
  if (emails.size === 0) {
    errors.push(
      "NOTES_MCP_ALLOWED_EMAILS must list at least one Obsidian account email",
    );
  }
  for (const email of emails) {
    if (!/^[^\s@]+@[^\s@]+$/.test(email)) {
      errors.push(`NOTES_MCP_ALLOWED_EMAILS has an invalid email "${email}"`);
    }
  }
  return emails;
}

/**
 * Parse and validate the application configuration.
 *
 * Required: `NOTES_MCP_PUBLIC_ORIGIN` and `NOTES_MCP_ALLOWED_EMAILS`.
 * Optional, with defaults: `NOTES_MCP_PORT` (3000), `NOTES_MCP_DATA_DIR`
 * (`/data`), `NOTES_MCP_OB_COMMAND` (`<dataDir>/ob/node_modules/.bin/ob`),
 * `NOTES_MCP_DEVICE_NAME` (`notes-mcp`), `NOTES_MCP_USER_QUOTA_BYTES`
 * (5 GiB), `NOTES_MCP_QUOTA_CHECK_SECONDS` (60),
 * `NOTES_MCP_SESSION_TTL_DAYS` (30) and `NOTES_MCP_TRUST_PROXY` (false).
 *
 * @param env - environment variable map, defaults to `process.env`
 * @returns the validated configuration
 * @throws {Error} listing every missing or invalid variable
 */
export function loadConfig(
  env: Record<string, string | undefined> = process.env,
): AppConfig {
  const errors: string[] = [];
  const nodeEnv = env.NODE_ENV ?? "development";
  if (!["development", "production", "test"].includes(nodeEnv)) {
    errors.push(
      `NODE_ENV must be one of development, production, test, got "${nodeEnv}"`,
    );
  }
  const isProduction = nodeEnv === "production";

  const port = parsePositiveInt(
    env.NOTES_MCP_PORT ?? "3000",
    "NOTES_MCP_PORT",
    errors,
  );
  if (port !== null && port > 65535) {
    errors.push(`NOTES_MCP_PORT must be at most 65535, got "${port}"`);
  }
  const publicOrigin = parseOrigin(
    env.NOTES_MCP_PUBLIC_ORIGIN,
    isProduction,
    errors,
  );
  const dataDir = resolve(env.NOTES_MCP_DATA_DIR || "/data");
  const allowedEmails = parseAllowedEmails(
    env.NOTES_MCP_ALLOWED_EMAILS,
    errors,
  );
  const userQuotaBytes = parsePositiveInt(
    env.NOTES_MCP_USER_QUOTA_BYTES ?? String(DEFAULT_USER_QUOTA_BYTES),
    "NOTES_MCP_USER_QUOTA_BYTES",
    errors,
  );
  const quotaCheckSeconds = parsePositiveInt(
    env.NOTES_MCP_QUOTA_CHECK_SECONDS ?? "60",
    "NOTES_MCP_QUOTA_CHECK_SECONDS",
    errors,
  );
  const sessionTtlDays = parsePositiveInt(
    env.NOTES_MCP_SESSION_TTL_DAYS ?? "30",
    "NOTES_MCP_SESSION_TTL_DAYS",
    errors,
  );
  const trustProxyRaw = env.NOTES_MCP_TRUST_PROXY ?? "false";
  if (trustProxyRaw !== "true" && trustProxyRaw !== "false") {
    errors.push(
      `NOTES_MCP_TRUST_PROXY must be "true" or "false", got "${trustProxyRaw}"`,
    );
  }
  const deviceName = env.NOTES_MCP_DEVICE_NAME || "notes-mcp";

  if (errors.length > 0) {
    throw new Error(`Invalid configuration:\n- ${errors.join("\n- ")}`);
  }
  return {
    nodeEnv: nodeEnv as AppConfig["nodeEnv"],
    port: port as number,
    publicOrigin: publicOrigin as string,
    mcpResource: `${publicOrigin}/mcp`,
    dataDir,
    dbPath: join(dataDir, "notes-mcp.db"),
    usersDir: join(dataDir, "users"),
    tmpDir: join(dataDir, "tmp"),
    obCommand:
      env.NOTES_MCP_OB_COMMAND ||
      join(dataDir, "ob", "node_modules", ".bin", "ob"),
    deviceName,
    allowedEmails,
    userQuotaBytes: userQuotaBytes as number,
    quotaCheckSeconds: quotaCheckSeconds as number,
    sessionTtlDays: sessionTtlDays as number,
    trustProxy: trustProxyRaw === "true",
  };
}
