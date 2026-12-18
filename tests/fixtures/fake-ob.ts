#!/usr/bin/env bun
/**
 * A fake `ob` (obsidian-headless 0.0.14) for tests and local smoke runs. It
 * never touches the network; it emulates the real CLI's observable contract:
 * subcommands, flags, stdin prompting (a prompt reads all of stdin until
 * EOF), exit codes, stderr messages and the files written under
 * `$XDG_CONFIG_HOME/obsidian-headless` (`auth_token`,
 * `sync/<vaultId>/config.json`).
 *
 * Behaviour is driven by a JSON {@link FakeObScenario}. The scenario file is
 * found, in order, from a leading `--scenario <file>` argument, the
 * `FAKE_OB_SCENARIO` environment variable, or `fake-ob.json` next to the
 * executable that was run. notes-mcp runs `ob` with a minimal environment
 * (PATH, HOME, XDG_CONFIG_HOME, LANG), so tests use {@link createFakeOb},
 * which writes a small wrapper shell script per test:
 *
 * ```sh
 * #!/bin/sh
 * exec '/abs/bun' '/abs/tests/fixtures/fake-ob.ts' --scenario '/tmp/x/fake-ob.json' "$@"
 * ```
 *
 * and passes that script as the `ob` command (`NOTES_MCP_OB_COMMAND` for a
 * smoke run). Every invocation appends `{ args, stdin, envKeys }` to
 * `fake-ob.log.jsonl` next to the scenario, so tests can assert secrets came
 * on stdin (never argv) and the environment held only the allowed keys
 * (`envKeys` omits `_`, `PWD`, `SHLVL` and `OLDPWD`, which the wrapper shell
 * sets itself).
 * Notable side effects (sign-outs, uploads) go to `fake-ob.events.jsonl`.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

/** An Obsidian account the fake accepts. */
export interface FakeAccount {
  email: string;
  password: string;
  /** When set, the account has 2FA and this is the only valid code. */
  mfa?: string;
  /** Display name printed on login (defaults to the email's local part). */
  name?: string;
}

/** A remote vault the fake lists and syncs. */
export interface FakeVault {
  id: string;
  name: string;
  region: string;
  /** Listed under `shared` rather than `vaults`. */
  shared?: boolean;
  /** When set, the vault is end-to-end encrypted with this password. */
  e2ePassword?: string;
  /** Files `sync` materialises into the vault: relative path to content. */
  files: Record<string, string>;
}

/** Failure switches. */
export interface FakeFailures {
  /** Every command that would contact Obsidian fails as unreachable. */
  network?: boolean;
  /** Obsidian rejects the stored session token (an expired session). */
  expiredSession?: boolean;
  /**
   * `sync --continuous` cannot authenticate: like the real client it keeps
   * printing "Failed to authenticate" errors and stays alive.
   */
  syncAuthError?: boolean;
  /** The first N `sync` runs crash ("Sync failed: ...", exit 1). */
  syncCrashes?: number;
}

/** What the fake knows about Obsidian. */
export interface FakeObScenario {
  accounts: FakeAccount[];
  vaults: FakeVault[];
  failures?: FakeFailures;
}

/** One recorded run of the fake. */
export interface FakeObInvocation {
  args: string[];
  stdin: string;
  envKeys: string[];
}

/** A notable side effect, for assertions. */
export interface FakeObEvent {
  event: "signout" | "upload" | "sync_start" | "sync_stop";
  [key: string]: unknown;
}

/** A fake `ob` installed for one test. */
export interface FakeOb {
  /** Absolute path of the wrapper script to use as the `ob` command. */
  command: string;
  /** The scenario file. */
  scenarioPath: string;
  /** Replace the scenario (takes effect on the next invocation). */
  setScenario(scenario: FakeObScenario): void;
  /** Every invocation so far, oldest first. */
  invocations(): FakeObInvocation[];
  /** Every recorded event so far, oldest first. */
  events(): FakeObEvent[];
}

/** File name of the invocation log, next to the scenario. */
export const FAKE_OB_LOG = "fake-ob.log.jsonl";
/** File name of the event log, next to the scenario. */
export const FAKE_OB_EVENTS = "fake-ob.events.jsonl";

