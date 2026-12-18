/**
 * The {@link SyncSupervisor}: one `ob sync --continuous` child process per
 * user, restarted with exponential back-off when it exits, stopped for
 * sign-in when Obsidian rejects the session, and stopped when the user's
 * directory outgrows the quota.
 *
 * `ob sync` takes a lock directory `<vault>/.obsidian/.sync.lock` and
 * refreshes its mtime every second; a lock older than five seconds (left by
 * a crash or pod restart) is taken over, so a stale lock delays at most the
 * first retry and the supervisor never touches it.
 */
import type { AppConfig } from "../config";
import { audit } from "../log";
import { isAuthFailure, obEnvironment } from "./ob";
import { obConfigHome, userDir, vaultPath } from "./paths";
import type { SyncState, SyncSnapshot, SyncSupervisor } from "./types";
import { formatBytes, measureUsage as measureDirectory } from "./usage";

/** The configuration the supervisor needs. */
export type SyncSupervisorConfig = Pick<
  AppConfig,
  "usersDir" | "obCommand" | "userQuotaBytes" | "quotaCheckSeconds"
>;

/** What a spawned sync process is started with. */
export interface SyncSpawnInput {
  command: string;
  args: string[];
  /** The complete environment (see {@link obEnvironment}). */
  env: Record<string, string>;
  cwd: string;
  /** Called with every line of stdout and stderr. */
  onLine: (line: string) => void;
}

/** A running sync process. */
export interface SyncProcess {
  /** Resolves with the exit code once the process and its output end. */
  exited: Promise<number>;
  kill(signal: "SIGTERM" | "SIGKILL"): void;
}

/** Starts a sync process (Bun.spawn in production, a fake in tests). */
export type SyncSpawn = (input: SyncSpawnInput) => SyncProcess;

/** Timers the supervisor sets. */
export type TimerKind = "retry" | "quota_check" | "kill";

/**
 * Run `run` after `delayMs`; returns a cancel function. Injectable so tests
 * drive time themselves.
 */
export type Schedule = (
  kind: TimerKind,
  delayMs: number,
  run: () => void,
) => () => void;

/** Restart back-off. */
export interface Backoff {
  /** First retry delay. */
  initialMs: number;
  /** Longest retry delay. */
  maxMs: number;
  /** A process that ran this long was healthy: the delay starts over. */
  resetAfterMs: number;
}

/** Options for {@link createSyncSupervisor}. */
export interface SyncSupervisorOptions {
  config: SyncSupervisorConfig;
  /** Called when a user's Obsidian session has ended. */
  onSignInRequired: (userId: string) => void;
  spawn?: SyncSpawn;
  /** Current time in milliseconds. */
  now?: () => number;
  backoff?: Partial<Backoff>;
  /** Bytes used by a directory. */
  measureUsage?: (dir: string) => Promise<number>;
  schedule?: Schedule;
}

/** The supervisor, with extras for the server and tests. */
export interface ManagedSyncSupervisor extends SyncSupervisor {
  /**
   * Start (or restart) a user's sync.
   *
   * @returns resolves once the process is running or the quota stopped it
   */
  start(userId: string, vaultDir: string): Promise<void>;
  /**
   * @param userId - user id
   * @returns the last lines `ob sync` printed (for diagnosis; never logged)
   */
  recentOutput(userId: string): string[];
}

/** Shown when the Obsidian session has ended. */
export const SIGN_IN_REQUIRED_MESSAGE =
  "Your Obsidian session has ended. Sign in again to resume syncing.";

/** Default back-off: 2 s doubling to 5 min, reset after 10 min running. */
export const DEFAULT_BACKOFF: Backoff = {
  initialMs: 2000,
  maxMs: 5 * 60 * 1000,
  resetAfterMs: 10 * 60 * 1000,
};

/** How long to wait after SIGTERM before SIGKILL. */
const STOP_TIMEOUT_MS = 10_000;
/** Output lines kept per user. */
const OUTPUT_LINES = 50;
/** Longest output line kept. */
const MAX_LINE_LENGTH = 1000;
/** Longest error line quoted in a message. */
const MAX_ERROR_LENGTH = 200;

/** A pending final state for a process being stopped on purpose. */
interface Outcome {
  state: SyncState;
  message: string | null;
}

/** Everything the supervisor tracks for one user. */
interface Entry {
  vaultDir: string;
  state: SyncState;
  message: string | null;
  since: number;
  usageBytes: number | null;
  /** Bumped by start/stop; stale callbacks compare and bail. */
  generation: number;
  proc: SyncProcess | null;
  startedAt: number;
  nextDelayMs: number;
  /** Set when we kill the process ourselves for a reason. */
  outcome: Outcome | null;
  lines: string[];
  cancelRetry: (() => void) | null;
  cancelQuota: (() => void) | null;
}

/**
 * The default {@link SyncSpawn}: Bun.spawn with stdin closed, stdout and
 * stderr read line by line.
 *
 * @param input - what to run
 * @returns the process
 */
