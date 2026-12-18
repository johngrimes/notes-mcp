import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setAuditSink, type AuditSink } from "../src/log";
import { obConfigHome, vaultPath } from "../src/obsidian/paths";
import { createObsidianService } from "../src/obsidian/service";
import {
  createSyncSupervisor,
  SIGN_IN_REQUIRED_MESSAGE,
  type ManagedSyncSupervisor,
  type Schedule,
  type SyncProcess,
  type SyncSpawn,
  type SyncSpawnInput,
  type SyncSupervisorConfig,
} from "../src/obsidian/supervisor";
import {
  createFakeOb,
  type FakeOb,
  type FakeObScenario,
} from "./fixtures/fake-ob";

/** A controllable stand-in for one `ob sync` process. */
interface FakeProcess extends SyncProcess {
  input: SyncSpawnInput;
  signals: string[];
  emit(line: string): void;
  exit(code: number): void;
}

/** A spawn that records processes; SIGTERM ends them unless told not to. */
function fakeSpawner(options: { ignoreTerm?: boolean } = {}): {
  spawn: SyncSpawn;
  procs: FakeProcess[];
} {
  const procs: FakeProcess[] = [];
  const spawn: SyncSpawn = (input) => {
    const { promise, resolve } = Promise.withResolvers<number>();
    const proc: FakeProcess = {
      input,
      signals: [],
      exited: promise,
      emit: (line) => input.onLine(line),
      exit: (code) => resolve(code),
      kill(signal) {
        proc.signals.push(signal);
        if (signal === "SIGKILL" || !options.ignoreTerm) resolve(143);
      },
    };
    procs.push(proc);
    return proc;
  };
  return { spawn, procs };
}

/** A manual scheduler: tests fire timers themselves. */
function manualSchedule(): {
  schedule: Schedule;
  pending: {
    kind: string;
    delayMs: number;
    run: () => void;
    cancelled: boolean;
  }[];
  fire(kind: string): void;
} {
  const pending: {
    kind: string;
    delayMs: number;
    run: () => void;
    cancelled: boolean;
  }[] = [];
  return {
    pending,
    schedule: (kind, delayMs, run) => {
      const timer = { kind, delayMs, run, cancelled: false };
      pending.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    fire(kind) {
      const timer = pending.find((t) => t.kind === kind && !t.cancelled);
      if (!timer) throw new Error(`no pending ${kind} timer`);
      timer.cancelled = true;
      timer.run();
    },
  };
}

/** Let pending promise callbacks run (microtasks only, no clock). */
async function settle(): Promise<void> {
  for (let i = 0; i < 50; i += 1) await Promise.resolve();
}

/**
 * Wait until a condition holds. Only the fake-ob integration tests use this:
 * they watch a real child process, so there is no clock to drive.
 */
async function waitFor(
  check: () => boolean,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await Bun.sleep(10);
  }
}

let dir: string;
let config: SyncSupervisorConfig;
let audits: Record<string, unknown>[];
let previousSink: AuditSink;
let supervisor: ManagedSyncSupervisor | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "notes-mcp-supervisor-"));
  config = {
    usersDir: join(dir, "users"),
    obCommand: "/opt/ob/bin/ob",
    userQuotaBytes: 1000,
    quotaCheckSeconds: 60,
  };
  audits = [];
  previousSink = setAuditSink((line) => audits.push(JSON.parse(line)));
});

afterEach(async () => {
  await supervisor?.stopAll();
  supervisor = undefined;
  setAuditSink(previousSink);
  rmSync(dir, { recursive: true, force: true });
});