/**
 * Read a JSON-lines file (missing -> empty).
 *
 * @param path - file path
 * @returns the parsed lines
 */
function readJsonLines<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as T);
}

/**
 * Install a fake `ob` in a directory: the scenario file plus an executable
 * wrapper script that runs this file with Bun.
 *
 * @param dir - an existing scratch directory owned by the test
 * @param scenario - the initial scenario
 * @returns the installed fake
 */
export function createFakeOb(dir: string, scenario: FakeObScenario): FakeOb {
  const scenarioPath = join(dir, "fake-ob.json");
  const command = join(dir, "ob");
  const quote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;
  writeFileSync(scenarioPath, JSON.stringify(scenario, null, 2));
  writeFileSync(
    command,
    `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(
      resolve(import.meta.dir, "fake-ob.ts"),
    )} --scenario ${quote(scenarioPath)} "$@"\n`,
    { mode: 0o755 },
  );
  return {
    command,
    scenarioPath,
    setScenario: (next) =>
      writeFileSync(scenarioPath, JSON.stringify(next, null, 2)),
    invocations: () => readJsonLines<FakeObInvocation>(join(dir, FAKE_OB_LOG)),
    events: () => readJsonLines<FakeObEvent>(join(dir, FAKE_OB_EVENTS)),
  };
}

// ---------------------------------------------------------------------------
// The executable.

/** Thrown to end the run with an exit code (after writing to stderr). */
interface Exit {
  exitCode: number;
}

/**
 * Print to stderr and exit.
 *
 * @param code - exit code
 * @param lines - stderr lines
 */
function fail(code: number, ...lines: string[]): never {
  for (const line of lines) process.stderr.write(`${line}\n`);
  throw { exitCode: code } satisfies Exit;
}

/**
 * Parse `--flag value` options after the subcommand. Flags without a value
 * in {@link booleanFlags} are true.
 *
 * @param argv - arguments after the subcommand
 * @returns flag name (without dashes) to value
 */
function parseFlags(argv: string[]): Map<string, string | true> {
  const booleanFlags = new Set(["json", "continuous"]);
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (!arg.startsWith("--")) fail(1, `error: unexpected argument '${arg}'`);
    const name = arg.slice(2);
    if (booleanFlags.has(name)) {
      flags.set(name, true);
    } else {
      const value = argv[i + 1];
      if (value === undefined) {
        fail(1, `error: option '--${name} <value>' argument missing`);
      }
      flags.set(name, value);
      i += 1;
    }
  }
  return flags;
}

/**
 * Run the fake CLI.
 *
 * @param rawArgs - process arguments after the script path
 */
