/** @jsxImportSource hono/jsx */
/**
 * The consent page of the authorization server. `/oauth/authorize`
 * stores a pending request and redirects here; the signed-in user sees
 * who is asking and what for, then Allow creates a grant and a
 * single-use code (stored hashed) and Deny reports `access_denied`, both
 * by redirecting to the client's registered redirect URI.
 */
import type { Context, Hono } from "hono";
import {
  SCOPE_READ,
  SCOPE_WRITE,
  formatScope,
  parseScope,
} from "../auth/scopes";
import {
  createOAuthCode,
  createOAuthGrant,
  deleteOAuthAuthorizationRequest,
  getOAuthAuthorizationRequest,
  getOAuthClient,
  type OAuthAuthorizationRequest,
  type OAuthClient,
  type User,
} from "../db/repository";
import type { ServerEnv } from "../env";
import { audit } from "../log";
import {
  AUTHORIZATION_CODE_TTL_SECONDS,
  appendQuery,
  generateSecret,
  hashSecret,
} from "../oauth/secrets";
import {
  formField,
  postGuard,
  requireFormSession,
  requirePageSession,
  type WebContext,
} from "./context";
import { HiddenFields } from "./fields";
import { Icon } from "./icons";
import { Alert, AuthPage, renderErrorPage, renderPage } from "./layout";

/**
 * @param uri - a redirect URI
 * @returns its host, as the user would recognise it
 */
function hostOf(uri: string): string {
  try {
    return new URL(uri).host;
  } catch {
    return uri;
  }
}

/**
 * The consent page.
 *
 * @param props - the request, its client, the user and the CSRF token
 * @returns the document
 */
function ConsentPage(props: {
  request: OAuthAuthorizationRequest;
  client: OAuthClient;
  user: User;
  csrf: string;
}) {
  const { client, request, user } = props;
  const wantsWrite = parseScope(request.scope).has(SCOPE_WRITE);
  const initial = client.clientName.trim().charAt(0).toUpperCase() || "?";
  return (
    <AuthPage title={`Allow ${client.clientName}?`}>
      <article
        class="gambol-card gambol-consent"
        aria-labelledby="consent-title"
      >
        <div class="gambol-card-body">
          <div class="gambol-consent-app">
            <span class="gambol-avatar gambol-avatar-lg" aria-hidden="true">
              {initial}
            </span>
            <div>
              <h1 id="consent-title">
                {`${client.clientName} wants to use your notes`}
              </h1>
              <span class="gambol-muted">
                <small>{`Signed in as ${user.email}`}</small>
              </span>
            </div>
          </div>
          <Alert tone="warning" role={null}>
            {`The app chose the name “${client.clientName}” itself. Allow it only if you just asked it to connect. It will return you to `}
            <strong>{hostOf(request.redirectUri)}</strong>.
          </Alert>
          <form class="gambol-stack" method="post" action="/authorize">
            <HiddenFields values={{ csrf: props.csrf, request: request.id }} />
            <ul class="gambol-consent-list">
              <li>
                <Icon name="check" />
                <span>
                  {user.vaultName
                    ? `Read and search your notes in “${user.vaultName}”`
                    : "Read and search your notes"}
                </span>
              </li>
            </ul>
            {wantsWrite ? (
              <label class="gambol-check">
                <input
                  class="gambol-switch"
                  type="checkbox"
                  role="switch"
                  name="write"
                  value="on"
                  checked
                />
                <span>
                  Create and edit notes
                  <span class="gambol-hint">
                    It can add notes and change existing ones. It can never
                    delete or rename anything.
                  </span>
                </span>
              </label>
            ) : null}
            <div class="gambol-consent-actions">
              <button
                class="gambol-btn"
                type="submit"
                name="decision"
                value="deny"
              >
                Deny
              </button>
              <button
                class="gambol-btn gambol-btn-primary"
                type="submit"
                name="decision"
                value="allow"
              >
                Allow
              </button>
            </div>
          </form>
        </div>
      </article>
    </AuthPage>
  );
}

