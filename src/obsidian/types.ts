/**
 * Contracts between the Obsidian Sync layer (`obsidian/`) and its callers
 * (the web pages, the MCP endpoint and server startup). The `ob` CLI
 * (obsidian-headless) does the talking to Obsidian; these types describe
 * what notes-mcp needs from it, so callers can be tested with fakes.
 */

/** A remote vault the signed-in Obsidian account can sync. */
export interface RemoteVault {
  id: string;
  name: string;
  region: string;
  /** Whether the vault is shared with the account rather than owned. */
  shared: boolean;
}

/** Outcome of checking Obsidian credentials with `ob login`. */
export type LoginResult =
  /** Credentials accepted; `handle` names the scratch session to adopt. */
  | { kind: "ok"; handle: string }
  /** The account has two-factor authentication and no code was given. */
  | { kind: "mfa_required" }
  /** The two-factor code was wrong or expired. */
  | { kind: "mfa_invalid" }
  /** Obsidian refused the email and password. */
  | { kind: "invalid_credentials" }
  /** Anything else (network, Obsidian down, `ob` missing). */
  | { kind: "error"; message: string };

/** Outcome of listing a user's remote vaults. */
export type ListVaultsResult =
  | { kind: "ok"; vaults: RemoteVault[] }
  | { kind: "sign_in_required" }
  | { kind: "error"; message: string };

/** Outcome of connecting (setting up sync for) a remote vault. */
export type ConnectVaultResult =
  /** Set up and configured; `vaultDir` is the new local directory name. */
  | { kind: "ok"; vaultDir: string; vaultName: string }
  /** The vault is end-to-end encrypted and no password was given. */
  | { kind: "e2e_password_required" }
  /** The end-to-end encryption password was wrong. */
  | { kind: "e2e_password_invalid" }
  | { kind: "not_found" }
  | { kind: "sign_in_required" }
  | { kind: "error"; message: string };

/** What notes-mcp asks of Obsidian, through the `ob` CLI. */
export interface ObsidianService {
  /**
   * Check credentials with `ob login` in a fresh scratch config directory
   * (the password goes to `ob` on stdin, never argv, disk or logs).
   *
   * @param input - email, password and optional two-factor code
   * @returns the outcome; on "ok", a handle to adopt or discard
   */
  login(input: {
    email: string;
    password: string;
    mfaCode?: string;
  }): Promise<LoginResult>;
  /**
   * Make a successful scratch login the user's Obsidian session: sign out
   * and replace any previous session in the user's config directory, then
   * remove the scratch directory.
   *
   * @param handle - from a successful {@link login}
   * @param userId - the user it belongs to
   */
  adoptLogin(handle: string, userId: string): Promise<void>;
  /**
   * Remove a scratch login that will not be adopted.
   *
   * @param handle - from a successful {@link login}
   */
  discardLogin(handle: string): Promise<void>;
  /**
   * List the remote vaults of the user's Obsidian account.
   *
   * @param userId - user id
   */
  listRemoteVaults(userId: string): Promise<ListVaultsResult>;
  /**
   * Set up sync for a remote vault into a new, empty local directory and
   * configure it (notes, images and PDFs; no settings; device name).
   * Nothing is changed for the user's current vault; on failure the new
   * directory is removed.
   *
   * @param userId - user id
   * @param input - vault id and, for end-to-end encrypted vaults, the
   *   encryption password (piped to `ob`, then discarded)
   */
  connectVault(
    userId: string,
    input: { vaultId: string; e2ePassword?: string },
  ): Promise<ConnectVaultResult>;
  /**
   * Unlink a local vault from sync (`ob sync-unlink`) and delete its
   * directory. Sync for it must already be stopped.
   *
   * @param userId - user id
   * @param vaultDir - the local directory name
   */
  disconnectVault(userId: string, vaultDir: string): Promise<void>;
  /**
   * Sign the user's Obsidian session out (`ob logout`) and delete the
   * user's whole directory: every vault copy and all `ob` state. Sync
   * must already be stopped.
   *
   * @param userId - user id
   */
  deleteUserData(userId: string): Promise<void>;
}

/** Where a user's sync stands. */
export type SyncState =
  /** No vault connected. */
  | "not_connected"
  /** `ob sync --continuous` is running. */
  | "running"
  /** It exited unexpectedly and will be restarted after a back-off. */
  | "restarting"
  /** The Obsidian session expired; the user must sign in again. */
  | "sign_in_required"
  /** The user's directory exceeds the quota; sync is stopped. */
  | "over_quota"
  /** Stopped on purpose (account removed from the allowlist, shutdown). */
  | "stopped";

/** A point-in-time view of one user's sync, for pages and tools. */
export interface SyncSnapshot {
  state: SyncState;
  /** A short, user-facing explanation when not plainly running. */
  message: string | null;
  /** When the current state began (ISO 8601). */
  since: string;
  /** Bytes used by the user's directory at the last check, if measured. */
  usageBytes: number | null;
  /** The per-user quota in bytes. */
  quotaBytes: number;
}

/** Runs and watches one `ob sync --continuous` process per user. */
export interface SyncSupervisor {
  /**
   * Start (or restart) continuous sync of a user's vault. Checks the
   * quota first; restarts with exponential back-off if `ob` exits.
   *
   * @param userId - user id
   * @param vaultDir - the local directory name of the connected vault
   * @returns resolves once sync is running (or the quota stopped it)
   */
  start(userId: string, vaultDir: string): void | Promise<void>;
  /**
   * Stop a user's sync and wait for the process to exit.
   *
   * @param userId - user id
   * @param state - the state to report afterwards (default "not_connected")
   */
  stop(userId: string, state?: SyncState): Promise<void>;
  /**
   * @param userId - user id
   * @returns the user's current sync state
   */
  snapshot(userId: string): SyncSnapshot;
  /** Stop every process (server shutdown). */
  stopAll(): Promise<void>;
}
