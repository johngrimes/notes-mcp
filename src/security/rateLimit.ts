/**
 * In-memory token-bucket rate limiting, keyed by any string (a client
 * address, an email). Each bucket holds up to `burst` tokens, refills at
 * `perMinute / 60` tokens a second, and each request takes one. State is
 * per process; the deployment is a single replica, and a restart resets
 * it, which is acceptable for advisory hardening. The bucket map is
 * pruned of idle entries and bounded in size.
 */
import type { Context } from "hono";
import { getConnInfo } from "hono/bun";

/** Idle window after which a bucket is dropped (10 minutes). */
const BUCKET_IDLE_MS = 10 * 60 * 1000;

/** Most buckets one limiter tracks; the least recently used go first. */
const MAX_BUCKETS = 10_000;

/** A limiter's refill rate and burst capacity. */
export interface RateLimit {
  perMinute: number;
  burst: number;
}

/** A token-bucket limiter over string keys. */
export interface RateLimiter {
  /**
   * Take one token from a key's bucket.
   *
   * @param key - what to limit (e.g. a client address)
   * @returns null when allowed, otherwise the seconds to wait (at least 1)
   */
  take(key: string): number | null;
}

/**
 * Create a token-bucket limiter.
 *
 * @param limit - refill rate per minute and burst capacity
 * @param now - clock in epoch milliseconds (tests); defaults to Date.now
 * @returns the limiter
 */
export function createRateLimiter(
  limit: RateLimit,
  now: () => number = Date.now,
): RateLimiter {
  const buckets = new Map<string, { tokens: number; last: number }>();
  const rate = limit.perMinute / 60_000;
  return {
    take(key) {
      const t = now();
      for (const [k, bucket] of buckets) {
        if (t - bucket.last > BUCKET_IDLE_MS) buckets.delete(k);
      }
      let bucket = buckets.get(key);
      if (!bucket) {
        if (buckets.size >= MAX_BUCKETS) {
          const oldest = buckets.keys().next().value;
          if (oldest !== undefined) buckets.delete(oldest);
        }
        bucket = { tokens: limit.burst, last: t };
      } else {
        bucket.tokens = Math.min(
          limit.burst,
          bucket.tokens + (t - bucket.last) * rate,
        );
        bucket.last = t;
        // Re-insert so Map order tracks recency for eviction.
        buckets.delete(key);
      }
      buckets.set(key, bucket);
      if (bucket.tokens >= 1) {
        bucket.tokens -= 1;
        return null;
      }
      return Math.max(1, Math.ceil((1 - bucket.tokens) / rate / 1000));
    },
  };
}

/**
 * The client address used as a rate-limit key: when the proxy is trusted,
 * the rightmost `X-Forwarded-For` value (the address the ingress appended;
 * anything left of it is client-supplied and spoofable), otherwise the
 * socket address, or "local" when there is no socket (in-process tests).
 *
 * @param c - Hono context
 * @param trustProxy - whether to believe `X-Forwarded-For`
 * @returns the client identity
 */
export function clientAddress(c: Context, trustProxy: boolean): string {
  if (trustProxy) {
    const hops = c.req.header("x-forwarded-for")?.split(",") ?? [];
    for (let i = hops.length - 1; i >= 0; i -= 1) {
      const hop = hops[i]?.trim();
      if (hop) return hop;
    }
  }
  try {
    const address = getConnInfo(c).remote.address;
    if (address) return address;
  } catch {
    // No Bun server behind the request (app.request in tests).
  }
  return "local";
}
