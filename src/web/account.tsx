/** @jsxImportSource hono/jsx */
/**
 * The account page (the vault and its sync, connected apps, account
 * deletion), revoking a connected app, and deleting the account.
 */
import type { Hono } from "hono";
import { SCOPE_WRITE, parseScope } from "../auth/scopes";
import {
  deleteOAuthGrantForUser,
  deleteUser,
  listOAuthGrantsForUser,
  type OAuthGrantWithClient,
  type User,
} from "../db/repository";
import type { ServerEnv } from "../env";
import { audit } from "../log";
import type { SyncSnapshot, SyncState } from "../obsidian/types";
import {
  postGuard,
  requireFormSession,
  requirePageSession,
  type WebContext,
} from "./context";
import { formatBytes } from "../obsidian/usage";
import { formatDate } from "./format";
import { HiddenFields } from "./fields";
import { Icon } from "./icons";
import {
  Alert,
  AuthBrand,
  AuthPage,
  ShellPage,
  renderPage,
  type AlertTone,
} from "./layout";
import { clearSessionCookie } from "./session";

/** How each sync state reads: the live-status dot's state and words. */
const SYNC_STATES: Record<
  SyncState,
  { dot: "running" | "polling" | "idle" | "ok" | "error"; words: string }
> = {
  running: { dot: "running", words: "Syncing" },
  restarting: { dot: "polling", words: "Reconnecting" },
  sign_in_required: { dot: "error", words: "Sign-in needed" },
  over_quota: { dot: "error", words: "Over quota" },
  stopped: { dot: "idle", words: "Stopped" },
  not_connected: { dot: "idle", words: "Not syncing" },
};

/** Notices the account page shows after an action. */
const NOTICES: Record<string, { tone: AlertTone; text: string }> = {
  "vault-connected": {
    tone: "success",
    text: "Vault connected. The first sync can take a few minutes.",
  },
  revoked: {
    tone: "success",
    text: "App disconnected. It can no longer use your notes.",
  },
  "not-found": {
    tone: "info",
    text: "That app was already disconnected.",
  },
};

/**
 * @param uris - a client's redirect URIs
 * @returns their distinct hosts, comma-separated
 */
function hostsOf(uris: string[]): string {
  const hosts = new Set<string>();
  for (const uri of uris) {
    try {
      hosts.add(new URL(uri).host);
    } catch {
      // A registered URI always parses; skip anything that doesn't.
    }
  }
  return [...hosts].join(", ");
}

/**
 * The vault card: name, sync state, disk use and connected date.
 *
 * @param props - the user and their sync snapshot
 * @returns the card
 */
function VaultCard(props: { user: User; sync: SyncSnapshot }) {
  const { user, sync } = props;
  const state = SYNC_STATES[sync.state];
  return (
    <section class="gambol-card" aria-labelledby="vault-title">
      <div class="gambol-card-header">
        <h2 class="gambol-card-title" id="vault-title">
          Vault
        </h2>
      </div>
      <div class="gambol-card-body">
        <dl class="gambol-kv">
          <dt>Name</dt>
          <dd>{user.vaultName}</dd>
          <dt>Sync</dt>
          <dd>
            <span class="gambol-stack gambol-gap-sm">
              <span class="gambol-row">
                <span class="gambol-live-dot" data-state={state.dot}></span>
                {state.words}
              </span>
              {sync.message ? (
                <span class="gambol-muted">
                  <small>{sync.message}</small>
                </span>
              ) : null}
            </span>
          </dd>
          <dt>Disk use</dt>
          <dd>
            {sync.usageBytes === null ? (
              "Not measured yet"
            ) : (
              <span class="gambol-stack gambol-gap-sm">
                <span>{`${formatBytes(sync.usageBytes)} of ${formatBytes(sync.quotaBytes)}`}</span>
                <progress
                  class="gambol-progress"
                  max={sync.quotaBytes}
                  value={Math.min(sync.usageBytes, sync.quotaBytes)}
                  aria-label="Disk use"
                >
                  {`${Math.round((sync.usageBytes / sync.quotaBytes) * 100)}%`}
                </progress>
              </span>
            )}
          </dd>
          <dt>Connected</dt>
          <dd>
            {user.vaultConnectedAt ? formatDate(user.vaultConnectedAt) : "–"}
          </dd>
        </dl>
      </div>
      <div class="gambol-card-footer">
        <a class="gambol-btn" href="/vault">
          <Icon name="vault" />
          Choose a different vault
        </a>
      </div>
    </section>
  );
}

