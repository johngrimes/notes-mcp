/**
 * The notes-mcp server: wires the web pages, the OAuth authorization
 * server and `/mcp` into one Hono app, and `main` starts it with every
 * connected user's sync.
 */
import { Hono } from "hono";
import type { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import type { AppConfig } from "./config";
import { loadConfig } from "./config";
import { listUsersWithVault } from "./db/repository";
import { openMigratedDatabase } from "./db/migrate";
import type { ServerEnv } from "./env";
import { requireBearer } from "./auth/bearer";
import { NOTES_TOOLS } from "./mcp/tools";
import { cleanScratch, createObsidianService } from "./obsidian/service";
import { createSyncSupervisor } from "./obsidian/supervisor";
import type { ObsidianService, SyncSupervisor } from "./obsidian/types";
import { sweepExpired } from "./oauth/sweep";
import { mcpRoutes } from "./routes/mcp";
import { oauthRoutes } from "./routes/oauth";
import { securityHeaders } from "./security/headers";
import { renderErrorPage, webRoutes } from "./web/routes";
import { setObsidianSignInRequired } from "./db/repository";

/** How often expired sessions, codes, tokens and dead clients are swept. */
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/** Everything {@link createApp} needs. */
export interface AppDeps {
  config: AppConfig;
  db: Database;
  obsidian: ObsidianService;
  supervisor: SyncSupervisor;
  /** Clock in epoch milliseconds (tests); defaults to Date.now. */
  now?: () => number;
}

/**
 * Build the application.
 *
 * @param deps - configuration, database, Obsidian service and supervisor
 * @returns the Hono app
 */
export function createApp(deps: AppDeps): Hono<ServerEnv> {
  const { config, db, now } = deps;
  const app = new Hono<ServerEnv>();
  app.use("*", securityHeaders(config));
  app.get("/healthcheck", (c) => c.text("ok"));
  app.route(
    "/mcp",
    mcpRoutes({
      config,
      db,
      requireBearer: requireBearer({ config, db, now }),
      tools: NOTES_TOOLS,
      syncSnapshot: (userId) => deps.supervisor.snapshot(userId),
    }),
  );
  app.route(
    "/",
    oauthRoutes({ config, db, now, renderError: renderErrorPage }),
  );
  app.route(
    "/",
    webRoutes({
      config,
      db,
      obsidian: deps.obsidian,
      supervisor: deps.supervisor,
      now,
    }),
  );
  app.onError((error, c) => {
    console.error("Unhandled error", error);
    return c.html(
      renderErrorPage(
        "Something went wrong",
        "The server couldn't finish that request. Try again in a moment.",
      ),
      500,
    );
  });
  return app;
}

/**
 * Start the server: load configuration, prepare the data directory,
 * migrate the database, start every allowed user's sync and serve.
 * SIGTERM and SIGINT stop every `ob` process before exiting.
 */
export async function main(): Promise<void> {
  const config = loadConfig();
  for (const dir of [config.dataDir, config.usersDir, config.tmpDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  await cleanScratch(config);
  const db = openMigratedDatabase(config.dbPath);
  const obsidian = createObsidianService({ config });
  const supervisor = createSyncSupervisor({
    config,
    onSignInRequired: (userId) => setObsidianSignInRequired(db, userId, true),
  });

  for (const user of listUsersWithVault(db)) {
    if (!config.allowedEmails.has(user.email)) continue;
    if (user.obsidianSignInRequired || user.vaultDir === null) continue;
    void Promise.resolve(supervisor.start(user.id, user.vaultDir)).catch(
      (error) => console.error("Failed to start sync", user.id, error),
    );
  }

  sweepExpired(db, Date.now());
  const sweep = setInterval(
    () => sweepExpired(db, Date.now()),
    SWEEP_INTERVAL_MS,
  );

  const app = createApp({ config, db, obsidian, supervisor });
  const server = Bun.serve({
    port: config.port,
    fetch: app.fetch,
    // Connecting a vault runs `ob sync-setup`, which can take minutes.
    idleTimeout: 255,
  });
  console.log(
    JSON.stringify({
      time: new Date().toISOString(),
      event: "server_start",
      port: server.port,
      origin: config.publicOrigin,
    }),
  );

  const shutdown = async () => {
    clearInterval(sweep);
    await server.stop();
    await supervisor.stopAll();
    db.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

if (import.meta.main) {
  await main();
}
