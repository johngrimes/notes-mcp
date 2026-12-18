/**
 * The {@link ObsidianService}: everything notes-mcp asks of Obsidian, done
 * by running the `ob` CLI in the right config home and classifying what it
 * says. Passwords and two-factor codes are never logged or put in errors;
 * passwords reach `ob` only on stdin.
 */
import { randomBytes } from "node:crypto";
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { AppConfig } from "../config";
import {
  ensurePrivateDir,
  isAuthFailure,
  isNetworkFailure,
  runOb,
  type ObRunResult,
  type ObRunner,
} from "./ob";
import { obConfigHome, userDir, vaultPath } from "./paths";
import type {
  ConnectVaultResult,
  ListVaultsResult,
  LoginResult,
  ObsidianService,
  RemoteVault,
} from "./types";

/** The configuration the service needs. */
export type ObsidianServiceConfig = Pick<
  AppConfig,
  "usersDir" | "tmpDir" | "obCommand" | "deviceName"
>;

/** Shown when Obsidian can't be reached. */
export const NETWORK_ERROR_MESSAGE =
  "Couldn't reach Obsidian. Try again in a moment.";

/** How long `ob sync-setup` may take (it fetches vault info and keys). */
const SETUP_TIMEOUT_MS = 120_000;
/** How long any other `ob` command may take. */
const COMMAND_TIMEOUT_MS = 60_000;
/** Scratch login directories older than this are abandoned. */
const SCRATCH_MAX_AGE_MS = 10 * 60 * 1000;
/** A scratch login directory name: `login-` and 24 hex digits. */
const SCRATCH_NAME = /^login-[0-9a-f]{24}$/;
/** A local vault directory name. */
const VAULT_DIR_NAME = /^vault-[A-Za-z0-9_-]{1,64}$/;
/** A user id safe to use as a directory name. */
const USER_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** A login outcome before the scratch handle is attached. */
export type LoginOutcome =
  { kind: "ok" } | Exclude<LoginResult, { kind: "ok" }>;

/** A sync-setup failure (success is `null`). */
export type SetupFailure = Exclude<ConnectVaultResult, { kind: "ok" }>;

/**
 * Classify an `ob login` run (pure).
 *
 * The real client, given `--mfa` nothing, meets Obsidian's "2FA code
 * required" error by prompting again on the already-closed stdin: the prompt
 * never resolves and node exits 0 without writing a token. So exit 0 without
 * a token (or hanging until the timeout) means a code is needed - or, when
 * one was given, that it wasn't accepted.
 *
 * @param run - the `ob login` result
 * @param hasToken - whether `auth_token` was written and is non-empty
 * @param mfaCodeGiven - whether a two-factor code was passed
 * @returns the outcome
 */
export function classifyLogin(
  run: ObRunResult,
  hasToken: boolean,
  mfaCodeGiven: boolean,
): LoginOutcome {
  if (run.code === 0 && hasToken && !run.timedOut) return { kind: "ok" };
  if (run.timedOut) {
    return mfaCodeGiven
      ? { kind: "error", message: NETWORK_ERROR_MESSAGE }
      : { kind: "mfa_required" };
  }
  if (run.code === 0) {
    return mfaCodeGiven ? { kind: "mfa_invalid" } : { kind: "mfa_required" };
  }
  if (isNetworkFailure(run.stderr)) {
    return { kind: "error", message: NETWORK_ERROR_MESSAGE };
  }
  if (/2FA code is incorrect/i.test(run.stderr)) return { kind: "mfa_invalid" };
  if (run.code === 2 && /Login failed/.test(run.stderr)) {
    return /HTTP Error \d/.test(run.stderr)
      ? {
          kind: "error",
          message: "Couldn't check your Obsidian sign-in. Try again later.",
        }
      : { kind: "invalid_credentials" };
  }
  return {
    kind: "error",
    message: "Couldn't check your Obsidian sign-in. Try again in a moment.",
  };
}

/**
 * Classify an `ob sync-setup` run (pure). Exit 3 is "vault not found"; exit
 * 2 is no session, a missing E2E password or a rejected one; exit 1 is any
 * other failure.
 *
 * @param run - the `ob sync-setup` result
 * @returns null on success, else the failure
 */
export function classifySetup(run: ObRunResult): SetupFailure | null {
  if (run.code === 0 && !run.timedOut) return null;
  if (run.timedOut) return { kind: "error", message: NETWORK_ERROR_MESSAGE };
  if (isAuthFailure(run.stderr)) return { kind: "sign_in_required" };
  if (run.code === 3 && /not found/i.test(run.stderr)) {
    return { kind: "not_found" };
  }
  if (/Password not provided/i.test(run.stderr)) {
    return { kind: "e2e_password_required" };
  }
  if (isNetworkFailure(run.stderr)) {
    return { kind: "error", message: NETWORK_ERROR_MESSAGE };
  }
  if (/Failed to validate password/i.test(run.stderr)) {
    return { kind: "e2e_password_invalid" };
  }
  return {
    kind: "error",
    message: "Couldn't set up sync for this vault. Try again in a moment.",
  };
}

