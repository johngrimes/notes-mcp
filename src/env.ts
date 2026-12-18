/**
 * The Hono environment shared by every route module: per-request
 * variables set by the authentication middlewares.
 */
import type { OAuthGrant, Session, User } from "./db/repository";

/** Hono generic environment for the notes-mcp app. */
export type ServerEnv = {
  Variables: {
    /** The signed-in user (web session) or token owner (`/mcp`). */
    user: User;
    /** The web session, set by the session middleware. */
    session: Session;
    /** The OAuth grant behind the bearer token, set on `/mcp`. */
    grant: OAuthGrant;
  };
};