export function spawnSyncProcess(input: SyncSpawnInput): SyncProcess {
  let proc;
  try {
    proc = Bun.spawn({
      cmd: [input.command, ...input.args],
      cwd: input.cwd,
      env: input.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch {
    input.onLine("notes-mcp: couldn't start ob");
    return { exited: Promise.resolve(127), kill: () => {} };
  }
  const readLines = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    let buffered = "";
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffered += decoder.decode(value, { stream: true });
      const parts = buffered.split(/\r?\n/);
      buffered = parts.pop() ?? "";
      for (const line of parts) input.onLine(line);
    }
    buffered += decoder.decode();
    if (buffered !== "") input.onLine(buffered);
  };
  const exited = Promise.all([
    readLines(proc.stdout),
    readLines(proc.stderr),
    proc.exited,
  ]).then(([, , code]) => code);
  return {
    exited,
    kill: (signal) => {
      proc.kill(signal);
    },
  };
}

/** The default {@link Schedule}: setTimeout. */
const scheduleTimeout: Schedule = (_kind, delayMs, run) => {
  const timer = setTimeout(run, delayMs);
  return () => clearTimeout(timer);
};

/**
 * Describe a delay for people.
 *
 * @param ms - milliseconds
 * @returns e.g. "2 seconds", "5 minutes"
 */
function formatDelay(ms: number): string {
  if (ms >= 60_000 && ms % 60_000 === 0) {
    const minutes = ms / 60_000;
    return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  }
  const seconds = Math.max(1, Math.round(ms / 1000));
  return `${seconds} ${seconds === 1 ? "second" : "seconds"}`;
}

/**
 * Create the sync supervisor.
 *
 * @param options - configuration, callbacks and test seams
 * @returns the supervisor
 */
export function createSyncSupervisor(
  options: SyncSupervisorOptions,
): ManagedSyncSupervisor {
  const { config, onSignInRequired } = options;
  const spawn = options.spawn ?? spawnSyncProcess;
  const now = options.now ?? Date.now;
  const backoff = { ...DEFAULT_BACKOFF, ...options.backoff };
  const measure = options.measureUsage ?? measureDirectory;
  const schedule = options.schedule ?? scheduleTimeout;
  const entries = new Map<string, Entry>();

  const overQuotaMessage = (usage: number): string =>
    `Your copy uses ${formatBytes(usage)} of ${formatBytes(
      config.userQuotaBytes,
    )}, so sync has stopped. Choose a smaller vault or delete your account's copy.`;

  const entryFor = (userId: string): Entry => {
    let entry = entries.get(userId);
    if (!entry) {
      entry = {
        vaultDir: "",
        state: "not_connected",
        message: null,
        since: now(),
        usageBytes: null,
        generation: 0,
        proc: null,
        startedAt: 0,
        nextDelayMs: backoff.initialMs,
        outcome: null,
        lines: [],
        cancelRetry: null,
        cancelQuota: null,
      };
      entries.set(userId, entry);
    }
    return entry;
  };

  const setState = (
    userId: string,
    entry: Entry,
    state: SyncState,
    message: string | null,
  ): void => {
    entry.message = message;
    if (entry.state === state) return;
    entry.state = state;
    entry.since = now();
    audit("sync_state", { userId, state });
  };

  const cancelTimers = (entry: Entry): void => {
    entry.cancelRetry?.();
    entry.cancelRetry = null;
    entry.cancelQuota?.();
    entry.cancelQuota = null;
  };

  /** SIGTERM, then SIGKILL if it hasn't exited in time; resolves on exit. */
  const terminate = async (proc: SyncProcess): Promise<void> => {
    proc.kill("SIGTERM");
    const cancelKill = schedule("kill", STOP_TIMEOUT_MS, () =>
      proc.kill("SIGKILL"),
    );
    try {
      await proc.exited;
    } finally {
      cancelKill();
    }
  };

  const scheduleQuotaCheck = (
    userId: string,
    entry: Entry,
    proc: SyncProcess,
  ): void => {
    entry.cancelQuota = schedule(
      "quota_check",
      config.quotaCheckSeconds * 1000,
      () => {
        entry.cancelQuota = null;
        void checkQuota(userId, entry, proc);
      },
    );
  };

  const checkQuota = async (
    userId: string,
    entry: Entry,
    proc: SyncProcess,
  ): Promise<void> => {
    let usage: number;
    try {
      usage = await measure(userDir(config, userId));
    } catch {
      if (entry.proc === proc) scheduleQuotaCheck(userId, entry, proc);
      return;
    }
    if (entry.proc !== proc || entry.outcome) return;
    entry.usageBytes = usage;
    if (usage > config.userQuotaBytes) {
      entry.outcome = { state: "over_quota", message: overQuotaMessage(usage) };
      void terminate(proc);
      return;
    }
    scheduleQuotaCheck(userId, entry, proc);
  };

  /** Keep a line; stop for sign-in if it reports a rejected session. */
  const onLine = (
    entry: Entry,
    proc: SyncProcess | null,
    raw: string,
  ): void => {
    const line = raw.slice(0, MAX_LINE_LENGTH);
    entry.lines.push(line);
    if (entry.lines.length > OUTPUT_LINES) {
      entry.lines.splice(0, entry.lines.length - OUTPUT_LINES);
    }
    // `ob sync --continuous` logs a rejected session and retries forever,
    // so stop it here rather than waiting for an exit that never comes.
    if (proc && entry.proc === proc && !entry.outcome && isAuthFailure(line)) {
      entry.outcome = {
        state: "sign_in_required",
        message: SIGN_IN_REQUIRED_MESSAGE,
      };
      void terminate(proc);
    }
  };

  const onExit = (
    userId: string,
    entry: Entry,
    generation: number,
    proc: SyncProcess,
  ): void => {
    if (entry.generation !== generation || entry.proc !== proc) return;
    entry.proc = null;
    cancelTimers(entry);
    const outcome =
      entry.outcome ??
      (entry.lines.some(isAuthFailure)
        ? {
            state: "sign_in_required" as const,
            message: SIGN_IN_REQUIRED_MESSAGE,
          }
        : null);
    entry.outcome = null;
    if (outcome) {
      setState(userId, entry, outcome.state, outcome.message);
      if (outcome.state === "sign_in_required") onSignInRequired(userId);
      return;
    }
    if (now() - entry.startedAt >= backoff.resetAfterMs) {
      entry.nextDelayMs = backoff.initialMs;
    }
    const delay = entry.nextDelayMs;
    entry.nextDelayMs = Math.min(delay * 2, backoff.maxMs);
    const lastLine = [...entry.lines]
      .reverse()
      .find((line) => line.trim() !== "")
      ?.trim()
      .slice(0, MAX_ERROR_LENGTH);
    setState(
      userId,
      entry,
      "restarting",
      `Sync stopped unexpectedly. Retrying in ${formatDelay(delay)}.${
        lastLine ? ` Last error: ${lastLine}` : ""
      }`,
    );
    entry.cancelRetry = schedule("retry", delay, () => {
      entry.cancelRetry = null;
      void launch(userId, entry, generation);
    });
  };

  /** Check the quota, then spawn `ob sync --continuous`. */
  const launch = async (
    userId: string,
    entry: Entry,
    generation: number,
  ): Promise<void> => {
    let usage: number | null;
    try {
      usage = await measure(userDir(config, userId));
    } catch {
      usage = null;
    }
    if (entry.generation !== generation) return;
    entry.usageBytes = usage;
    if (usage !== null && usage > config.userQuotaBytes) {
      setState(userId, entry, "over_quota", overQuotaMessage(usage));
      return;
    }
    const home = obConfigHome(config, userId);
    entry.lines = [];
    entry.outcome = null;
    entry.startedAt = now();
    let started: SyncProcess | null = null;
    const proc = spawn({
      command: config.obCommand,
      args: [
        "sync",
        "--path",
        vaultPath(config, userId, entry.vaultDir),
        "--continuous",
      ],
      env: obEnvironment(home),
      cwd: userDir(config, userId),
      onLine: (line) => onLine(entry, started, line),
    });
    started = proc;
    entry.proc = proc;
    setState(userId, entry, "running", null);
    scheduleQuotaCheck(userId, entry, proc);
    void proc.exited.then(
      () => onExit(userId, entry, generation, proc),
      () => onExit(userId, entry, generation, proc),
    );
  };

  /** Stop whatever runs now and invalidate pending callbacks. */
  const halt = async (entry: Entry): Promise<number> => {
    const generation = (entry.generation += 1);
    cancelTimers(entry);
    const proc = entry.proc;
    entry.proc = null;
    entry.outcome = null;
    if (proc) await terminate(proc);
    return generation;
  };

  const stop = async (userId: string, state: SyncState = "not_connected") => {
    const entry = entryFor(userId);
    const generation = await halt(entry);
    if (entry.generation === generation) setState(userId, entry, state, null);
  };

  return {
    async start(userId, vaultDir) {
      const entry = entryFor(userId);
      const generation = await halt(entry);
      if (entry.generation !== generation) return;
      entry.vaultDir = vaultDir;
      entry.nextDelayMs = backoff.initialMs;
      await launch(userId, entry, generation);
    },

    stop,

    snapshot(userId): SyncSnapshot {
      const entry = entries.get(userId);
      return {
        state: entry?.state ?? "not_connected",
        message: entry?.message ?? null,
        since: new Date(entry?.since ?? now()).toISOString(),
        usageBytes: entry?.usageBytes ?? null,
        quotaBytes: config.userQuotaBytes,
      };
    },

    async stopAll() {
      await Promise.all(
        [...entries.keys()].map((userId) => stop(userId, "stopped")),
      );
    },

    recentOutput(userId) {
      return [...(entries.get(userId)?.lines ?? [])];
    },
  };
}
