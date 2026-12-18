/**
 * Shared fixtures for the web page tests: a test configuration, fakes of
 * the Obsidian service and sync supervisor that record every call in one
 * ordered list, a cookie-keeping request helper and session seeding.
 */
import type { Database } from "bun:sqlite";
import { Hono } from "hono";
import type { AppConfig } from "../src/config";
import { openMigratedDatabase } from "../src/db/migrate";
import {
  createSessionRecord,
  getUserById,
  recordSignIn,
  setUserVault,
  type User,
} from "../src/db/repository";
import type { ServerEnv } from "../src/env";
import { setAuditSink } from "../src/log";
import { generateSecret, hashSecret } from "../src/oauth/secrets";
import type {
  ObsidianService,
  SyncSnapshot,
  SyncSupervisor,
} from "../src/obsidian/types";
import { securityHeaders } from "../src/security/headers";
import { webRoutes } from "../src/web/routes";

/** The public origin every test request claims. */
export const ORIGIN = "https://notes.example.org";

/** The allowlisted test account. */
export const ALICE = "alice@example.com";

/** A second allowlisted account. */
export const BOB = "bob@example.com";

/** A password used in sign-in tests; must never appear in output. */
export const PASSWORD = "correct-horse-battery-staple-7731";

/** Start of the test clock: 15 December 2026, 10:00 Brisbane time. */
export const START = Date.parse("2026-12-15T00:00:00.000Z");

/**
 * @param overrides - fields to replace
 * @returns a test configuration
 */
export function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    nodeEnv: "test",
    port: 0,
    publicOrigin: ORIGIN,
    mcpResource: `${ORIGIN}/mcp`,
    dataDir: "/nonexistent/data",
    dbPath: ":memory:",
    usersDir: "/nonexistent/data/users",
    tmpDir: "/nonexistent/data/tmp",
    obCommand: "ob",
    deviceName: "notes-mcp",
    allowedEmails: new Set([ALICE, BOB]),
    userQuotaBytes: 5 * 1024 * 1024 * 1024,
    quotaCheckSeconds: 300,
    sessionTtlDays: 30,
    trustProxy: false,
    ...overrides,
  };
}

/**
 * A fake Obsidian service recording calls as "name:arg,arg" strings.
 *
 * @param calls - the shared ordered call log
 * @param overrides - behaviour to replace
 * @returns the fake
 */
export function fakeObsidian(
  calls: string[],
  overrides: Partial<ObsidianService> = {},
): ObsidianService {
  const base: ObsidianService = {
    login: async () => ({ kind: "ok", handle: "handle-1" }),
    adoptLogin: async () => {},
    discardLogin: async () => {},
    listRemoteVaults: async () => ({
      kind: "ok",
      vaults: [
        { id: "v1", name: "Personal", region: "Asia", shared: false },
        { id: "v2", name: "Family", region: "Europe", shared: true },
      ],
    }),
    connectVault: async (_userId, input) => ({
      kind: "ok",
      vaultDir: `dir-${input.vaultId}`,
      vaultName: input.vaultId === "v2" ? "Family" : "Personal",
    }),
    disconnectVault: async () => {},
    deleteUserData: async () => {},
    ...overrides,
  };
  return {
    login: async (input) => {
      calls.push(`login:${input.email},${input.mfaCode ?? ""}`);
      return base.login(input);
    },
    adoptLogin: async (handle, userId) => {
      calls.push(`adoptLogin:${handle},${userId}`);
      return base.adoptLogin(handle, userId);
    },
    discardLogin: async (handle) => {
      calls.push(`discardLogin:${handle}`);
      return base.discardLogin(handle);
    },
    listRemoteVaults: async (userId) => {
      calls.push(`listRemoteVaults:${userId}`);
      return base.listRemoteVaults(userId);
    },
    connectVault: async (userId, input) => {
      calls.push(
        `connectVault:${userId},${input.vaultId}${input.e2ePassword === undefined ? "" : ",e2e"}`,
      );
      return base.connectVault(userId, input);
    },
    disconnectVault: async (userId, vaultDir) => {
      calls.push(`disconnectVault:${userId},${vaultDir}`);
      return base.disconnectVault(userId, vaultDir);
    },
    deleteUserData: async (userId) => {
      calls.push(`deleteUserData:${userId}`);
      return base.deleteUserData(userId);
    },
  };
}

/**
 * A fake sync supervisor recording calls; `snapshot` returns a fixed
 * running state unless replaced.
 *
 * @param calls - the shared ordered call log
 * @param snapshot - the snapshot to report
 * @returns the fake
 */
export function fakeSupervisor(
  calls: string[],
  snapshot: () => SyncSnapshot = () => ({
    state: "running",
    message: null,
    since: "2026-12-15T00:00:00.000Z",
    usageBytes: 1.5 * 1024 * 1024,
    quotaBytes: 5 * 1024 * 1024 * 1024,
  }),
): SyncSupervisor {
  return {
    start: (userId, vaultDir) => {
      calls.push(`start:${userId},${vaultDir}`);
    },
    stop: async (userId) => {
      calls.push(`stop:${userId}`);
    },
    snapshot: (userId) => {
      calls.push(`snapshot:${userId}`);
      return snapshot();
    },
    stopAll: async () => {
      calls.push("stopAll");
    },
  };
}

