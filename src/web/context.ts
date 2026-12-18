/**
 * What every page route shares: its dependencies and clock, the
 * per-route guards (same-origin POSTs, sessions, CSRF), form access and
 * the refusal pages. The guards are attached to individual routes, never
 * with `use("*")`, because the web routes are mounted at "/" beside the
 * OAuth and MCP endpoints and must not touch them.
 */
import type { Database } from "bun:sqlite";
import type { Context, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppConfig } from "../config";
import type { ServerEnv } from "../env";
import type { ObsidianService, SyncSupervisor } from "../obsidian/types";
import { renderErrorPage } from "./layout";
import { csrfMatches, isSameOriginRequest } from "./requestSafety";
import { readSession } from "./session";

/** Dependencies of the web routes. */
export interface WebDeps {
  config: AppConfig;
  db: Database;
  obsidian: ObsidianService;
  supervisor: SyncSupervisor;
  /** Clock in epoch milliseconds (tests); defaults to Date.now. */
  now?: () => number;
}

/** The dependencies with the clock resolved, as route modules use them. */
export interface WebContext extends Required<WebDeps> {
  /** The current time as an ISO 8601 string. */
  nowIso(): string;
}

/** Largest form body accepted (forms are a few short fields). */
const MAX_FORM_BYTES = 16 * 1024;

/**
 * @param deps - the route dependencies
 * @returns the shared context
 */
export function createWebContext(deps: WebDeps): WebContext {
  const now = deps.now ?? Date.now;
  return { ...deps, now, nowIso: () => new Date(now()).toISOString() };
}

/**
 * The page sent when a POST fails the origin or CSRF check.
 *
 * @param c - Hono context
 * @returns a 403 error page
 */
export function refuseForm(c: Context): Response {
  return c.html(
    renderErrorPage(
      "Form refused",
      "This form couldn’t be accepted because it didn’t come from this page. Go back, reload the page and try again.",
    ),
    403,
  );
}

/**
 * Read one text field of a urlencoded or multipart form body.
 *
 * @param c - Hono context
 * @param name - field name
 * @returns the value, or "" when absent or a file
 */
export async function formField(c: Context, name: string): Promise<string> {
  const value = (await c.req.parseBody())[name];
  return typeof value === "string" ? value : "";
}

/**
 * Guard for every POST: an Origin (or, without one, a Referer) equal to
 * the public origin, else 403; then a bounded body.
 *
 * @param ctx - the web context
 * @returns the middleware to put before a POST handler
 */
export function postGuard(ctx: WebContext): MiddlewareHandler<ServerEnv> {
  const limitBody = bodyLimit({
    maxSize: MAX_FORM_BYTES,
    onError: (c) => c.text("Form too large", 413),
  });
  return async (c, next) => {
    const sameOrigin = isSameOriginRequest(
      { origin: c.req.header("origin"), referer: c.req.header("referer") },
      ctx.config.publicOrigin,
    );
    if (!sameOrigin) return refuseForm(c);
    return limitBody(c, next);
  };
}

/**
 * Guard for pages that need a signed-in user: without a valid session,
 * redirect to sign in and come back to this path afterwards.
 *
 * @param ctx - the web context
 * @returns middleware setting `user` and `session`
 */
export function requirePageSession(
  ctx: WebContext,
): MiddlewareHandler<ServerEnv> {
  return async (c, next) => {
    const current = readSession(c, ctx);
    if (!current) {
      const url = new URL(c.req.url);
      const next = encodeURIComponent(`${url.pathname}${url.search}`);
      return c.redirect(`/sign-in?next=${next}`, 303);
    }
    c.set("user", current.user);
    c.set("session", current.session);
    await next();
  };
}

/**
 * Guard for session-bound forms (after {@link postGuards}): a valid
 * session, else redirect to sign in; and a `csrf` field equal to the
 * session's token, else 403.
 *
 * @param ctx - the web context
 * @returns middleware setting `user` and `session`
 */
export function requireFormSession(
  ctx: WebContext,
): MiddlewareHandler<ServerEnv> {
  return async (c, next) => {
    const current = readSession(c, ctx);
    if (!current) return c.redirect("/sign-in", 303);
    if (!csrfMatches(current.session.csrfToken, await formField(c, "csrf"))) {
      return refuseForm(c);
    }
    c.set("user", current.user);
    c.set("session", current.session);
    await next();
  };
}
