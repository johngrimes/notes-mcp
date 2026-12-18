/**
 * Static files from `public/`: the Gambol design system, the project
 * stylesheet and the icons. The directory is found from this module's
 * location, not the working directory. Files are cacheable for an hour
 * (the security headers leave these paths out of `no-store`).
 */
import { statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Hono, type Context } from "hono";
import type { ServerEnv } from "../env";

/** The repository's `public/` directory. */
export const PUBLIC_DIR = fileURLToPath(
  new URL("../../public", import.meta.url),
);

const DESIGN_SYSTEM_DIR = join(PUBLIC_DIR, "design-system");

const CONTENT_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".txt": "text/plain; charset=utf-8",
};

const CACHE_CONTROL = "public, max-age=3600";

/**
 * Send a file from `public/` if it is a regular file of a known type.
 *
 * @param c - Hono context
 * @param file - absolute path inside `public/`
 * @returns the file, or a 404
 */
async function sendFile(c: Context, file: string): Promise<Response> {
  const type = CONTENT_TYPES[extname(file)];
  let isFile: boolean;
  try {
    isFile = statSync(file).isFile();
  } catch {
    // Missing, or a path through a file: not something to serve.
    isFile = false;
  }
  if (!type || !isFile) return c.notFound();
  return c.body(await Bun.file(file).arrayBuffer(), 200, {
    "Content-Type": type,
    "Cache-Control": CACHE_CONTROL,
  });
}

/**
 * Routes for the static files.
 *
 * @returns a Hono app to mount at "/"
 */
export function staticRoutes(): Hono<ServerEnv> {
  const app = new Hono<ServerEnv>();
  app.get("/design-system/*", (c) => {
    const file = resolve(PUBLIC_DIR, `.${c.req.path}`);
    if (!file.startsWith(`${DESIGN_SYSTEM_DIR}${sep}`)) return c.notFound();
    return sendFile(c, file);
  });
  for (const name of ["app.css", "icon.svg", "icon-192.png", "icon-512.png"]) {
    app.get(`/${name}`, (c) => sendFile(c, join(PUBLIC_DIR, name)));
  }
  app.get("/favicon.ico", (c) => c.redirect("/icon.svg", 301));
  return app;
}
