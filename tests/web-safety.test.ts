import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { openMigratedDatabase } from "../src/db/migrate";
import type { ServerEnv } from "../src/env";
import { securityHeaders } from "../src/security/headers";
import { formatBytes, formatDate } from "../src/web/format";
import {
  MAX_CODE_ATTEMPTS,
  PENDING_LOGIN_TTL_MS,
  createPendingLogins,
} from "../src/web/pendingLogins";
import {
  csrfMatches,
  isSameOriginRequest,
  safeNext,
} from "../src/web/requestSafety";
import { renderErrorPage, webRoutes } from "../src/web/routes";
import {
  ORIGIN,
  createHarness,
  fakeObsidian,
  fakeSupervisor,
  testConfig,
  type Harness,
} from "./web-fixtures";

const CSP =
  "default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'";

let harness: Harness | null = null;

afterEach(() => {
  harness?.close();
  harness = null;
});

describe("safeNext", () => {
  test("accepts same-origin relative paths", () => {
    expect(safeNext("/account")).toBe("/account");
    expect(safeNext("/authorize?request=abc")).toBe("/authorize?request=abc");
    expect(safeNext("/vault?next=%2Faccount")).toBe("/vault?next=%2Faccount");
  });

  test("refuses anything that could leave the origin", () => {
    for (const bad of [
      undefined,
      null,
      "",
      "account",
      "//evil.example",
      "/\\evil.example",
      "\\\\evil.example",
      "https://evil.example/",
      "/\t/evil.example",
      "/\n/evil.example",
      "javascript:alert(1)",
    ]) {
      expect(safeNext(bad)).toBeNull();
    }
  });
});

describe("isSameOriginRequest", () => {
  test("accepts a matching Origin", () => {
    expect(
      isSameOriginRequest({ origin: ORIGIN, referer: undefined }, ORIGIN),
    ).toBe(true);
  });

  test("refuses another or a null Origin, even with a good Referer", () => {
    expect(
      isSameOriginRequest(
        { origin: "https://evil.example", referer: `${ORIGIN}/sign-in` },
        ORIGIN,
      ),
    ).toBe(false);
    expect(
      isSameOriginRequest(
        { origin: "null", referer: `${ORIGIN}/sign-in` },
        ORIGIN,
      ),
    ).toBe(false);
  });

  test("falls back to the Referer's origin when Origin is absent", () => {
    expect(
      isSameOriginRequest(
        { origin: undefined, referer: `${ORIGIN}/sign-in?next=/x` },
        ORIGIN,
      ),
    ).toBe(true);
    expect(
      isSameOriginRequest(
        { origin: undefined, referer: "https://evil.example/" },
        ORIGIN,
      ),
    ).toBe(false);
    expect(
      isSameOriginRequest({ origin: undefined, referer: "not a url" }, ORIGIN),
    ).toBe(false);
  });

  test("refuses when neither header is present", () => {
    expect(
      isSameOriginRequest({ origin: undefined, referer: undefined }, ORIGIN),
    ).toBe(false);
  });
});

describe("csrfMatches", () => {
  test("compares the form token with the session's", () => {
    expect(csrfMatches("token-a", "token-a")).toBe(true);
    expect(csrfMatches("token-a", "token-b")).toBe(false);
    expect(csrfMatches("token-a", "")).toBe(false);
    expect(csrfMatches("token-a", undefined)).toBe(false);
  });
});

describe("pending two-factor logins", () => {
  test("hold the credentials until they expire", () => {
    const clock = { now: 1_000 };
    const pending = createPendingLogins(() => clock.now);
    const id = pending.create("alice@example.com", "pw");
    expect(id.length).toBeGreaterThanOrEqual(43);
    expect(pending.get(id)).toMatchObject({
      email: "alice@example.com",
      password: "pw",
      attempts: 0,
    });
    clock.now += PENDING_LOGIN_TTL_MS - 1;
    expect(pending.get(id)).not.toBeNull();
    clock.now += 1;
    expect(pending.get(id)).toBeNull();
    expect(PENDING_LOGIN_TTL_MS).toBe(5 * 60 * 1000);
  });

  test("are dropped after five wrong codes", () => {
    const pending = createPendingLogins(() => 0);
    const id = pending.create("alice@example.com", "pw");
    for (let attempt = 1; attempt < MAX_CODE_ATTEMPTS; attempt += 1) {
      expect(pending.recordFailure(id)).toBe(true);
    }
    expect(pending.recordFailure(id)).toBe(false);
    expect(pending.get(id)).toBeNull();
    expect(MAX_CODE_ATTEMPTS).toBe(5);
  });

  test("can be removed, and unknown ids are absent", () => {
    const pending = createPendingLogins(() => 0);
    const id = pending.create("alice@example.com", "pw");
    pending.remove(id);
    expect(pending.get(id)).toBeNull();
    expect(pending.get("nope")).toBeNull();
    expect(pending.recordFailure("nope")).toBe(false);
  });
});