describe("with an injected spawn", () => {
  test("snapshot of an unknown user is not_connected", () => {
    supervisor = createSyncSupervisor({ config, onSignInRequired: () => {} });
    expect(supervisor.snapshot("nobody")).toMatchObject({
      state: "not_connected",
      message: null,
      usageBytes: null,
      quotaBytes: 1000,
    });
  });

  test("start measures usage then runs ob sync with a minimal env", async () => {
    const { spawn, procs } = fakeSpawner();
    const measured: string[] = [];
    supervisor = createSyncSupervisor({
      config,
      onSignInRequired: () => {},
      spawn,
      measureUsage: async (path) => {
        measured.push(path);
        return 123;
      },
    });
    await supervisor.start("u1", "vault-0000abcd");
    expect(measured).toEqual([join(config.usersDir, "u1")]);
    expect(procs).toHaveLength(1);
    const input = procs[0]?.input;
    expect(input?.command).toBe("/opt/ob/bin/ob");
    expect(input?.args).toEqual([
      "sync",
      "--path",
      vaultPath(config, "u1", "vault-0000abcd"),
      "--continuous",
    ]);
    expect(Object.keys(input?.env ?? {}).sort()).toEqual([
      "HOME",
      "LANG",
      "PATH",
      "XDG_CONFIG_HOME",
    ]);
    expect(input?.env.XDG_CONFIG_HOME).toBe(obConfigHome(config, "u1"));
    expect(supervisor.snapshot("u1")).toMatchObject({
      state: "running",
      message: null,
      usageBytes: 123,
      quotaBytes: 1000,
    });
    expect(
      audits.map(({ event, userId, state }) => ({ event, userId, state })),
    ).toEqual([{ event: "sync_state", userId: "u1", state: "running" }]);
    expect(Object.keys(audits[0] ?? {}).sort()).toEqual([
      "event",
      "state",
      "time",
      "userId",
    ]);
  });

  test("over quota at start: no process, a clear message", async () => {
    const { spawn, procs } = fakeSpawner();
    supervisor = createSyncSupervisor({
      config: { ...config, userQuotaBytes: 5 * 1024 ** 3 },
      onSignInRequired: () => {},
      spawn,
      measureUsage: async () => Math.round(5.2 * 1024 ** 3),
    });
    await supervisor.start("u1", "vault-0000abcd");
    expect(procs).toHaveLength(0);
    expect(supervisor.snapshot("u1")).toMatchObject({
      state: "over_quota",
      message:
        "Your copy uses 5.2 GB of 5 GB, so sync has stopped. Choose a smaller vault or delete your account's copy.",
      usageBytes: Math.round(5.2 * 1024 ** 3),
    });
  });

  test("restarts with exponential back-off, reset after healthy running", async () => {
    const { spawn, procs } = fakeSpawner();
    const timers = manualSchedule();
    let clock = 1_000_000;
    supervisor = createSyncSupervisor({
      config,
      onSignInRequired: () => {},
      spawn,
      schedule: timers.schedule,
      now: () => clock,
      measureUsage: async () => 0,
    });
    await supervisor.start("u1", "vault-0000abcd");
    const delays: number[] = [];
    for (let i = 0; i < 9; i += 1) {
      procs.at(-1)?.emit("Connecting...");
      procs.at(-1)?.emit("Sync failed: Error: boom");
      procs.at(-1)?.exit(1);
      await settle();
      expect(supervisor.snapshot("u1").state).toBe("restarting");
      const timer = timers.pending.filter((t) => t.kind === "retry").at(-1);
      delays.push(timer?.delayMs ?? -1);
      timers.fire("retry");
      await settle();
      expect(supervisor.snapshot("u1").state).toBe("running");
    }
    expect(delays).toEqual([
      2000, 4000, 8000, 16000, 32000, 64000, 128000, 256000, 300000,
    ]);
    expect(procs).toHaveLength(10);

    clock += 10 * 60 * 1000;
    procs.at(-1)?.exit(1);
    await settle();
    expect(
      timers.pending.filter((t) => t.kind === "retry").at(-1)?.delayMs,
    ).toBe(2000);
  });

  test("the restarting message names the retry and the last error", async () => {
    const { spawn, procs } = fakeSpawner();
    supervisor = createSyncSupervisor({
      config,
      onSignInRequired: () => {},
      spawn,
      schedule: manualSchedule().schedule,
      measureUsage: async () => 0,
    });
    await supervisor.start("u1", "vault-0000abcd");
    procs[0]?.emit("Sync failed: Error: boom");
    procs[0]?.emit("");
    procs[0]?.exit(1);
    await settle();
    expect(supervisor.snapshot("u1").message).toBe(
      "Sync stopped unexpectedly. Retrying in 2 seconds. Last error: Sync failed: Error: boom",
    );
  });

  test("the last error line is cut to 200 characters", async () => {
    const { spawn, procs } = fakeSpawner();
    supervisor = createSyncSupervisor({
      config,
      onSignInRequired: () => {},
      spawn,
      schedule: manualSchedule().schedule,
      measureUsage: async () => 0,
    });
    await supervisor.start("u1", "vault-0000abcd");
    procs[0]?.emit("x".repeat(500));
    procs[0]?.exit(1);
    await settle();
    const message = supervisor.snapshot("u1").message ?? "";
    expect(message).toContain(`Last error: ${"x".repeat(200)}`);
    expect(message).not.toContain("x".repeat(201));
  });

  test("an auth failure at exit stops for sign-in, without restarting", async () => {
    const { spawn, procs } = fakeSpawner();
    const timers = manualSchedule();
    const signIns: string[] = [];
    supervisor = createSyncSupervisor({
      config,
      onSignInRequired: (userId) => signIns.push(userId),
      spawn,
      schedule: timers.schedule,
      measureUsage: async () => 0,
    });
    await supervisor.start("u1", "vault-0000abcd");
    procs[0]?.emit(`No account logged in. Run "ob login" first.`);
    procs[0]?.exit(2);
    await settle();
    expect(supervisor.snapshot("u1")).toMatchObject({
      state: "sign_in_required",
      message: SIGN_IN_REQUIRED_MESSAGE,
    });
    expect(signIns).toEqual(["u1"]);
    expect(timers.pending.filter((t) => t.kind === "retry")).toHaveLength(0);
  });

  test("an auth failure while running stops the process for sign-in", async () => {
    const { spawn, procs } = fakeSpawner();
    const timers = manualSchedule();
    const signIns: string[] = [];
    supervisor = createSyncSupervisor({
      config,
      onSignInRequired: (userId) => signIns.push(userId),
      spawn,
      schedule: timers.schedule,
      measureUsage: async () => 0,
    });
    await supervisor.start("u1", "vault-0000abcd");
    procs[0]?.emit("Error: Failed to authenticate: Not logged in");
    procs[0]?.emit("Error: Failed to authenticate: Not logged in");
    await settle();
    expect(procs[0]?.signals).toEqual(["SIGTERM"]);
    expect(supervisor.snapshot("u1").state).toBe("sign_in_required");
    expect(signIns).toEqual(["u1"]);
    expect(timers.pending.filter((t) => t.kind === "retry")).toHaveLength(0);
    expect(procs).toHaveLength(1);
  });

  test("the quota check stops sync when the directory grows too big", async () => {
    const { spawn, procs } = fakeSpawner();
    const timers = manualSchedule();
    const usage = [10, 500, 2000];
    supervisor = createSyncSupervisor({
      config,
      onSignInRequired: () => {},
      spawn,
      schedule: timers.schedule,
      measureUsage: async () => usage.shift() ?? 0,
    });
    await supervisor.start("u1", "vault-0000abcd");
    expect(timers.pending.at(-1)).toMatchObject({
      kind: "quota_check",
      delayMs: 60_000,
    });
    timers.fire("quota_check");
    await settle();
    expect(supervisor.snapshot("u1")).toMatchObject({
      state: "running",
      usageBytes: 500,
    });
    timers.fire("quota_check");
    await settle();
    expect(procs[0]?.signals).toEqual(["SIGTERM"]);
    expect(supervisor.snapshot("u1")).toMatchObject({
      state: "over_quota",
      usageBytes: 2000,
    });
    expect(supervisor.snapshot("u1").message).toContain("so sync has stopped");
    expect(timers.pending.filter((t) => t.kind === "retry")).toHaveLength(0);
    expect(procs).toHaveLength(1);
  });

  test("stop sends SIGTERM, waits for exit and reports the given state", async () => {
    const { spawn, procs } = fakeSpawner();
    supervisor = createSyncSupervisor({
      config,
      onSignInRequired: () => {},
      spawn,
      schedule: manualSchedule().schedule,
      measureUsage: async () => 0,
    });
    await supervisor.start("u1", "vault-0000abcd");
    await supervisor.stop("u1");
    expect(procs[0]?.signals).toEqual(["SIGTERM"]);
    expect(supervisor.snapshot("u1").state).toBe("not_connected");
    await supervisor.start("u1", "vault-0000abcd");
    await supervisor.stop("u1", "stopped");
    expect(supervisor.snapshot("u1").state).toBe("stopped");
    expect(audits.map((a) => a.state)).toEqual([
      "running",
      "not_connected",
      "running",
      "stopped",
    ]);
  });

  test("stop escalates to SIGKILL when SIGTERM is ignored", async () => {
    const { spawn, procs } = fakeSpawner({ ignoreTerm: true });
    const timers = manualSchedule();
    supervisor = createSyncSupervisor({
      config,
      onSignInRequired: () => {},
      spawn,
      schedule: timers.schedule,
      measureUsage: async () => 0,
    });
    await supervisor.start("u1", "vault-0000abcd");
    let stopped = false;
    const stopping = supervisor.stop("u1").then(() => {
      stopped = true;
    });
    await settle();
    expect(procs[0]?.signals).toEqual(["SIGTERM"]);
    expect(stopped).toBe(false);
    expect(timers.pending.at(-1)).toMatchObject({
      kind: "kill",
      delayMs: 10_000,
    });
    timers.fire("kill");
    await stopping;
    expect(procs[0]?.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(supervisor.snapshot("u1").state).toBe("not_connected");
  });

  test("stop cancels a pending restart", async () => {
    const { spawn, procs } = fakeSpawner();
    const timers = manualSchedule();
    supervisor = createSyncSupervisor({
      config,
      onSignInRequired: () => {},
      spawn,
      schedule: timers.schedule,
      measureUsage: async () => 0,
    });
    await supervisor.start("u1", "vault-0000abcd");
    procs[0]?.exit(1);
    await settle();
    expect(supervisor.snapshot("u1").state).toBe("restarting");
    await supervisor.stop("u1");
    expect(
      timers.pending.filter((t) => t.kind === "retry" && !t.cancelled),
    ).toHaveLength(0);
    expect(supervisor.snapshot("u1").state).toBe("not_connected");
  });

  test("start on a running user restarts it after the old process exits", async () => {
    const { spawn, procs } = fakeSpawner();
    supervisor = createSyncSupervisor({
      config,
      onSignInRequired: () => {},
      spawn,
      schedule: manualSchedule().schedule,
      measureUsage: async () => 0,
    });
    await supervisor.start("u1", "vault-0000abcd");
    await supervisor.start("u1", "vault-1111abcd");
    expect(procs).toHaveLength(2);
    expect(procs[0]?.signals).toEqual(["SIGTERM"]);
    expect(procs[1]?.input.args[2]).toBe(
      vaultPath(config, "u1", "vault-1111abcd"),
    );
    expect(supervisor.snapshot("u1").state).toBe("running");
  });

  test("stopAll stops every user", async () => {
    const { spawn, procs } = fakeSpawner();
    supervisor = createSyncSupervisor({
      config,
      onSignInRequired: () => {},
      spawn,
      schedule: manualSchedule().schedule,
      measureUsage: async () => 0,
    });
    await supervisor.start("u1", "vault-0000abcd");
    await supervisor.start("u2", "vault-0000abcd");
    await supervisor.stopAll();
    expect(procs.map((p) => p.signals)).toEqual([["SIGTERM"], ["SIGTERM"]]);
    expect(supervisor.snapshot("u1").state).toBe("stopped");
    expect(supervisor.snapshot("u2").state).toBe("stopped");
  });

  test("keeps only the last 50 output lines", async () => {
    const { spawn, procs } = fakeSpawner();
    supervisor = createSyncSupervisor({
      config,
      onSignInRequired: () => {},
      spawn,
      schedule: manualSchedule().schedule,
      measureUsage: async () => 0,
    });
    await supervisor.start("u1", "vault-0000abcd");
    for (let i = 0; i < 120; i += 1) procs[0]?.emit(`line ${i}`);
    const lines = supervisor.recentOutput("u1");
    expect(lines).toHaveLength(50);
    expect(lines[0]).toBe("line 70");
    expect(lines.at(-1)).toBe("line 119");
    expect(audits.every((a) => !JSON.stringify(a).includes("line "))).toBe(
      true,
    );
  });

  test("snapshot times follow the injected clock", async () => {
    const { spawn } = fakeSpawner();
    supervisor = createSyncSupervisor({
      config,
      onSignInRequired: () => {},
      spawn,
      schedule: manualSchedule().schedule,
      measureUsage: async () => 0,
      now: () => Date.parse("2026-12-18T00:00:00.000Z"),
    });
    await supervisor.start("u1", "vault-0000abcd");
    expect(supervisor.snapshot("u1").since).toBe("2026-12-18T00:00:00.000Z");
  });
});

describe("with the fake ob", () => {
  const scenario: FakeObScenario = {
    accounts: [{ email: "ada@example.com", password: "pw-ada" }],
    vaults: [
      {
        id: "v-notes",
        name: "Notes",
        region: "us",
        files: { "Welcome.md": "# Hello", "Folder/Inner.md": "inner" },
      },
    ],
  };

  /** Sign u1 in and connect the vault through the real service. */
  async function connect(
    scenarioOverride: FakeObScenario = scenario,
  ): Promise<{ vaultDir: string; fake: FakeOb }> {
    const fake = createFakeOb(dir, scenario);
    const fullConfig = {
      ...config,
      obCommand: fake.command,
      tmpDir: join(dir, "tmp"),
      deviceName: "notes-mcp",
    };
    config = fullConfig;
    const service = createObsidianService({ config: fullConfig });
    const login = await service.login({
      email: "ada@example.com",
      password: "pw-ada",
    });
    if (login.kind !== "ok") throw new Error(login.kind);
    await service.adoptLogin(login.handle, "u1");
    const result = await service.connectVault("u1", { vaultId: "v-notes" });
    if (result.kind !== "ok") throw new Error(result.kind);
    fake.setScenario(scenarioOverride);
    return { vaultDir: result.vaultDir, fake };
  }

  test("syncs files down, notices server writes, and stops cleanly", async () => {
    const { vaultDir, fake } = await connect();
    supervisor = createSyncSupervisor({ config, onSignInRequired: () => {} });
    await supervisor.start("u1", vaultDir);
    const root = vaultPath(config, "u1", vaultDir);
    await waitFor(() => existsSync(join(root, "Folder", "Inner.md")));
    expect(readFileSync(join(root, "Welcome.md"), "utf8")).toBe("# Hello");
    expect(supervisor.snapshot("u1").state).toBe("running");

    writeFileSync(join(root, "From server.md"), "written by notes-mcp");
    await waitFor(() =>
      fake
        .events()
        .some((e) => e.event === "upload" && e.path === "From server.md"),
    );

    const sync = fake.invocations().find((i) => i.args[0] === "sync");
    expect(sync?.args).toEqual(["sync", "--path", root, "--continuous"]);
    expect(sync?.stdin).toBe("");
    expect(sync?.envKeys).toEqual(["HOME", "LANG", "PATH", "XDG_CONFIG_HOME"]);

    await supervisor.stop("u1");
    expect(fake.events().at(-1)).toMatchObject({ event: "sync_stop" });
    expect(existsSync(join(root, ".obsidian", ".sync.lock"))).toBe(false);
    expect(supervisor.snapshot("u1").state).toBe("not_connected");
  });

  test("an expired session leads to sign_in_required", async () => {
    const { vaultDir } = await connect({
      ...scenario,
      failures: { syncAuthError: true },
    });
    const signIns: string[] = [];
    supervisor = createSyncSupervisor({
      config,
      onSignInRequired: (userId) => signIns.push(userId),
    });
    await supervisor.start("u1", vaultDir);
    await waitFor(
      () => supervisor?.snapshot("u1").state === "sign_in_required",
    );
    expect(signIns).toEqual(["u1"]);
  });

  test("a crashing sync is restarted", async () => {
    const { vaultDir, fake } = await connect({
      ...scenario,
      failures: { syncCrashes: 1 },
    });
    supervisor = createSyncSupervisor({
      config,
      onSignInRequired: () => {},
      backoff: { initialMs: 20 },
    });
    await supervisor.start("u1", vaultDir);
    await waitFor(
      () => fake.events().filter((e) => e.event === "sync_start").length === 2,
    );
    await waitFor(() => supervisor?.snapshot("u1").state === "running");
    expect(audits.map((a) => a.state)).toEqual([
      "running",
      "restarting",
      "running",
    ]);
  });
});
