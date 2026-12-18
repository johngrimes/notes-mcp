/**
 * Security headers on every response. Register the middleware ahead of
 * every route so redirects, refusals, errors and 404s are hardened too:
 * headers set before `next()` are merged into whatever response Hono
 * builds.
 *
 * The pages have no scripts and no inline styles, so the CSP allows only
 * the app's own stylesheets, fonts and images. It deliberately has no
 * `form-action`: Chrome applies it to the redirect after a form POST, and
 * the consent form's 302 goes to the client's own redirect URI.
 * `Referrer-Policy` is `same-origin`, not `no-referrer`, because the
 * latter makes browsers send `Origin: null` on form posts, which the
 * same-origin check must refuse.
 */
import type { MiddlewareHandler } from "hono";
import type { AppConfig } from "../config";

/** The Content-Security-Policy sent on every response. */
export const CONTENT_SECURITY_POLICY =
  "default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'";

/** HSTS value sent in production. */
export const HSTS_VALUE = "max-age=31536000; includeSubDomains";

/** Features no page uses. */
const PERMISSIONS_POLICY =
  "camera=(), microphone=(), geolocation=(), payment=(), usb=(), browsing-topics=()";

/** Static paths that may be cached besides /design-system/*. */
const CACHEABLE_PATHS: Record<string, true> = {
  "/app.css": true,
  "/icon.svg": true,
  "/icon-192.png": true,
  "/icon-512.png": true,
};

/**
 * Whether a path is a static asset that sets its own caching.
 *
 * @param path - request path
 * @returns true for /design-system/*, /app.css and the icons
 */
export function isCacheablePath(path: string): boolean {
  return (
    path.startsWith("/design-system/") || Object.hasOwn(CACHEABLE_PATHS, path)
  );
}

/**
 * Create the app-wide security headers middleware.
 *
 * @param config - the app configuration (HSTS only in production)
 * @returns the middleware
 */
export function securityHeaders(
  config: Pick<AppConfig, "nodeEnv">,
): MiddlewareHandler {
  const sendHsts = config.nodeEnv === "production";
  return async (c, next) => {
    c.header("Content-Security-Policy", CONTENT_SECURITY_POLICY);
    c.header("X-Frame-Options", "DENY");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "same-origin");
    c.header("Permissions-Policy", PERMISSIONS_POLICY);
    if (!isCacheablePath(c.req.path)) c.header("Cache-Control", "no-store");
    if (sendHsts) c.header("Strict-Transport-Security", HSTS_VALUE);
    await next();
  };
}