/**
 * Parse `ob sync-list-remote --json` output (pure).
 *
 * @param stdout - the command's stdout
 * @returns the vaults, owned first, or null when the output is not the
 *   expected shape
 */
export function parseRemoteVaults(stdout: string): RemoteVault[] | null {
  let body: unknown;
  try {
    body = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (typeof body !== "object" || body === null) return null;
  const { vaults, shared } = body as { vaults?: unknown; shared?: unknown };
  const toVaults = (list: unknown, isShared: boolean): RemoteVault[] | null => {
    if (list === undefined) return [];
    if (!Array.isArray(list)) return null;
    const out: RemoteVault[] = [];
    for (const item of list) {
      if (typeof item !== "object" || item === null) return null;
      const { id, name, region } = item as Record<string, unknown>;
      if (typeof id !== "string" || typeof name !== "string") return null;
      out.push({
        id,
        name,
        region: typeof region === "string" ? region : "",
        shared: isShared,
      });
    }
    return out;
  };
  const owned = toVaults(vaults, false);
  const sharedVaults = toVaults(shared, true);
  if (!owned || !sharedVaults) return null;
  return [...owned, ...sharedVaults];
}

/**
 * Throw unless a user id is safe as a single directory name.
 *
 * @param userId - user id
 */
function assertUserId(userId: string): void {
  if (!USER_ID.test(userId)) throw new Error("Invalid user id");
}

/**
 * @param configHome - an `ob` config home
 * @returns the path of its session token
 */
function tokenFile(configHome: string): string {
  return join(configHome, "obsidian-headless", "auth_token");
}

/**
 * @param path - a file
 * @returns whether it exists with content
 */
async function hasContent(path: string): Promise<boolean> {
  try {
    return (await stat(path)).size > 0;
  } catch {
    return false;
  }
}

/**
 * Remove stale scratch login directories (`<tmpDir>/login-*` older than ten
 * minutes), left behind by abandoned sign-ins or a restart. Run at startup.
 *
 * @param config - needs `tmpDir`
 * @param nowMs - the current time (tests)
 * @returns how many were removed
 */
export async function cleanScratch(
  config: Pick<AppConfig, "tmpDir">,
  nowMs: number = Date.now(),
): Promise<number> {
  let names: string[];
  try {
    names = await readdir(config.tmpDir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!name.startsWith("login-")) continue;
    const path = join(config.tmpDir, name);
    try {
      if (nowMs - (await stat(path)).mtimeMs <= SCRATCH_MAX_AGE_MS) continue;
      await rm(path, { recursive: true, force: true });
      removed += 1;
    } catch {
      // Gone already.
    }
  }
  return removed;
}

/**
 * Create the Obsidian service.
 *
 * @param options - configuration and, for tests, an `ob` runner
 * @returns the service
 */
export function createObsidianService(options: {
  config: ObsidianServiceConfig;
  run?: ObRunner;
}): ObsidianService {
  const { config } = options;
  const run = options.run ?? runOb;
  const tmpRoot = resolve(config.tmpDir);

  /** Run `ob` in a config home. */
  const ob = (
    configHome: string,
    args: string[],
    extra: { stdin?: string; timeoutMs?: number } = {},
  ): Promise<ObRunResult> =>
    run({
      command: config.obCommand,
      configHome,
      args,
      stdin: extra.stdin,
      timeoutMs: extra.timeoutMs ?? COMMAND_TIMEOUT_MS,
    });

  /** Resolve a login handle, throwing unless it is one of our scratch dirs. */
  const scratchDir = (handle: string): string => {
    const path = resolve(handle);
    if (dirname(path) !== tmpRoot || !SCRATCH_NAME.test(basename(path))) {
      throw new Error("Invalid login handle");
    }
    return path;
  };

  const listRemoteVaults = async (
    userId: string,
  ): Promise<ListVaultsResult> => {
    assertUserId(userId);
    const result = await ob(obConfigHome(config, userId), [
      "sync-list-remote",
      "--json",
    ]);
    if (result.code === 0 && !result.timedOut) {
      const vaults = parseRemoteVaults(result.stdout);
      return vaults
        ? { kind: "ok", vaults }
        : {
            kind: "error",
            message: "Couldn't read your Obsidian vaults. Try again later.",
          };
    }
    if (isAuthFailure(result.stderr)) return { kind: "sign_in_required" };
    if (result.timedOut || isNetworkFailure(result.stderr)) {
      return { kind: "error", message: NETWORK_ERROR_MESSAGE };
    }
    return {
      kind: "error",
      message: "Couldn't list your Obsidian vaults. Try again in a moment.",
    };
  };

  return {
    async login({ email, password, mfaCode }) {
      await ensurePrivateDir(tmpRoot);
      const scratch = join(tmpRoot, `login-${randomBytes(12).toString("hex")}`);
      await mkdir(scratch, { mode: 0o700 });
      let outcome: LoginOutcome;
      try {
        const args = ["login", "--email", email];
        if (mfaCode) args.push("--mfa", mfaCode);
        const result = await ob(scratch, args, { stdin: password });
        outcome = classifyLogin(
          result,
          await hasContent(tokenFile(scratch)),
          Boolean(mfaCode),
        );
      } catch {
        outcome = {
          kind: "error",
          message:
            "Couldn't check your Obsidian sign-in. Try again in a moment.",
        };
      }
      if (outcome.kind === "ok") return { kind: "ok", handle: scratch };
      await rm(scratch, { recursive: true, force: true });
      return outcome;
    },

    async adoptLogin(handle, userId) {
      const scratch = scratchDir(handle);
      assertUserId(userId);
      const token = await readFile(tokenFile(scratch), "utf8");
      if (token === "") throw new Error("Login handle has no session");
      const home = obConfigHome(config, userId);
      await ensurePrivateDir(userDir(config, userId));
      await ensurePrivateDir(home);
      const destination = tokenFile(home);
      if (await hasContent(destination)) {
        // Sign the old session out at Obsidian; never keep two.
        await ob(home, ["logout"]).catch(() => undefined);
      }
      await rm(destination, { force: true });
      await ensurePrivateDir(dirname(destination));
      const staging = `${destination}.${randomBytes(6).toString("hex")}`;
      await writeFile(staging, token, { mode: 0o600, flag: "wx" });
      await rename(staging, destination);
      await rm(scratch, { recursive: true, force: true });
    },

    async discardLogin(handle) {
      await rm(scratchDir(handle), { recursive: true, force: true });
    },

    listRemoteVaults,

    async connectVault(userId, { vaultId, e2ePassword }) {
      const listed = await listRemoteVaults(userId);
      if (listed.kind !== "ok") return listed;
      const vault = listed.vaults.find((v) => v.id === vaultId);
      if (!vault) return { kind: "not_found" };

      const home = obConfigHome(config, userId);
      await ensurePrivateDir(userDir(config, userId));
      const vaultDir = `vault-${randomBytes(4).toString("hex")}`;
      const path = vaultPath(config, userId, vaultDir);
      await mkdir(path, { mode: 0o700 });

      let setUp = false;
      let connected = false;
      try {
        const setup = await ob(
          home,
          [
            "sync-setup",
            "--vault",
            vault.id,
            "--path",
            path,
            "--device-name",
            config.deviceName,
          ],
          { stdin: e2ePassword ?? "", timeoutMs: SETUP_TIMEOUT_MS },
        );
        const failure = classifySetup(setup);
        if (failure) return failure;
        setUp = true;

        const configured = await ob(home, [
          "sync-config",
          "--path",
          path,
          "--file-types",
          "image,pdf",
          "--configs",
          "",
          "--device-name",
          config.deviceName,
        ]);
        if (configured.code !== 0 || configured.timedOut) {
          return {
            kind: "error",
            message:
              "Couldn't configure sync for this vault. Try again in a moment.",
          };
        }
        connected = true;
        return { kind: "ok", vaultDir, vaultName: vault.name };
      } finally {
        if (!connected) {
          if (setUp) {
            await ob(home, ["sync-unlink", "--path", path]).catch(
              () => undefined,
            );
          }
          await rm(path, { recursive: true, force: true });
        }
      }
    },

    async disconnectVault(userId, vaultDir) {
      assertUserId(userId);
      if (!VAULT_DIR_NAME.test(vaultDir)) {
        throw new Error("Invalid vault directory");
      }
      const path = vaultPath(config, userId, vaultDir);
      await ob(obConfigHome(config, userId), [
        "sync-unlink",
        "--path",
        path,
      ]).catch(() => undefined);
      await rm(path, { recursive: true, force: true });
    },

    async deleteUserData(userId) {
      assertUserId(userId);
      const home = obConfigHome(config, userId);
      if (await hasContent(tokenFile(home))) {
        await ob(home, ["logout"]).catch(() => undefined);
      }
      await rm(userDir(config, userId), { recursive: true, force: true });
    },
  };
}