describe("formatting", () => {
  test("dates read naturally in Australian English", () => {
    expect(formatDate("2026-12-15T03:00:00.000Z")).toBe("15 December 2026");
    // 15:00 UTC on the 14th is already the 15th in Brisbane.
    expect(formatDate("2026-12-14T15:00:00.000Z")).toBe("15 December 2026");
  });

  test("sizes use a space before the unit", () => {
    expect(formatBytes(0)).toBe("0 bytes");
    expect(formatBytes(512)).toBe("512 bytes");
    expect(formatBytes(4.2 * 1024 * 1024)).toBe("4.2 MB");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(5 * 1024 * 1024 * 1024)).toBe("5 GB");
  });
});

describe("renderErrorPage", () => {
  test("is a full Gambol page with a danger alert, escaping its text", () => {
    const html = renderErrorPage("Request refused", "Bad <b>thing</b>");
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain('<html lang="en-AU"');
    expect(html).toContain("gambol-auth");
    expect(html).toContain("gambol-alert gambol-alert-danger");
    expect(html).toContain("Request refused");
    expect(html).toContain("Bad &lt;b&gt;thing&lt;/b&gt;");
  });
});

describe("security headers", () => {
  test("every page carries the CSP and hardening headers", async () => {
    harness = createHarness();
    const response = await harness.request("/sign-in");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toBe(CSP);
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe("same-origin");
    expect(response.headers.get("permissions-policy")).toContain("camera=()");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("strict-transport-security")).toBeNull();
  });

  test("redirects, refusals and unknown paths are hardened too", async () => {
    harness = createHarness();
    const redirect = await harness.request("/");
    expect(redirect.headers.get("content-security-policy")).toBe(CSP);
    expect(redirect.headers.get("cache-control")).toBe("no-store");
    const refused = await harness.request("/sign-in", {
      form: { email: "a@b.c", password: "x" },
      origin: "https://evil.example",
    });
    expect(refused.status).toBe(403);
    expect(refused.headers.get("x-frame-options")).toBe("DENY");
    const missing = await harness.request("/nope");
    expect(missing.status).toBe(404);
    expect(missing.headers.get("cache-control")).toBe("no-store");
  });

  test("production adds HSTS", async () => {
    const app = new Hono();
    app.use("*", securityHeaders(testConfig({ nodeEnv: "production" })));
    app.get("/", (c) => c.text("ok"));
    const response = await app.request("/");
    expect(response.headers.get("strict-transport-security")).toBe(
      "max-age=31536000; includeSubDomains",
    );
  });
});

describe("static files", () => {
  test("serves the design system byte-identical and cacheable", async () => {
    harness = createHarness();
    for (const [path, type] of [
      ["/design-system/tokens.css", "text/css"],
      ["/design-system/components.css", "text/css"],
      [
        "/design-system/fonts/recursive/recursive-latin-full-normal.woff2",
        "font/woff2",
      ],
      ["/app.css", "text/css"],
      ["/icon.svg", "image/svg+xml"],
    ] as const) {
      const response = await harness.request(path);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain(type);
      expect(response.headers.get("cache-control")).toContain("public");
      expect(response.headers.get("cache-control")).not.toContain("no-store");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      const expected = readFileSync(
        new URL(`../public${path}`, import.meta.url),
      );
      expect(Buffer.from(await response.arrayBuffer()).equals(expected)).toBe(
        true,
      );
    }
  });

  test("serves the PNG icons at their exact sizes", async () => {
    harness = createHarness();
    for (const size of [192, 512]) {
      const response = await harness.request(`/icon-${size}.png`);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("image/png");
      const bytes = Buffer.from(await response.arrayBuffer());
      expect(bytes.subarray(1, 4).toString("ascii")).toBe("PNG");
      expect(bytes.readUInt32BE(16)).toBe(size);
      expect(bytes.readUInt32BE(20)).toBe(size);
    }
  });

  test("the icon uses no inline style or script", () => {
    const svg = readFileSync(
      new URL("../public/icon.svg", import.meta.url),
      "utf8",
    );
    expect(svg).toContain("<svg");
    expect(svg).not.toContain("<script");
  });

  test("redirects /favicon.ico to the SVG icon", async () => {
    harness = createHarness();
    const response = await harness.request("/favicon.ico");
    expect(response.status).toBe(301);
    expect(response.headers.get("location")).toBe("/icon.svg");
  });

  test("never serves outside public/ or unknown files", async () => {
    harness = createHarness();
    for (const path of [
      "/design-system/%2e%2e/%2e%2e/package.json",
      "/design-system/..%2f..%2fpackage.json",
      "/design-system/missing.css",
      "/design-system/",
      "/design-system/fonts",
    ]) {
      const response = await harness.request(path);
      expect(response.status).toBe(404);
    }
  });
});

describe("mounting", () => {
  test("web middleware never touches other routes of the server", async () => {
    const config = testConfig();
    const calls: string[] = [];
    const app = new Hono<ServerEnv>();
    app.route(
      "/",
      webRoutes({
        config,
        db: openMigratedDatabase(":memory:"),
        obsidian: fakeObsidian(calls),
        supervisor: fakeSupervisor(calls),
      }),
    );
    app.post("/oauth/token", (c) => c.json({ ok: true }));
    app.get("/mcp", (c) => c.text("mcp"));
    const token = await app.request("/oauth/token", { method: "POST" });
    expect(token.status).toBe(200);
    expect(await token.json()).toEqual({ ok: true });
    const mcp = await app.request("/mcp");
    expect(await mcp.text()).toBe("mcp");
  });
});
