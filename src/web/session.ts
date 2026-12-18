/**
 * Web sessions: an opaque random token in an httpOnly, SameSite=Lax
 * cookie, stored only as its SHA-256 hash with a per-session CSRF token.
 * A session is valid while unexpired and while its user's email is still
 * allowlisted; otherwise it is deleted and the browser counts as signed
 * out.
 */
import type { Database } from "bun:sqlite";
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { AppConfig } from "../config";
import {
  createSessionRecord,
  deleteSession,
  getSessionByTokenHash,
  getUserById,
  type Session,
  type User,
} from "../db/repository";
import { generateSecret, hashSecret } from "../oauth/secrets";

/** Name of the session cookie. */
export const SESSION_COOKIE = "notes_mcp_session";

/** What the session functions need. */
export interface SessionDeps {
  config: AppConfig;
  db: Database;
  now: () => number;
}

/**
 * Whether cookies get the Secure attribute: when the public origin is
 * https (plain http only in local development).
 *
 * @param config - the app configuration
 * @returns true for an https origin
 */
export function secureCookies(config: AppConfig): boolean {
  return config.publicOrigin.startsWith("https://");
}

/**
 * Start a session for a user, replacing any session the browser already
 * had, and set the cookie.
 *
 * @param c - Hono context
 * @param deps - configuration, database and clock
 * @param userId - the signed-in user
 */
export function startSession(
  c: Context,
  deps: SessionDeps,
  userId: string,
): void {
  const previous = getCookie(c, SESSION_COOKIE);
  if (previous) deleteSession(deps.db, hashSecret(previous));
  const token = generateSecret();
  const now = deps.now();
  const maxAge = deps.config.sessionTtlDays * 86_400;
  createSessionRecord(deps.db, {
    tokenHash: hashSecret(token),
    userId,
    csrfToken: generateSecret(),
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + maxAge * 1000).toISOString(),
  });
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "Lax",
    path: "/",
    maxAge,
    secure: secureCookies(deps.config),
  });
}

/**
 * Read the browser's session. An expired session, or one whose user is
 * gone or no longer allowlisted, is deleted and its cookie cleared.
 *
 * @param c - Hono context
 * @param deps - configuration, database and clock
 * @returns the session and its user, or null when signed out
 */
export function readSession(
  c: Context,
  deps: SessionDeps,
): { session: Session; user: User } | null {
  const token = getCookie(c, SESSION_COOKIE);
  if (!token) return null;
  const tokenHash = hashSecret(token);
  const session = getSessionByTokenHash(deps.db, tokenHash);
  if (!session) {
    clearSessionCookie(c, deps.config);
    return null;
  }
  const user = getUserById(deps.db, session.userId);
  const valid =
    session.expiresAt > new Date(deps.now()).toISOString() &&
    user !== null &&
    deps.config.allowedEmails.has(user.email);
  if (!valid || !user) {
    deleteSession(deps.db, tokenHash);
    clearSessionCookie(c, deps.config);
    return null;
  }
  return { session, user };
}

/**
 * End the browser's session: delete it and clear the cookie.
 *
 * @param c - Hono context
 * @param deps - configuration and database
 */
export function endSession(
  c: Context,
  deps: Pick<SessionDeps, "config" | "db">,
): void {
  const token = getCookie(c, SESSION_COOKIE);
  if (token) deleteSession(deps.db, hashSecret(token));
  clearSessionCookie(c, deps.config);
}

/**
 * Clear the session cookie.
 *
 * @param c - Hono context
 * @param config - the app configuration
 */
export function clearSessionCookie(c: Context, config: AppConfig): void {
  deleteCookie(c, SESSION_COOKIE, {
    path: "/",
    secure: secureCookies(config),
  });
}
