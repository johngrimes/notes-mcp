/** @jsxImportSource hono/jsx */
/**
 * The vault picker: lists the remote vaults of the user's Obsidian
 * account and connects the chosen one. A new vault is set up first; only
 * once that worked is the old one stopped and removed, so a failed switch
 * leaves the current vault syncing. The end-to-end encryption password is
 * passed to `ob` and never rendered or logged.
 */
import type { Context, Hono } from "hono";
import {
  setObsidianSignInRequired,
  setUserVault,
  type User,
} from "../db/repository";
import type { ServerEnv } from "../env";
import { audit } from "../log";
import type { ListVaultsResult, RemoteVault } from "../obsidian/types";
import {
  formField,
  postGuard,
  requireFormSession,
  requirePageSession,
  type WebContext,
} from "./context";
import { HiddenFields, TextField } from "./fields";
import { Icon } from "./icons";
import { Alert, ShellPage, renderPage } from "./layout";
import { safeNext } from "./requestSafety";

/** What the vault page shows besides the list. */
interface VaultExtras {
  selectedId?: string;
  e2e?: "required" | "invalid";
  error?: string;
  fieldError?: string;
}

/**
 * @param next - a validated return path
 * @returns the vault page's own path, keeping `next`
 */
function vaultPath(next: string | null): string {
  return next ? `/vault?next=${encodeURIComponent(next)}` : "/vault";
}

/**
 * Where to go when Obsidian says the session ended: sign in again, then
 * back to the vault page.
 *
 * @param next - a validated return path
 * @returns the sign-in URL with a notice
 */
function signInAgainPath(next: string | null): string {
  return `/sign-in?next=${encodeURIComponent(vaultPath(next))}&notice=sign-in-again`;
}

/**
 * One vault as a radio with its region and badges.
 *
 * @param props - the vault, whether it is connected now, and checked
 * @returns the radio label
 */
function VaultOption(props: {
  vault: RemoteVault;
  current: boolean;
  checked: boolean;
}) {
  return (
    <label class="gambol-check">
      <input
        class="gambol-radio"
        type="radio"
        name="vaultId"
        value={props.vault.id}
        checked={props.checked}
        required
      />
      <span>
        <span class="gambol-cluster gambol-gap-sm">
          {props.vault.name}
          {props.vault.shared ? (
            <span class="gambol-badge gambol-badge-solid">Shared</span>
          ) : null}
          {props.current ? (
            <span class="gambol-badge gambol-badge-success">Connected</span>
          ) : null}
        </span>
        <span class="gambol-hint">{`Region: ${props.vault.region}`}</span>
      </span>
    </label>
  );
}

/**
 * The vault page: the list, an empty state, or a failure to list.
 *
 * @param props - the user, CSRF token, return path, list result, extras
 * @returns the document
 */
function VaultPage(props: {
  user: User;
  csrf: string;
  next: string | null;
  list: Exclude<ListVaultsResult, { kind: "sign_in_required" }>;
  extras: VaultExtras;
}) {
  const { user, extras } = props;
  const selected = extras.selectedId ?? user.vaultId;
  let body;
  if (props.list.kind === "error") {
    body = (
      <Alert
        tone="danger"
        title="Couldn’t load your vaults"
        actions={
          <a class="gambol-btn gambol-btn-sm" href={vaultPath(props.next)}>
            <Icon name="refresh-cw" />
            Try again
          </a>
        }
      >
        Obsidian didn’t answer. Try again in a moment.
      </Alert>
    );
  } else if (props.list.vaults.length === 0) {
    body = (
      <section class="gambol-card" aria-labelledby="vaults-title">
        <div class="gambol-card-header">
          <h2 class="gambol-card-title" id="vaults-title">
            Your vaults
          </h2>
        </div>
        <div class="gambol-card-body">
          <div class="gambol-empty">
            <div class="gambol-empty-icon">
              <Icon name="vault" />
            </div>
            <h3 class="gambol-empty-title">
              Your Obsidian account has no synced vaults yet
            </h3>
            <p class="gambol-empty-text">
              In Obsidian, open Settings, then Sync, and create a remote vault.
              Then check again here.
            </p>
            <a class="gambol-btn" href={vaultPath(props.next)}>
              <Icon name="refresh-cw" />
              Check again
            </a>
          </div>
        </div>
      </section>
    );
  } else {
    body = (
      <section class="gambol-card" aria-labelledby="vaults-title">
        <div class="gambol-card-header">
          <h2 class="gambol-card-title" id="vaults-title">
            Your vaults
          </h2>
          <p>The remote vaults in your Obsidian account.</p>
        </div>
        <form method="post" action="/vault">
          <div class="gambol-card-body gambol-stack">
            {extras.error ? <Alert tone="danger">{extras.error}</Alert> : null}
            <HiddenFields values={{ csrf: props.csrf, next: props.next }} />
            <fieldset
              class="gambol-fieldset"
              aria-describedby={extras.fieldError ? "vault-error" : undefined}
            >
              <legend class="gambol-visually-hidden">Vault to connect</legend>
              {props.list.vaults.map((vault) => (
                <VaultOption
                  vault={vault}
                  current={vault.id === user.vaultId}
                  checked={vault.id === selected}
                />
              ))}
            </fieldset>
            {extras.fieldError ? (
              <span class="gambol-error" id="vault-error">
                <Icon name="circle-alert" />
                {extras.fieldError}
              </span>
            ) : null}
            {extras.e2e ? (
              <TextField
                id="e2e-password"
                name="e2ePassword"
                label="Encryption password"
                type="password"
                autocomplete="off"
                hint="This vault uses end-to-end encryption. Enter its encryption password."
                error={
                  extras.e2e === "invalid"
                    ? "That encryption password didn’t work. Check it and try again."
                    : null
                }
                required
                autofocus
              />
            ) : null}
            {user.vaultName ? (
              <p class="gambol-muted">
                <small>
                  {`Switching removes this server’s copy of “${user.vaultName}”. The vault in Obsidian Sync stays as it is.`}
                </small>
              </p>
            ) : null}
          </div>
          <div class="gambol-card-footer">
            <button class="gambol-btn gambol-btn-primary" type="submit">
              Connect vault
            </button>
          </div>
        </form>
      </section>
    );
  }
  return (
    <ShellPage title="Choose a vault" csrf={props.csrf}>
      <div class="gambol-page-header">
        <h1 class="gambol-page-title">Choose a vault</h1>
        <p>
          Pick the Obsidian Sync vault your AI assistants can use. This server
          keeps a copy of it, synced both ways.
        </p>
      </div>
      {body}
    </ShellPage>
  );
}

