/**
 * Running the `ob` CLI (obsidian-headless) and reading its output.
 *
 * `ob` runs with a minimal environment: its own `XDG_CONFIG_HOME` (and
 * `HOME`) so each user's session token and sync state stay in that user's
 * directory, `PATH` and `LANG`, and nothing else from the server's
 * environment. Secrets travel only on stdin, which is always closed so a
 * prompt reads what was given and never waits for more.
 */
import { chmod, mkdir } from "node:fs/promises";

/** One `ob` invocation. */
export interface ObRunInput {
  /** The `ob` executable. */
  command: string;
  /** The `XDG_CONFIG_HOME` (and `HOME`) to run with; created 0700. */
  configHome: string;
  /** Arguments after the executable. Never secrets. */
  args: readonly string[];
  /** What to write to stdin before closing it (secrets go here). */
  stdin?: string;
  /** Kill the process after this many milliseconds. */
  timeoutMs: number;
}

/** What an `ob` invocation did. */
export interface ObRunResult {
  /** Exit code; 127 when the executable couldn't be started. */
  code: number;
  stdout: string;
  stderr: string;
  /** Whether the process was killed for running past its timeout. */
  timedOut: boolean;
}

/** Runs `ob`; {@link runOb} in production, a stand-in in tests. */
export type ObRunner = (input: ObRunInput) => Promise<ObRunResult>;

/** Fallback `PATH` when the server has none. */
const DEFAULT_PATH = "/usr/local/bin:/usr/bin:/bin";

/**
 * The whole environment `ob` runs with.
 *
 * @param configHome - the user's (or scratch) `ob` config home
 * @returns PATH, HOME, XDG_CONFIG_HOME and LANG only
 */
export function obEnvironment(configHome: string): Record<string, string> {
  return {
    PATH: process.env.PATH || DEFAULT_PATH,
    HOME: configHome,
    XDG_CONFIG_HOME: configHome,
    LANG: "C.UTF-8",
  };
}

/**
 * Create a directory (and missing parents) private to the server: mode 0700,
 * tightened if it already existed.
 *
 * @param path - the directory
 */
export async function ensurePrivateDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await chmod(path, 0o700);
}

/**
 * Run `ob` once and collect its output. Never throws for `ob`'s own
 * failures: a missing executable is exit code 127, a timeout kills the
 * process and sets `timedOut`.
 *
 * @param input - the invocation
 * @returns exit code, output and whether it timed out
 */
export async function runOb(input: ObRunInput): Promise<ObRunResult> {
  await ensurePrivateDir(input.configHome);
  let proc;
  try {
    proc = Bun.spawn({
      cmd: [input.command, ...input.args],
      cwd: input.configHome,
      env: obEnvironment(input.configHome),
      stdin: new Blob([input.stdin ?? ""]),
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? String(error.code)
        : "unknown error";
    return {
      code: 127,
      stdout: "",
      stderr: `notes-mcp: couldn't start ob (${code})`,
      timedOut: false,
    };
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, input.timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Whether `ob` output says the Obsidian session is missing, expired or
 * rejected, so the user must sign in again. Covers `ob`'s own
 * "No account logged in" (no token), HTTP 401/403 from Obsidian's API,
 * Obsidian's error messages for bad tokens, and the sync server's
 * "Failed to authenticate" (which `ob sync --continuous` logs and retries
 * forever rather than exiting).
 *
 * @param text - stderr or an output line
 * @returns whether it reports an authentication failure
 */
export function isAuthFailure(text: string): boolean {
  return /No account logged in|Not logged in|HTTP Error 40[13]\b|invalid token|unauthori[sz]ed|Failed to authenticate|session (?:has )?expired|token (?:is )?(?:invalid|expired)/i.test(
    text,
  );
}

/**
 * Whether `ob` output says Obsidian couldn't be reached (DNS, connection,
 * timeout, Obsidian's servers failing or rate limiting).
 *
 * @param text - stderr or an output line
 * @returns whether it reports a network failure
 */
export function isNetworkFailure(text: string): boolean {
  return /fetch failed|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|socket hang up|UND_ERR|network|HTTP Error (?:5\d\d|429)\b/i.test(
    text,
  );
}
