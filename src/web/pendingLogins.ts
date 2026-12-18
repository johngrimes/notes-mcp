/**
 * Sign-ins waiting for a two-factor code. Between the password step and
 * the code step the email and password are held here, in process memory
 * only, for at most five minutes; nothing else ever stores the password.
 * The browser holds just the random id, in an httpOnly cookie.
 */
import { generateSecret } from "../oauth/secrets";

/** How long a sign-in may wait for its code: five minutes. */
export const PENDING_LOGIN_TTL_MS = 5 * 60 * 1000;

/** Wrong codes allowed before the sign-in must start again. */
export const MAX_CODE_ATTEMPTS = 5;

/** Most sign-ins held at once; the oldest are dropped beyond it. */
const MAX_PENDING = 1000;

/** A sign-in waiting for its two-factor code. */
export interface PendingLogin {
  /** Lowercased, allowlisted email. */
  email: string;
  /** The Obsidian password, to send to `ob` again with the code. */
  password: string;
  /** Wrong codes so far. */
  attempts: number;
  /** Epoch milliseconds after which it is gone. */
  expiresAt: number;
}

/** The in-memory store of pending two-factor sign-ins. */
export interface PendingLogins {
  /**
   * Hold a sign-in until its code arrives.
   *
   * @param email - lowercased email
   * @param password - the password Obsidian accepted
   * @returns the random id for the cookie
   */
  create(email: string, password: string): string;
  /**
   * @param id - from the cookie
   * @returns the live pending sign-in, or null (unknown or expired)
   */
  get(id: string): PendingLogin | null;
  /**
   * Count a wrong code; the fifth drops the sign-in.
   *
   * @param id - from the cookie
   * @returns whether the sign-in may still be retried
   */
  recordFailure(id: string): boolean;
  /**
   * Drop a sign-in (finished or abandoned).
   *
   * @param id - from the cookie
   */
  remove(id: string): void;
}

/** Schedules a callback after a delay, returning a handle to cancel it. */
export type Scheduler = (run: () => void, ms: number) => unknown;

/** Cancels a scheduled callback. */
export type CancelScheduled = (handle: unknown) => void;

/** Default scheduler: an unref'd timer, so it never keeps the process alive. */
function scheduleUnref(run: () => void, ms: number): unknown {
  const timer = setTimeout(run, ms);
  timer.unref?.();
  return timer;
}

/**
 * Create an empty store. Each pending sign-in schedules its own deletion
 * at expiry, so the password is dropped after five minutes even when no
 * request ever comes back for it.
 *
 * @param now - clock in epoch milliseconds
 * @param schedule - timer injection (tests); defaults to an unref'd timer
 * @param cancel - cancels a scheduled timer (tests); defaults to clearTimeout
 * @returns the store
 */
export function createPendingLogins(
  now: () => number,
  schedule: Scheduler = scheduleUnref,
  cancel: CancelScheduled = (handle) =>
    clearTimeout(handle as ReturnType<typeof setTimeout>),
): PendingLogins {
  const entries = new Map<string, PendingLogin>();
  const timers = new Map<string, unknown>();

  const drop = (id: string): void => {
    entries.delete(id);
    const handle = timers.get(id);
    if (handle !== undefined) {
      timers.delete(id);
      cancel(handle);
    }
  };

  const live = (id: string): PendingLogin | null => {
    const entry = entries.get(id);
    if (!entry) return null;
    if (entry.expiresAt <= now()) {
      drop(id);
      return null;
    }
    return entry;
  };

  return {
    create(email, password) {
      const t = now();
      for (const [id, entry] of entries) {
        if (entry.expiresAt <= t) drop(id);
      }
      if (entries.size >= MAX_PENDING) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) drop(oldest);
      }
      const id = generateSecret();
      entries.set(id, {
        email,
        password,
        attempts: 0,
        expiresAt: t + PENDING_LOGIN_TTL_MS,
      });
      timers.set(
        id,
        schedule(() => {
          if (entries.delete(id)) timers.delete(id);
        }, PENDING_LOGIN_TTL_MS),
      );
      return id;
    },
    get: live,
    recordFailure(id) {
      const entry = live(id);
      if (!entry) return false;
      entry.attempts += 1;
      if (entry.attempts >= MAX_CODE_ATTEMPTS) {
        drop(id);
        return false;
      }
      return true;
    },
    remove(id) {
      drop(id);
    },
  };
}