/**
 * One connected app with its access, use and a Revoke button.
 *
 * @param props - the grant and the CSRF token
 * @returns the list row
 */
function GrantRow(props: { grant: OAuthGrantWithClient; csrf: string }) {
  const { grant } = props;
  const write = parseScope(grant.scope).has(SCOPE_WRITE);
  const hosts = hostsOf(grant.redirectUris);
  const lastUsed = grant.lastUsedAt
    ? `Last used ${formatDate(grant.lastUsedAt)}`
    : "Never used";
  return (
    <li class="gambol-list-item">
      <span class="gambol-list-lead">
        <Icon name="plug" />
      </span>
      <div class="gambol-list-body">
        <span class="gambol-list-title">{grant.clientName}</span>
        <span class="gambol-list-meta">
          {write ? (
            <span class="gambol-badge gambol-badge-accent">Read and write</span>
          ) : (
            <span class="gambol-badge">Read</span>
          )}
          {[hosts, `Connected ${formatDate(grant.createdAt)}`, lastUsed]
            .filter(Boolean)
            .join(" · ")}
        </span>
      </div>
      <div class="gambol-list-actions">
        <form
          class="notes-inline-form"
          method="post"
          action={`/account/connections/${encodeURIComponent(grant.id)}/revoke`}
        >
          <HiddenFields values={{ csrf: props.csrf }} />
          <button
            class="gambol-btn gambol-btn-danger-quiet gambol-btn-sm"
            type="submit"
            aria-label={`Revoke ${grant.clientName}`}
          >
            Revoke
          </button>
        </form>
      </div>
    </li>
  );
}

/**
 * The account page.
 *
 * @param props - user, sync snapshot, grants, server URL, CSRF, notice
 * @returns the document
 */
function AccountPage(props: {
  user: User;
  sync: SyncSnapshot;
  grants: OAuthGrantWithClient[];
  mcpUrl: string;
  csrf: string;
  notice: string | undefined;
}) {
  const { user, sync } = props;
  const notice =
    props.notice && Object.hasOwn(NOTICES, props.notice)
      ? NOTICES[props.notice]
      : undefined;
  const signInNeeded =
    user.obsidianSignInRequired || sync.state === "sign_in_required";
  return (
    <ShellPage title="Your account" csrf={props.csrf}>
      <div class="gambol-page-header">
        <h1 class="gambol-page-title">Your account</h1>
        <p>{`Signed in as ${user.email}`}</p>
      </div>
      {notice ? <Alert tone={notice.tone}>{notice.text}</Alert> : null}
      {signInNeeded ? (
        <Alert
          tone="warning"
          title="Sign in to Obsidian again"
          actions={
            <a
              class="gambol-btn gambol-btn-sm"
              href={`/sign-in?next=${encodeURIComponent("/account")}`}
            >
              Sign in again
            </a>
          }
        >
          Obsidian ended this server’s session, so your vault isn’t syncing.
        </Alert>
      ) : null}
      <VaultCard user={user} sync={sync} />
      <section class="gambol-card" aria-labelledby="apps-title">
        <div class="gambol-card-header">
          <h2 class="gambol-card-title" id="apps-title">
            Connected apps
          </h2>
          <p>AI apps you’ve allowed to use your notes.</p>
        </div>
        <div class="gambol-card-body gambol-stack">
          <div class="gambol-field">
            <label class="gambol-label" for="mcp-url">
              Server URL
            </label>
            <input
              class="gambol-input"
              id="mcp-url"
              type="url"
              value={props.mcpUrl}
              readonly
              aria-describedby="mcp-url-hint"
            />
            <span class="gambol-hint" id="mcp-url-hint">
              Add this URL as a custom connector in Claude or another AI app.
            </span>
          </div>
          {props.grants.length === 0 ? (
            <div class="gambol-empty">
              <div class="gambol-empty-icon">
                <Icon name="plug" />
              </div>
              <h3 class="gambol-empty-title">No apps connected yet</h3>
              <p class="gambol-empty-text">
                In Claude, add the server URL above as a custom connector, then
                allow it here when it asks.
              </p>
            </div>
          ) : (
            <ul class="gambol-list" aria-label="Connected apps">
              {props.grants.map((grant) => (
                <GrantRow grant={grant} csrf={props.csrf} />
              ))}
            </ul>
          )}
        </div>
      </section>
      <section class="gambol-card" aria-labelledby="delete-title">
        <div class="gambol-card-header">
          <h2 class="gambol-card-title" id="delete-title">
            Delete account
          </h2>
        </div>
        <div class="gambol-card-body">
          <p>
            Remove your account and this server’s copy of your vault. Your vault
            in Obsidian Sync stays as it is.
          </p>
        </div>
        <div class="gambol-card-footer">
          <a class="gambol-btn gambol-btn-danger-quiet" href="/account/delete">
            <Icon name="trash-2" />
            Delete account…
          </a>
        </div>
      </section>
    </ShellPage>
  );
}