async function main(rawArgs: string[]): Promise<void> {
  let args = rawArgs;
  let scenarioPath: string;
  if (args[0] === "--scenario" && args[1]) {
    scenarioPath = args[1];
    args = args.slice(2);
  } else {
    scenarioPath =
      process.env.FAKE_OB_SCENARIO ??
      join(dirname(process.argv[1] ?? "."), "fake-ob.json");
  }
  const scenarioDir = dirname(scenarioPath);
  const scenario = JSON.parse(
    readFileSync(scenarioPath, "utf8"),
  ) as FakeObScenario;
  const failures = scenario.failures ?? {};
  const stdin = process.stdin.isTTY ? "" : await Bun.stdin.text();
  const logPath = join(scenarioDir, FAKE_OB_LOG);
  appendFileSync(
    logPath,
    `${JSON.stringify({
      args,
      stdin,
      // The wrapper shell adds these itself; everything else came from
      // the caller.
      envKeys: Object.keys(process.env)
        .filter((key) => !["_", "PWD", "SHLVL", "OLDPWD"].includes(key))
        .sort(),
    } satisfies FakeObInvocation)}\n`,
  );
  const recordEvent = (event: FakeObEvent): void =>
    appendFileSync(
      join(scenarioDir, FAKE_OB_EVENTS),
      `${JSON.stringify(event)}\n`,
    );

  const configRoot = join(
    process.env.XDG_CONFIG_HOME ?? join(process.env.HOME ?? ".", ".config"),
    "obsidian-headless",
  );
  const tokenPath = join(configRoot, "auth_token");
  const readToken = (): string | null => {
    try {
      return readFileSync(tokenPath, "utf8");
    } catch {
      return null;
    }
  };
  /** The real `te()`: a token or exit 2. */
  const requireToken = (): string => {
    const token = readToken();
    if (!token) fail(2, `No account logged in. Run "ob login" first.`);
    return token;
  };
  const vaultConfigPath = (vaultId: string): string =>
    join(configRoot, "sync", vaultId, "config.json");
  const findConfigByPath = (
    path: string,
  ): { vaultId: string; vaultPath: string; [key: string]: unknown } | null => {
    const syncDir = join(configRoot, "sync");
    if (!existsSync(syncDir)) return null;
    for (const id of readdirSync(syncDir)) {
      try {
        const config = JSON.parse(readFileSync(vaultConfigPath(id), "utf8"));
        if (config.vaultPath === path) return config;
      } catch {
        // not a vault config
      }
    }
    return null;
  };
  const accountForToken = (token: string): FakeAccount | undefined =>
    scenario.accounts.find((a) => `fake-token:${a.email}` === token);

  const [command, ...rest] = args;
  const flags = parseFlags(rest);
  const flag = (name: string): string | undefined => {
    const value = flags.get(name);
    return typeof value === "string" ? value : undefined;
  };
  const networkError = "TypeError: fetch failed";

  switch (command) {
    case "login": {
      const existing = readToken();
      if (existing) {
        if (!failures.network)
          recordEvent({ event: "signout", token: existing });
        rmSync(tokenPath, { force: true });
      }
      const email = flag("email") ?? stdin.trimEnd();
      const password = flag("password") ?? stdin.trimEnd();
      const mfa = flag("mfa") ?? "";
      if (failures.network) fail(2, `Login failed: ${networkError}`);
      const account = scenario.accounts.find(
        (a) => a.email.toLowerCase() === email.toLowerCase(),
      );
      if (!account || account.password !== password) {
        fail(
          2,
          "Login failed: Error: Login failed, incorrect email or password.",
        );
      }
      if (account.mfa) {
        if (mfa === "") {
          // The real client prompts again on the already-ended stdin; the
          // prompt never resolves and node exits 0 without a token.
          process.stdout.write("2FA code: ");
          return;
        }
        if (mfa !== account.mfa)
          fail(2, "Login failed: Error: 2FA code is incorrect.");
      }
      mkdirSync(configRoot, { recursive: true, mode: 0o700 });
      writeFileSync(tokenPath, `fake-token:${account.email}`, { mode: 0o600 });
      const name = account.name ?? account.email.split("@")[0];
      process.stdout.write(`Logged in as ${name} (${account.email})\n`);
      return;
    }
    case "logout": {
      const token = readToken();
      if (!token) {
        process.stdout.write("No account logged in.\n");
        return;
      }
      if (!failures.network) recordEvent({ event: "signout", token });
      rmSync(tokenPath, { force: true });
      process.stdout.write("Logged out.\n");
      return;
    }
    case "sync-list-remote": {
      const token = requireToken();
      if (failures.network) fail(1, `Failed to list vaults: ${networkError}`);
      if (failures.expiredSession || !accountForToken(token)) {
        fail(1, "Failed to list vaults: Error: Not logged in");
      }
      const view = (v: FakeVault) => ({
        id: v.id,
        name: v.name,
        region: v.region,
      });
      const body = {
        vaults: scenario.vaults.filter((v) => !v.shared).map(view),
        shared: scenario.vaults.filter((v) => v.shared).map(view),
      };
      if (flags.has("json")) {
        process.stdout.write(`${JSON.stringify(body, null, 2)}\n`);
      } else {
        process.stdout.write("Fetching vaults...\n");
        for (const v of scenario.vaults) {
          process.stdout.write(`  ${v.id}  "${v.name}"  (${v.region})\n`);
        }
      }
      return;
    }
    case "sync-setup": {
      const token = requireToken();
      const json = flags.has("json");
      const wanted = flag("vault");
      if (!wanted)
        fail(1, "error: required option '--vault <vault>' not specified");
      const path = resolve(flag("path") ?? ".");
      if (!json) process.stdout.write("Fetching vault info...\n");
      if (failures.network) fail(1, `Setup failed: ${networkError}`);
      if (failures.expiredSession || !accountForToken(token)) {
        fail(1, "Setup failed: Error: Not logged in");
      }
      const vault =
        scenario.vaults.find((v) => v.id === wanted) ??
        scenario.vaults.find((v) => v.name === wanted);
      if (!vault) fail(3, `Vault "${wanted}" not found.`);
      let password = flag("password") ?? "";
      if (!vault.e2ePassword) {
        password = "standard-key";
      } else if (!password && !json) {
        process.stdout.write("End-to-end encryption password: ");
        password = stdin.trimEnd();
      }
      if (!password) fail(2, "Password not provided.");
      if (vault.e2ePassword && password !== vault.e2ePassword) {
        fail(2, "Failed to validate password. Error: Invalid encryption key");
      }
      const config = {
        vaultId: vault.id,
        vaultName: vault.name,
        vaultPath: path,
        host: "sync-fake.obsidian.md",
        encryptionVersion: 3,
        encryptionKey: Buffer.from(`key:${vault.id}`).toString("base64"),
        encryptionSalt: "fake-salt",
        conflictStrategy: "merge",
        deviceName: flag("device-name") ?? "",
        configDir: ".obsidian",
      };
      if (!existsSync(path)) mkdirSync(path, { recursive: true });
      mkdirSync(dirname(vaultConfigPath(vault.id)), {
        recursive: true,
        mode: 0o700,
      });
      writeFileSync(
        vaultConfigPath(vault.id),
        JSON.stringify(config, null, 2),
        {
          mode: 0o600,
        },
      );
      process.stdout.write("\nVault configured successfully!\n");
      return;
    }
    case "sync-config": {
      const path = resolve(flag("path") ?? ".");
      const config = findConfigByPath(path);
      if (!config) {
        fail(
          3,
          `No sync configuration found for ${path}`,
          "Run 'ob sync-setup' first.",
        );
      }
      const fileTypes = flag("file-types");
      if (fileTypes !== undefined) {
        if (fileTypes === "") delete config.allowTypes;
        else config.allowTypes = fileTypes.split(",").map((t) => t.trim());
      }
      const configs = flag("configs");
      if (configs !== undefined) {
        if (configs === "") delete config.allowSpecialFiles;
        else config.allowSpecialFiles = configs.split(",").map((t) => t.trim());
      }
      const deviceName = flag("device-name");
      if (deviceName !== undefined) config.deviceName = deviceName;
      writeFileSync(
        vaultConfigPath(config.vaultId),
        JSON.stringify(config, null, 2),
        {
          mode: 0o600,
        },
      );
      process.stdout.write("Configuration updated:\n");
      return;
    }
    case "sync-unlink": {
      const path = resolve(flag("path") ?? ".");
      const config = findConfigByPath(path);
      if (!config) fail(3, `No sync configuration found for ${path}`);
      rmSync(dirname(vaultConfigPath(config.vaultId)), {
        recursive: true,
        force: true,
      });
      process.stdout.write(`Sync configuration removed for ${path}\n`);
      return;
    }
    case "sync": {
      await runSync({
        scenario,
        failures,
        flags,
        path: resolve(flag("path") ?? "."),
        findConfigByPath,
        requireToken,
        accountForToken,
        recordEvent,
        priorSyncRuns: readJsonLines<FakeObInvocation>(logPath).filter(
          (i) => i.args[0] === "sync",
        ).length,
      });
      return;
    }
    default:
      fail(1, `error: unknown command '${command ?? ""}'`);
  }
}

