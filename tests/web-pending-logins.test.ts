/**
 * Pending two-factor sign-ins: the password is held in memory only, for
 * at most five minutes, and expiry must not depend on another request
 * ever arriving.
 */
import { describe, expect, test } from "bun:test";
import {
  PENDING_LOGIN_TTL_MS,
  createPendingLogins,
} from "../src/web/pendingLogins";

describe("createPendingLogins", () => {
  test("drops a pending sign-in when its timer fires, with no request arriving", () => {
    let t = 1_000;
    const timers: Array<{ run: () => void; ms: number; cancelled: boolean }> =
      [];
    const pending = createPendingLogins(
      () => t,
      (run, ms) => {
        const timer = { run, ms, cancelled: false };
        timers.push(timer);
        return timer;
      },
      (handle) => {
        (handle as { cancelled: boolean }).cancelled = true;
      },
    );
    const id = pending.create("alice@example.com", "secret-pw");
    expect(pending.get(id)?.password).toBe("secret-pw");
    expect(timers).toHaveLength(1);
    expect(timers[0]?.ms).toBe(PENDING_LOGIN_TTL_MS);
    t += PENDING_LOGIN_TTL_MS;
    timers[0]?.run();
    expect(pending.get(id)).toBeNull();
  });

  test("removing a sign-in cancels its timer", () => {
    const timers: Array<{ cancelled: boolean }> = [];
    const pending = createPendingLogins(
      () => 0,
      () => {
        const timer = { cancelled: false };
        timers.push(timer);
        return timer;
      },
      (handle) => {
        (handle as { cancelled: boolean }).cancelled = true;
      },
    );
    const id = pending.create("alice@example.com", "secret-pw");
    pending.remove(id);
    expect(pending.get(id)).toBeNull();
    expect(timers[0]?.cancelled).toBe(true);
  });

  test("the fifth wrong code drops the sign-in and cancels its timer", () => {
    const timers: Array<{ cancelled: boolean }> = [];
    const pending = createPendingLogins(
      () => 0,
      () => {
        const timer = { cancelled: false };
        timers.push(timer);
        return timer;
      },
      (handle) => {
        (handle as { cancelled: boolean }).cancelled = true;
      },
    );
    const id = pending.create("alice@example.com", "secret-pw");
    for (let attempt = 0; attempt < 4; attempt += 1) {
      expect(pending.recordFailure(id)).toBe(true);
    }
    expect(pending.recordFailure(id)).toBe(false);
    expect(pending.get(id)).toBeNull();
    expect(timers[0]?.cancelled).toBe(true);
  });
});