/**
 * The confirmation page for deleting the account.
 *
 * @param props - the user and the CSRF token
 * @returns the document
 */
function DeletePage(props: { user: User; csrf: string }) {
  const vault = props.user.vaultName
    ? `“${props.user.vaultName}”`
    : "your vault";
  return (
    <ShellPage title="Delete your account?" csrf={props.csrf}>
      <div class="gambol-page-header">
        <h1 class="gambol-page-title">Delete your account?</h1>
      </div>
      <section class="gambol-card" aria-labelledby="delete-title">
        <div class="gambol-card-header">
          <h2 class="gambol-card-title" id="delete-title">
            What deleting does
          </h2>
        </div>
        <div class="gambol-card-body gambol-stack">
          <ul>
            <li>{`Stops syncing ${vault} to this server.`}</li>
            <li>
              Deletes this server’s copy of it. The vault in Obsidian Sync is
              untouched.
            </li>
            <li>
              Signs this server out of your Obsidian account and disconnects
              every app you’ve allowed.
            </li>
          </ul>
          <Alert tone="warning" role={null}>
            You can’t undo this.
          </Alert>
        </div>
        <div class="gambol-card-footer">
          <a class="gambol-btn" href="/account">
            Cancel
          </a>
          <form
            class="notes-inline-form"
            method="post"
            action="/account/delete"
          >
            <HiddenFields values={{ csrf: props.csrf }} />
            <button class="gambol-btn gambol-btn-danger" type="submit">
              <Icon name="trash-2" />
              Delete account
            </button>
          </form>
        </div>
      </section>
    </ShellPage>
  );
}

/**
 * The page shown once the account is gone.
 *
 * @returns the document
 */
function DeletedPage() {
  return (
    <AuthPage title="Account deleted">
      <AuthBrand />
      <div class="gambol-card">
        <div class="gambol-card-body gambol-stack">
          <Alert tone="success" title="Your account has been deleted">
            This server no longer holds your notes or your Obsidian session. The
            vault in Obsidian Sync is untouched.
          </Alert>
          <a class="gambol-btn gambol-btn-block" href="/sign-in">
            Sign in
          </a>
        </div>
      </div>
    </AuthPage>
  );
}

/**
 * Register the account routes.
 *
 * @param app - the web app
 * @param ctx - the web context
 */
export function accountRoutes(app: Hono<ServerEnv>, ctx: WebContext): void {
  app.get("/account", requirePageSession(ctx), (c) => {
    const user = c.get("user");
    if (!user.vaultDir) return c.redirect("/vault", 303);
    return c.html(
      renderPage(
        <AccountPage
          user={user}
          sync={ctx.supervisor.snapshot(user.id)}
          grants={listOAuthGrantsForUser(ctx.db, user.id)}
          mcpUrl={ctx.config.mcpResource}
          csrf={c.get("session").csrfToken}
          notice={c.req.query("notice")}
        />,
      ),
    );
  });

  app.post(
    "/account/connections/:id/revoke",
    postGuard(ctx),
    requireFormSession(ctx),
    (c) => {
      const user = c.get("user");
      const grantId = c.req.param("id");
      const revoked = deleteOAuthGrantForUser(ctx.db, grantId, user.id);
      audit("grant_revoke", {
        userId: user.id,
        grantId,
        outcome: revoked ? "ok" : "not_found",
      });
      return c.redirect(
        `/account?notice=${revoked ? "revoked" : "not-found"}`,
        303,
      );
    },
  );

  app.get("/account/delete", requirePageSession(ctx), (c) =>
    c.html(
      renderPage(
        <DeletePage user={c.get("user")} csrf={c.get("session").csrfToken} />,
      ),
    ),
  );

  app.post(
    "/account/delete",
    postGuard(ctx),
    requireFormSession(ctx),
    async (c) => {
      const user = c.get("user");
      await ctx.supervisor.stop(user.id);
      await ctx.obsidian.deleteUserData(user.id);
      deleteUser(ctx.db, user.id);
      clearSessionCookie(c, ctx.config);
      audit("account_delete", { userId: user.id });
      return c.html(renderPage(<DeletedPage />));
    },
  );
}