/**
 * Register the vault picker routes.
 *
 * @param app - the web app
 * @param ctx - the web context
 */
export function vaultRoutes(app: Hono<ServerEnv>, ctx: WebContext): void {
  /** List the vaults and render the page, or send the user to sign in. */
  const respondWithList = async (
    c: Context<ServerEnv>,
    next: string | null,
    extras: VaultExtras,
    status: 200 | 400 | 404 | 502,
  ): Promise<Response> => {
    const user = c.get("user");
    const list = await ctx.obsidian.listRemoteVaults(user.id);
    if (list.kind === "sign_in_required") {
      setObsidianSignInRequired(ctx.db, user.id, true);
      return c.redirect(signInAgainPath(next), 303);
    }
    return c.html(
      renderPage(
        <VaultPage
          user={user}
          csrf={c.get("session").csrfToken}
          next={next}
          list={list}
          extras={extras}
        />,
      ),
      list.kind === "error" ? 502 : status,
    );
  };

  app.get("/vault", requirePageSession(ctx), (c) =>
    respondWithList(c, safeNext(c.req.query("next")), {}, 200),
  );

  app.post("/vault", postGuard(ctx), requireFormSession(ctx), async (c) => {
    const user = c.get("user");
    const vaultId = (await formField(c, "vaultId")).trim();
    const e2ePassword = await formField(c, "e2ePassword");
    const next = safeNext(await formField(c, "next"));
    if (!vaultId) {
      return respondWithList(c, next, { fieldError: "Choose a vault." }, 400);
    }
    if (vaultId === user.vaultId) {
      return c.redirect(next ?? "/account", 303);
    }

    const result = await ctx.obsidian.connectVault(user.id, {
      vaultId,
      e2ePassword: e2ePassword === "" ? undefined : e2ePassword,
    });
    switch (result.kind) {
      case "ok": {
        if (user.vaultDir) {
          await ctx.supervisor.stop(user.id);
          try {
            await ctx.obsidian.disconnectVault(user.id, user.vaultDir);
          } catch {
            // The new vault is set up, so it still takes over; the old
            // copy stays on disk for the administrator to remove.
            console.error(
              JSON.stringify({
                event: "vault_disconnect_failed",
                userId: user.id,
              }),
            );
          }
        }
        setUserVault(ctx.db, user.id, {
          vaultId,
          vaultName: result.vaultName,
          vaultDir: result.vaultDir,
          at: ctx.nowIso(),
        });
        await ctx.supervisor.start(user.id, result.vaultDir);
        audit("vault_connect", { userId: user.id, vaultId });
        return c.redirect(next ?? "/account?notice=vault-connected", 303);
      }
      case "e2e_password_required":
        return respondWithList(
          c,
          next,
          { selectedId: vaultId, e2e: "required" },
          200,
        );
      case "e2e_password_invalid":
        return respondWithList(
          c,
          next,
          { selectedId: vaultId, e2e: "invalid" },
          400,
        );
      case "not_found":
        return respondWithList(
          c,
          next,
          {
            error:
              "That vault isn’t available to your Obsidian account any more. Choose another.",
          },
          404,
        );
      case "sign_in_required":
        setObsidianSignInRequired(ctx.db, user.id, true);
        return c.redirect(signInAgainPath(next), 303);
      case "error":
        return respondWithList(
          c,
          next,
          {
            selectedId: vaultId,
            error: "Couldn’t connect that vault. Try again in a moment.",
          },
          502,
        );
    }
  });
}
