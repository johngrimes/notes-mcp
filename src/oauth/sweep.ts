/**
 * Periodic clean-up of expired authorization state and web sessions.
 */
import type { Database } from "bun:sqlite";
import { deleteExpiredSessions, sweepOAuth } from "../db/repository";
import {
  NEVER_GRANTED_CLIENT_TTL_SECONDS,
  UNUSED_CLIENT_TTL_SECONDS,
} from "./secrets";

/**
 * Delete expired authorization requests, codes, tokens and sessions,
 * grants left with nothing live, and clients nobody uses (never granted
 * for a day, or without grants for 30 days after the last one).
 *
 * @param db - database connection
 * @param now - current time in epoch milliseconds
 */
export function sweepExpired(db: Database, now: number): void {
  sweepOAuth(db, now, {
    neverGrantedClientMs: NEVER_GRANTED_CLIENT_TTL_SECONDS * 1000,
    unusedClientMs: UNUSED_CLIENT_TTL_SECONDS * 1000,
  });
  deleteExpiredSessions(db, new Date(now).toISOString());
}