/**
 * @param c - Hono context
 * @returns the page for a missing, expired or already answered request
 */
function expired(c: Context): Response {
  return c.html(
    renderErrorPage(
      "Connection request expired",
      "This connection request has expired. Go back to your app and connect again.",
    ),
    400,
  );
}

/**
 * Register the consent routes.
 *
 * @param app - the web app
 * @param ctx - the web context
 */
export function consentRoutes(app: Hono<ServerEnv>, ctx: WebContext): void {
  /** A pending request that is still live, with its client. */
  const liveRequest = (id: string) => {
    const request = id ? getOAuthAuthorizationRequest(ctx.db, id) : null;
    if (!request || request.expiresAt <= ctx.nowIso()) return null;
    const client = getOAuthClient(ctx.db, request.clientId);
    return client ? { request, client } : null;
  };

  app.get("/authorize", requirePageSession(ctx), (c) => {
    const user = c.get("user");
    const id = c.req.query("request") ?? "";
    const live = liveRequest(id);
    if (!live) return expired(c);
    if (!user.vaultDir) {
      const back = `/authorize?request=${encodeURIComponent(id)}`;
      return c.redirect(`/vault?next=${encodeURIComponent(back)}`, 303);
    }
    return c.html(
      renderPage(
        <ConsentPage
          request={live.request}
          client={live.client}
          user={user}
          csrf={c.get("session").csrfToken}
        />,
      ),
    );
  });

  app.post("/authorize", postGuard(ctx), requireFormSession(ctx), async (c) => {
    const user = c.get("user");
    const id = await formField(c, "request");
    const decision = await formField(c, "decision");
    const live = liveRequest(id);
    if (!live) return expired(c);
    if (decision !== "allow" && decision !== "deny") {
      return c.html(
        renderErrorPage(
          "Choose Allow or Deny",
          "The answer to this connection request was missing. Go back and choose Allow or Deny.",
        ),
        400,
      );
    }
    if (!user.vaultDir) {
      const back = `/authorize?request=${encodeURIComponent(id)}`;
      return c.redirect(`/vault?next=${encodeURIComponent(back)}`, 303);
    }
    if (!deleteOAuthAuthorizationRequest(ctx.db, id)) return expired(c);

    const { request, client } = live;
    const iss = ctx.config.publicOrigin;
    if (decision === "deny") {
      audit("consent", {
        userId: user.id,
        clientId: client.clientId,
        outcome: "denied",
      });
      return c.redirect(
        appendQuery(request.redirectUri, {
          error: "access_denied",
          state: request.state,
          iss,
        }),
        303,
      );
    }

    const writeAllowed =
      parseScope(request.scope).has(SCOPE_WRITE) &&
      (await formField(c, "write")) === "on";
    const scope = formatScope(
      writeAllowed ? [SCOPE_READ, SCOPE_WRITE] : [SCOPE_READ],
    );
    const grant = createOAuthGrant(ctx.db, {
      id: crypto.randomUUID(),
      userId: user.id,
      clientId: client.clientId,
      scope,
      createdAt: ctx.nowIso(),
    });
    const code = generateSecret();
    createOAuthCode(ctx.db, {
      codeHash: hashSecret(code),
      grantId: grant.id,
      redirectUri: request.redirectUri,
      codeChallenge: request.codeChallenge,
      resource: request.resource,
      expiresAt: new Date(
        ctx.now() + AUTHORIZATION_CODE_TTL_SECONDS * 1000,
      ).toISOString(),
    });
    audit("consent", {
      userId: user.id,
      clientId: client.clientId,
      scope,
      outcome: "allowed",
    });
    return c.redirect(
      appendQuery(request.redirectUri, { code, state: request.state, iss }),
      303,
    );
  });
}