/** Options for {@link createHarness}. */
export interface HarnessOptions {
  config?: AppConfig;
  obsidian?: Partial<ObsidianService>;
  snapshot?: () => SyncSnapshot;
}

/** Options for one harness request. */
export interface RequestOptions {
  method?: string;
  /** Form fields, sent url-encoded. */
  form?: Record<string, string>;
  /** Origin header; defaults to {@link ORIGIN} on POST, null omits it. */
  origin?: string | null;
  headers?: Record<string, string>;
}

/** A mounted app with fakes, a clock and a cookie jar. */
export interface Harness {
  app: Hono<ServerEnv>;
  db: Database;
  config: AppConfig;
  calls: string[];
  audits: Array<Record<string, unknown>>;
  /** Every response body and Set-Cookie header seen so far. */
  transcript: string[];
  cookies: Map<string, string>;
  clock: { now: number };
  request(path: string, options?: RequestOptions): Promise<Response>;
  /** Seed a signed-in session; returns the user and the CSRF token. */
  signInAs(
    email: string,
    vault?: { vaultId: string; vaultName: string; vaultDir: string },
  ): { user: User; csrf: string; token: string };
  /** Restore the audit sink. */
  close(): void;
}

/**
 * Build the web routes with fakes, behind the security headers, as the
 * server will mount them.
 *
 * @param options - configuration and fake behaviour
 * @returns the harness
 */
export function createHarness(options: HarnessOptions = {}): Harness {
  const config = options.config ?? testConfig();
  const db = openMigratedDatabase(":memory:");
  const calls: string[] = [];
  const audits: Array<Record<string, unknown>> = [];
  const transcript: string[] = [];
  const cookies = new Map<string, string>();
  const clock = { now: START };
  const previousSink = setAuditSink((line) => {
    transcript.push(line);
    audits.push(JSON.parse(line) as Record<string, unknown>);
  });
  const app = new Hono<ServerEnv>();
  app.use("*", securityHeaders(config));
  app.route(
    "/",
    webRoutes({
      config,
      db,
      obsidian: fakeObsidian(calls, options.obsidian),
      supervisor: fakeSupervisor(calls, options.snapshot),
      now: () => clock.now,
    }),
  );

  return {
    app,
    db,
    config,
    calls,
    audits,
    transcript,
    cookies,
    clock,
    async request(path, requestOptions = {}) {
      const method =
        requestOptions.method ?? (requestOptions.form ? "POST" : "GET");
      const headers: Record<string, string> = {
        ...requestOptions.headers,
      };
      const origin =
        requestOptions.origin === undefined
          ? method === "POST"
            ? ORIGIN
            : null
          : requestOptions.origin;
      if (origin !== null) headers.origin = origin;
      if (cookies.size > 0) {
        headers.cookie = [...cookies]
          .map(([name, value]) => `${name}=${value}`)
          .join("; ");
      }
      let body: string | undefined;
      if (requestOptions.form) {
        headers["content-type"] = "application/x-www-form-urlencoded";
        body = new URLSearchParams(requestOptions.form).toString();
      }
      const response = await app.request(`${ORIGIN}${path}`, {
        method,
        headers,
        body,
      });
      for (const header of response.headers.getSetCookie()) {
        transcript.push(header);
        const [pair = ""] = header.split(";");
        const index = pair.indexOf("=");
        const name = pair.slice(0, index);
        const value = pair.slice(index + 1);
        if (/max-age=0\b/i.test(header) || value === "") cookies.delete(name);
        else cookies.set(name, value);
      }
      transcript.push(await response.clone().text());
      return response;
    },
    signInAs(email, vault) {
      const { user } = recordSignIn(db, {
        email,
        newId: crypto.randomUUID(),
        at: new Date(clock.now).toISOString(),
      });
      if (vault) {
        setUserVault(db, user.id, {
          ...vault,
          at: new Date(clock.now).toISOString(),
        });
      }
      const token = generateSecret();
      const csrf = generateSecret();
      createSessionRecord(db, {
        tokenHash: hashSecret(token),
        userId: user.id,
        csrfToken: csrf,
        createdAt: new Date(clock.now).toISOString(),
        expiresAt: new Date(
          clock.now + config.sessionTtlDays * 86_400_000,
        ).toISOString(),
      });
      cookies.set("notes_mcp_session", token);
      return { user: getUserById(db, user.id) as User, csrf, token };
    },
    close() {
      setAuditSink(previousSink);
    },
  };
}

/** The default vault the account tests connect. */
export const PERSONAL = {
  vaultId: "v1",
  vaultName: "Personal",
  vaultDir: "dir-v1",
};

/**
 * @param html - a rendered page
 * @param name - a hidden input name
 * @returns the input's value, or null
 */
export function hiddenValue(html: string, name: string): string | null {
  const match = new RegExp(
    `<input[^>]*name="${name}"[^>]*value="([^"]*)"|<input[^>]*value="([^"]*)"[^>]*name="${name}"`,
  ).exec(html);
  return match ? (match[1] ?? match[2] ?? null) : null;
}