/**
 * Emulate `ob sync [--continuous]`: take the vault lock, materialise the
 * vault's files, then (continuous) report files the server writes until
 * SIGTERM.
 *
 * @param input - the parsed invocation and helpers
 */
async function runSync(input: {
  scenario: FakeObScenario;
  failures: FakeFailures;
  flags: Map<string, string | true>;
  path: string;
  findConfigByPath: (path: string) => { vaultId: string } | null;
  requireToken: () => string;
  accountForToken: (token: string) => FakeAccount | undefined;
  recordEvent: (event: FakeObEvent) => void;
  priorSyncRuns: number;
}): Promise<void> {
  const { path, failures, recordEvent } = input;
  const config = input.findConfigByPath(path);
  if (!config) {
    fail(
      3,
      `No sync configuration found for ${path}`,
      "Run 'ob sync-setup' first.",
    );
  }
  const token = input.requireToken();
  const vault = input.scenario.vaults.find((v) => v.id === config.vaultId);

  const lockPath = join(path, ".obsidian", ".sync.lock");
  mkdirSync(dirname(lockPath), { recursive: true });
  try {
    mkdirSync(lockPath);
  } catch {
    if (Date.now() - statSync(lockPath).mtimeMs < 5000) {
      fail(1, "Another sync instance is already running for this vault.");
    }
  }
  const touch = (): void => {
    const seconds = Date.now() / 1000;
    try {
      utimesSync(lockPath, seconds, seconds);
    } catch {
      // released
    }
  };
  touch();
  const lockTimer = setInterval(touch, 1000);
  const release = (): void => {
    clearInterval(lockTimer);
    rmSync(lockPath, { recursive: true, force: true });
  };

  process.stdout.write("Starting sync:\n");
  recordEvent({ event: "sync_start", vaultId: config.vaultId });
  const crashes = input.failures.syncCrashes ?? 0;
  if (input.priorSyncRuns <= crashes) {
    await Bun.sleep(30);
    release();
    fail(1, "Sync failed: Error: Simulated crash");
  }

  let stopping = false;
  const continuous = input.flags.has("continuous");
  const authBroken =
    failures.syncAuthError ||
    failures.expiredSession ||
    !input.accountForToken(token);
  if (failures.network || authBroken) {
    const line = failures.network
      ? "TypeError: fetch failed"
      : "Error: Failed to authenticate: Not logged in";
    if (!continuous) {
      release();
      fail(1, "Sync error:", line);
    }
    process.stdout.write("Connecting...\n");
    const errorTimer = setInterval(() => {
      if (!stopping) process.stderr.write(`${line}\n`);
    }, 50);
    process.stderr.write(`${line}\n`);
    await waitForSignal(() => {
      stopping = true;
      clearInterval(errorTimer);
    });
    release();
    recordEvent({ event: "sync_stop", vaultId: config.vaultId });
    return;
  }

  process.stdout.write(
    "Connecting...\nConnection successful. Detecting changes...\n",
  );
  const known = new Map<string, number>();
  for (const [rel, content] of Object.entries(vault?.files ?? {})) {
    const target = join(path, rel);
    mkdirSync(dirname(target), { recursive: true });
    if (!existsSync(target)) writeFileSync(target, content);
    process.stdout.write(`Download complete ${rel}\n`);
  }
  for (const [rel, mtime] of scanFiles(path)) known.set(rel, mtime);
  process.stdout.write("Fully synced\n");
  if (!continuous) {
    release();
    return;
  }

  const watchTimer = setInterval(() => {
    for (const [rel, mtime] of scanFiles(path)) {
      if (known.get(rel) !== mtime) {
        known.set(rel, mtime);
        process.stdout.write(`Upload complete ${rel}\n`);
        recordEvent({ event: "upload", vaultId: config.vaultId, path: rel });
      }
    }
  }, 50);
  await waitForSignal(() => {
    stopping = true;
    clearInterval(watchTimer);
    process.stdout.write("\nReceived signal to shut down...\n");
  });
  release();
  recordEvent({ event: "sync_stop", vaultId: config.vaultId });
}

/**
 * Wait for SIGTERM or SIGINT.
 *
 * @param onSignal - run when the signal arrives
 */
function waitForSignal(onSignal: () => void): Promise<void> {
  const { promise, resolve: resolveSignal } = Promise.withResolvers<void>();
  const handler = (): void => {
    onSignal();
    resolveSignal();
  };
  process.once("SIGTERM", handler);
  process.once("SIGINT", handler);
  return promise;
}

/**
 * List non-hidden files under a vault with their modification times.
 *
 * @param root - vault directory
 * @returns relative path to mtime
 */
function scanFiles(root: string): Map<string, number> {
  const found = new Map<string, number>();
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        found.set(relative(root, full), statSync(full).mtimeMs);
      }
    }
  };
  walk(root);
  return found;
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
    process.exit(0);
  } catch (error) {
    if (typeof error === "object" && error !== null && "exitCode" in error) {
      process.exit((error as Exit).exitCode);
    }
    process.stderr.write(`fake-ob: ${String(error)}\n`);
    process.exit(70);
  }
}
