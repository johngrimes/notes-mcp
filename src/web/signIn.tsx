/** @jsxImportSource hono/jsx */
/**
 * Sign-in with an Obsidian account: email, password and an optional
 * two-factor code checked by `ob login`, with a second step for the code
 * when Obsidian asks for one; and sign-out. Only allowlisted emails reach
 * `ob`. The password is held in memory between the two steps (see
 * pendingLogins.ts) and is never rendered, stored or logged.
 */
import type { Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { recordSignIn, getUserByEmail } from "../db/repository";
import type { ServerEnv } from "../env";
import { audit } from "../log";
import { clientAddress, createRateLimiter } from "../security/rateLimit";
import {
  formField,
  postGuard,
  requireFormSession,
  type WebContext,
} from "./context";
import { HiddenFields, TextField } from "./fields";
import {
  Alert,
  AuthBrand,
  AuthPage,
  renderPage,
  type AlertTone,
} from "./layout";
import {
  PENDING_LOGIN_TTL_MS,
  createPendingLogins,
  type PendingLogins,
} from "./pendingLogins";
import { safeNext } from "./requestSafety";
import { endSession, secureCookies, startSession } from "./session";

/** Name of the cookie holding a pending two-factor sign-in's id. */
export const PENDING_COOKIE = "notes_mcp_pending";

/** The pending cookie is sent only to the sign-in pages. */
const PENDING_COOKIE_PATH = "/sign-in";

const MESSAGES = {
  notAllowed:
    "This Obsidian account can’t use this server. Ask the administrator to add it.",
  invalidCredentials:
    "Obsidian didn’t accept that email and password. Check them and try again.",
  firstFormCode:
    "That two-factor code didn’t work. Enter the current code from your authenticator app.",
  unreachable: "Couldn’t reach Obsidian. Try again in a moment.",
  rateLimited: "Too many sign-in attempts. Wait a minute and try again.",
  wrongCode:
    "That code didn’t work. Check your authenticator app and enter the current code.",
  tooManyCodes: "Too many wrong codes. Sign in again.",
  codeFormat: "Enter the code from your authenticator app, digits only.",
} as const;

const NOTICES: Record<string, { tone: AlertTone; text: string }> = {
  "signed-out": { tone: "success", text: "You’re signed out." },
  "sign-in-again": {
    tone: "warning",
    text: "Your Obsidian session has ended. Sign in again to carry on.",
  },
  "sign-in-expired": {
    tone: "warning",
    text: "That sign-in took too long. Sign in again.",
  },
};

/** What the sign-in form shows. */
interface SignInView {
  email: string;
  next: string | null;
  notice?: string | null;
  error?: string | null;
  errors?: { email?: string; password?: string; code?: string };
}

/**
 * The sign-in page.
 *
 * @param props - the form's state
 * @returns the document
 */
function SignInPage(props: SignInView) {
  const notice =
    props.notice && Object.hasOwn(NOTICES, props.notice)
      ? NOTICES[props.notice]
      : undefined;
  const errors = props.errors ?? {};
  return (
    <AuthPage title="Sign in">
      <AuthBrand />
      <div class="gambol-card">
        <div class="gambol-card-body">
          {notice ? <Alert tone={notice.tone}>{notice.text}</Alert> : null}
          {props.error ? <Alert tone="danger">{props.error}</Alert> : null}
          <form class="gambol-stack" method="post" action="/sign-in">
            <HiddenFields values={{ next: props.next }} />
            <TextField
              id="email"
              name="email"
              label="Email"
              type="email"
              value={props.email}
              autocomplete="username"
              required
              error={errors.email}
            />
            <TextField
              id="password"
              name="password"
              label="Password"
              type="password"
              autocomplete="current-password"
              required
              error={errors.password}
            />
            <TextField
              id="code"
              name="code"
              label="Two-factor code"
              type="text"
              inputmode="numeric"
              autocomplete="one-time-code"
              hint="Only if your Obsidian account uses two-factor authentication."
              error={errors.code}
            />
            <button
              class="gambol-btn gambol-btn-primary gambol-btn-lg gambol-btn-block"
              type="submit"
            >
              Sign in with Obsidian
            </button>
          </form>
          <p class="gambol-muted">
            <small>
              Your password goes straight to Obsidian to check it. It isn’t
              stored on this server.
            </small>
          </p>
        </div>
      </div>
    </AuthPage>
  );
}

/**
 * The two-factor code page.
 *
 * @param props - where to go next and any error
 * @returns the document
 */
function CodePage(props: {
  next: string | null;
  error?: string | null;
  codeError?: string | null;
}) {
  return (
    <AuthPage title="Two-factor code">
      <AuthBrand />
      <div class="gambol-card">
        <div class="gambol-card-body">
          <h2>Enter your two-factor code</h2>
          <p>Your Obsidian account uses two-factor authentication.</p>
          {props.error ? <Alert tone="danger">{props.error}</Alert> : null}
          <form class="gambol-stack" method="post" action="/sign-in/code">
            <HiddenFields values={{ next: props.next }} />
            <TextField
              id="code"
              name="code"
              label="Two-factor code"
              type="text"
              inputmode="numeric"
              autocomplete="one-time-code"
              hint="The code from your authenticator app."
              required
              autofocus
              error={props.codeError}
            />
            <button
              class="gambol-btn gambol-btn-primary gambol-btn-lg gambol-btn-block"
              type="submit"
            >
              Verify code
            </button>
          </form>
          <a
            href={
              props.next
                ? `/sign-in?next=${encodeURIComponent(props.next)}`
                : "/sign-in"
            }
          >
            Start again
          </a>
        </div>
      </div>
    </AuthPage>
  );
}

/**
 * @param raw - a submitted code
 * @returns the code without spaces, or null when it isn't 6 to 8 digits
 */
function normaliseCode(raw: string): string | null {
  const code = raw.replace(/\s+/g, "");
  return /^[0-9]{6,8}$/.test(code) ? code : null;
}

/**
 * Rate limits for one sign-in step: 10 a minute (burst 5) per client
 * address and 5 a minute (burst 5) per email. The password and code
 * steps each have their own, so five wrong codes stay reachable.
 *
 * @param ctx - the web context
 * @returns a function taking one attempt, giving the seconds to wait or
 *   null when allowed
 */
function createAttemptLimit(
  ctx: WebContext,
): (c: Context, email: string) => number | null {
  const byAddress = createRateLimiter({ perMinute: 10, burst: 5 }, ctx.now);
  const byEmail = createRateLimiter({ perMinute: 5, burst: 5 }, ctx.now);
  return (c, email) =>
    byAddress.take(clientAddress(c, ctx.config.trustProxy)) ??
    (email ? byEmail.take(email) : null);
}

/**
 * Register the sign-in and sign-out routes.
 *
 * @param app - the web app
 * @param ctx - the web context
 */
export function signInRoutes(app: Hono<ServerEnv>, ctx: WebContext): void {
  const pending: PendingLogins = createPendingLogins(ctx.now);
  const signInLimit = createAttemptLimit(ctx);
  const codeLimit = createAttemptLimit(ctx);

  const tooMany = (c: Context, view: SignInView, wait: number) => {
    c.header("Retry-After", String(wait));
    return c.html(
      renderPage(<SignInPage {...view} error={MESSAGES.rateLimited} />),
      429,
    );
  };

  const clearPending = (c: Context) => {
    const id = getCookie(c, PENDING_COOKIE);
    if (!id) return;
    pending.remove(id);
    deleteCookie(c, PENDING_COOKIE, {
      path: PENDING_COOKIE_PATH,
      secure: secureCookies(ctx.config),
    });
  };

  const auditFailure = (email: string, outcome: string) =>
    audit("sign_in", { userId: getUserByEmail(ctx.db, email)?.id, outcome });

  /**
   * Finish a sign-in Obsidian accepted: record the user, make the login
   * their Obsidian session (restarting sync around it), start a session.
   */
  const completeSignIn = async (
    c: Context,
    email: string,
    handle: string,
    next: string | null,
  ): Promise<Response> => {
    const { user } = recordSignIn(ctx.db, {
      email,
      newId: crypto.randomUUID(),
      at: ctx.nowIso(),
    });
    try {
      if (user.vaultDir) {
        await ctx.supervisor.stop(user.id);
        try {
          await ctx.obsidian.adoptLogin(handle, user.id);
        } finally {
          await ctx.supervisor.start(user.id, user.vaultDir);
        }
      } else {
        await ctx.obsidian.adoptLogin(handle, user.id);
      }
    } catch {
      await ctx.obsidian.discardLogin(handle).catch(() => {});
      audit("sign_in", { userId: user.id, outcome: "error" });
      return c.html(
        renderPage(
          <SignInPage email={email} next={next} error={MESSAGES.unreachable} />,
        ),
        502,
      );
    }
    startSession(c, ctx, user.id);
    audit("sign_in", { userId: user.id, outcome: "ok" });
    if (!user.vaultDir) {
      return c.redirect(
        next ? `/vault?next=${encodeURIComponent(next)}` : "/vault",
        303,
      );
    }
    return c.redirect(next ?? "/account", 303);
  };

  app.get("/sign-in", (c) =>
    c.html(
      renderPage(
        <SignInPage
          email=""
          next={safeNext(c.req.query("next"))}
          notice={c.req.query("notice")}
        />,
      ),
    ),
  );

  app.post("/sign-in", postGuard(ctx), async (c) => {
    const email = (await formField(c, "email")).trim().toLowerCase();
    const password = await formField(c, "password");
    const rawCode = (await formField(c, "code")).trim();
    const next = safeNext(await formField(c, "next"));
    const view: SignInView = { email, next };

    const wait = signInLimit(c, email);
    if (wait !== null) return tooMany(c, view, wait);

    const errors: NonNullable<SignInView["errors"]> = {};
    if (!email) errors.email = "Enter your email.";
    else if (email.length > 254 || !email.includes("@")) {
      errors.email = "Enter an email address like name@example.com.";
    }
    if (!password) errors.password = "Enter your password.";
    else if (password.length > 1024)
      errors.password = "That password is too long.";
    const code = rawCode ? normaliseCode(rawCode) : null;
    if (rawCode && !code) errors.code = MESSAGES.codeFormat;
    if (Object.keys(errors).length > 0) {
      return c.html(renderPage(<SignInPage {...view} errors={errors} />), 400);
    }

    if (!ctx.config.allowedEmails.has(email)) {
      audit("sign_in", { outcome: "not_allowed" });
      return c.html(
        renderPage(<SignInPage {...view} error={MESSAGES.notAllowed} />),
        403,
      );
    }

    clearPending(c);
    const result = await ctx.obsidian.login({
      email,
      password,
      mfaCode: code ?? undefined,
    });
    switch (result.kind) {
      case "ok":
        return completeSignIn(c, email, result.handle, next);
      case "mfa_required": {
        const id = pending.create(email, password);
        setCookie(c, PENDING_COOKIE, id, {
          httpOnly: true,
          sameSite: "Lax",
          path: PENDING_COOKIE_PATH,
          maxAge: PENDING_LOGIN_TTL_MS / 1000,
          secure: secureCookies(ctx.config),
        });
        auditFailure(email, "mfa_required");
        return c.redirect(
          next
            ? `/sign-in/code?next=${encodeURIComponent(next)}`
            : "/sign-in/code",
          303,
        );
      }
      case "mfa_invalid":
        auditFailure(email, result.kind);
        return c.html(
          renderPage(
            <SignInPage {...view} errors={{ code: MESSAGES.firstFormCode }} />,
          ),
          401,
        );
      case "invalid_credentials":
        auditFailure(email, result.kind);
        return c.html(
          renderPage(
            <SignInPage {...view} error={MESSAGES.invalidCredentials} />,
          ),
          401,
        );
      case "error":
        auditFailure(email, result.kind);
        return c.html(
          renderPage(<SignInPage {...view} error={MESSAGES.unreachable} />),
          502,
        );
    }
  });

  app.get("/sign-in/code", (c) => {
    const next = safeNext(c.req.query("next"));
    const id = getCookie(c, PENDING_COOKIE);
    if (!id || !pending.get(id)) {
      return c.redirect(
        next ? `/sign-in?next=${encodeURIComponent(next)}` : "/sign-in",
        303,
      );
    }
    return c.html(renderPage(<CodePage next={next} />));
  });

  app.post("/sign-in/code", postGuard(ctx), async (c) => {
    const next = safeNext(await formField(c, "next"));
    const id = getCookie(c, PENDING_COOKIE);
    const login = id ? pending.get(id) : null;

    const wait = codeLimit(c, login?.email ?? "");
    if (wait !== null) {
      c.header("Retry-After", String(wait));
      return c.html(
        renderPage(<CodePage next={next} error={MESSAGES.rateLimited} />),
        429,
      );
    }

    if (!id || !login) {
      const query = new URLSearchParams();
      if (next) query.set("next", next);
      query.set("notice", "sign-in-expired");
      return c.redirect(`/sign-in?${query.toString()}`, 303);
    }

    const code = normaliseCode(await formField(c, "code"));
    if (!code) {
      return c.html(
        renderPage(<CodePage next={next} codeError={MESSAGES.codeFormat} />),
        400,
      );
    }

    const result = await ctx.obsidian.login({
      email: login.email,
      password: login.password,
      mfaCode: code,
    });
    const view: SignInView = { email: login.email, next };
    switch (result.kind) {
      case "ok":
        clearPending(c);
        return completeSignIn(c, login.email, result.handle, next);
      case "mfa_required":
      case "mfa_invalid":
        auditFailure(login.email, "mfa_invalid");
        if (pending.recordFailure(id)) {
          return c.html(
            renderPage(<CodePage next={next} codeError={MESSAGES.wrongCode} />),
            401,
          );
        }
        clearPending(c);
        return c.html(
          renderPage(<SignInPage {...view} error={MESSAGES.tooManyCodes} />),
          401,
        );
      case "invalid_credentials":
        auditFailure(login.email, result.kind);
        clearPending(c);
        return c.html(
          renderPage(
            <SignInPage {...view} error={MESSAGES.invalidCredentials} />,
          ),
          401,
        );
      case "error":
        auditFailure(login.email, result.kind);
        return c.html(
          renderPage(<CodePage next={next} error={MESSAGES.unreachable} />),
          502,
        );
    }
  });

  app.post("/sign-out", postGuard(ctx), requireFormSession(ctx), (c) => {
    endSession(c, ctx);
    audit("sign_out", { userId: c.get("user").id });
    return c.redirect("/sign-in?notice=signed-out", 303);
  });
}
