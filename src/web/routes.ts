/**
 * The server-rendered pages (sign-in, two-factor code, vault picker,
 * consent, account) and their static files, as one Hono app to mount at
 * "/". Every guard is attached per route, so mounting it beside the OAuth
 * and MCP endpoints leaves them untouched.
 */
import { Hono } from "hono";
import type { ServerEnv } from "../env";
import { accountRoutes } from "./account";
import { consentRoutes } from "./consent";
import { createWebContext, type WebDeps } from "./context";
import { readSession } from "./session";
import { signInRoutes } from "./signIn";
import { staticRoutes } from "./static";
import { vaultRoutes } from "./vault";

/** The Gambol error page, for the OAuth routes' unredirectable errors. */
export { renderErrorPage } from "./layout";

/**
 * Build the web pages.
 *
 * @param deps - configuration, database, Obsidian service, sync
 *   supervisor and an optional clock (epoch milliseconds)
 * @returns a Hono app to mount at "/"
 */
export function webRoutes(deps: WebDeps): Hono<ServerEnv> {
  const ctx = createWebContext(deps);
  const app = new Hono<ServerEnv>();
  app.route("/", staticRoutes());
  app.get("/", (c) =>
    c.redirect(readSession(c, ctx) ? "/account" : "/sign-in", 302),
  );
  signInRoutes(app, ctx);
  vaultRoutes(app, ctx);
  consentRoutes(app, ctx);
  accountRoutes(app, ctx);
  return app;
}
