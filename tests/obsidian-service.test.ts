import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOb, type ObRunResult, type ObRunner } from "../src/obsidian/ob";
import { obConfigHome, userDir, vaultPath } from "../src/obsidian/paths";
import {
  classifyLogin,
  classifySetup,
  cleanScratch,
  createObsidianService,
  NETWORK_ERROR_MESSAGE,
  type LoginOutcome,
  type ObsidianServiceConfig,
  type SetupFailure,
} from "../src/obsidian/service";
import type { ObsidianService } from "../src/obsidian/types";
import {
  createFakeOb,
  type FakeOb,
  type FakeObScenario,
} from "./fixtures/fake-ob";

const ALLOWED_ENV = ["HOME", "LANG", "PATH", "XDG_CONFIG_HOME"];

const scenario: FakeObScenario = {
  accounts: [
    { email: "ada@example.com", password: "pw-ada", name: "Ada" },
    { email: "bob@example.com", password: "pw-bob", mfa: "246810" },
  ],
  vaults: [
    {
      id: "v-notes",
      name: "Notes",
      region: "us",
      files: { "Welcome.md": "# Hello" },
    },
    {
      id: "v-secret",
      name: "Secret",
      region: "eu",
      e2ePassword: "e2e-pass",
      files: {},
    },
    { id: "v-shared", name: "Team", region: "eu", shared: true, files: {} },
  ],
};

let dir: string;
let fake: FakeOb;
let config: ObsidianServiceConfig;
let service: ObsidianService;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "notes-mcp-service-"));
  fake = createFakeOb(dir, scenario);
  const dataDir = join(dir, "data");
  config = {
    usersDir: join(dataDir, "users"),
    tmpDir: join(dataDir, "tmp"),
    obCommand: fake.command,
    deviceName: "notes-mcp",
  };
  service = createObsidianService({ config });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Scratch login directories currently present. */
function scratchDirs(): string[] {
  if (!existsSync(config.tmpDir)) return [];
  return readdirSync(config.tmpDir).filter((name) => name.startsWith("login-"));
}

/** Directories named vault-* in a user's directory. */
function vaultDirs(userId: string): string[] {
  const root = userDir(config, userId);
  if (!existsSync(root)) return [];
  return readdirSync(root).filter((name) => name.startsWith("vault-"));
}

/** The user's stored session token path. */
function tokenPath(userId: string): string {
  return join(obConfigHome(config, userId), "obsidian-headless", "auth_token");
}

/** The ob sync config of a vault id for a user. */
function syncConfigPath(userId: string, vaultId: string): string {
  return join(
    obConfigHome(config, userId),
    "obsidian-headless",
    "sync",
    vaultId,
    "config.json",
  );
}

/** Sign a user in through the fake and adopt the session. */
async function signIn(userId: string): Promise<void> {
  const result = await service.login({
    email: "ada@example.com",
    password: "pw-ada",
  });
  if (result.kind !== "ok") throw new Error(`login: ${result.kind}`);
  await service.adoptLogin(result.handle, userId);
}

/** Assert no invocation carried a secret in argv and env was minimal. */
function expectCleanInvocations(...secrets: string[]): void {
  for (const invocation of fake.invocations()) {
    expect(invocation.envKeys).toEqual(ALLOWED_ENV);
    for (const secret of secrets) {
      expect(invocation.args.join(" ")).not.toContain(secret);
    }
  }
}

describe("login", () => {
  test("ok: password on stdin, scratch dir 0700 holding the token", async () => {
    const result = await service.login({
      email: "ada@example.com",
      password: "pw-ada",
    });
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.handle.startsWith(join(config.tmpDir, "login-"))).toBe(true);
    expect(statSync(result.handle).mode & 0o777).toBe(0o700);
    const token = join(result.handle, "obsidian-headless", "auth_token");
    expect(readFileSync(token, "utf8")).toBe("fake-token:ada@example.com");
    const [invocation] = fake.invocations();
    expect(invocation?.args).toEqual(["login", "--email", "ada@example.com"]);
    expect(invocation?.stdin).toBe("pw-ada");
    expectCleanInvocations("pw-ada");
  });

  test("mfa_required when the account has 2FA and no code was given", async () => {
    const result = await service.login({
      email: "bob@example.com",
      password: "pw-bob",
    });
    expect(result).toEqual({ kind: "mfa_required" });
    expect(scratchDirs()).toEqual([]);
  });

  test("mfa_invalid when the code is wrong", async () => {
    const result = await service.login({
      email: "bob@example.com",
      password: "pw-bob",
      mfaCode: "111111",
    });
    expect(result).toEqual({ kind: "mfa_invalid" });
    expect(scratchDirs()).toEqual([]);
  });

  test("ok with the right code", async () => {
    const result = await service.login({
      email: "bob@example.com",
      password: "pw-bob",
      mfaCode: "246810",
    });
    expect(result.kind).toBe("ok");
    expect(fake.invocations()[0]?.args).toEqual([
      "login",
      "--email",
      "bob@example.com",
      "--mfa",
      "246810",
    ]);
    expectCleanInvocations("pw-bob");
  });

  test("invalid_credentials for a wrong password or unknown email", async () => {
    expect(
      await service.login({ email: "ada@example.com", password: "nope" }),
    ).toEqual({ kind: "invalid_credentials" });
    expect(
      await service.login({ email: "eve@example.com", password: "pw-ada" }),
    ).toEqual({ kind: "invalid_credentials" });
    expect(scratchDirs()).toEqual([]);
  });

  test("error when Obsidian can't be reached", async () => {
    fake.setScenario({ ...scenario, failures: { network: true } });
    const result = await service.login({
      email: "ada@example.com",
      password: "pw-ada",
    });
    expect(result).toEqual({ kind: "error", message: NETWORK_ERROR_MESSAGE });
    expect(scratchDirs()).toEqual([]);
  });

  test("error when ob can't be started", async () => {
    const broken = createObsidianService({
      config: { ...config, obCommand: join(dir, "missing-ob") },
    });
    const result = await broken.login({
      email: "ada@example.com",
      password: "pw-ada",
    });
    expect(result.kind).toBe("error");
    expect(scratchDirs()).toEqual([]);
  });

  test("a timeout without a code means a code is needed", async () => {
    const run: ObRunner = async () => ({
      code: 137,
      stdout: "",
      stderr: "",
      timedOut: true,
    });
    const timing = createObsidianService({ config, run });
    expect(
      await timing.login({ email: "bob@example.com", password: "pw-bob" }),
    ).toEqual({ kind: "mfa_required" });
    expect(
      (
        await timing.login({
          email: "bob@example.com",
          password: "pw-bob",
          mfaCode: "1",
        })
      ).kind,
    ).toBe("error");
    expect(scratchDirs()).toEqual([]);
  });

  test("errors never carry the password or ob's stderr", async () => {
    const run: ObRunner = async () => ({
      code: 1,
      stdout: "",
      stderr: "Login failed: something pw-ada",
      timedOut: false,
    });
    const leaky = createObsidianService({ config, run });
    const result = await leaky.login({
      email: "ada@example.com",
      password: "pw-ada",
    });
    expect(result.kind).toBe("error");
    expect(JSON.stringify(result)).not.toContain("pw-ada");
  });
});

describe("classifyLogin", () => {
  const run = (partial: Partial<ObRunResult>): ObRunResult => ({
    code: 0,
    stdout: "",
    stderr: "",
    timedOut: false,
    ...partial,
  });

  test.each<[Partial<ObRunResult>, boolean, boolean, LoginOutcome["kind"]]>([
    [{ code: 0 }, true, false, "ok"],
    [{ code: 0 }, false, false, "mfa_required"],
    [{ code: 0 }, false, true, "mfa_invalid"],
    [{ timedOut: true, code: 137 }, false, false, "mfa_required"],
    [{ timedOut: true, code: 137 }, false, true, "error"],
    [
      { code: 2, stderr: "Login failed: Error: 2FA code is incorrect." },
      false,
      true,
      "mfa_invalid",
    ],
    [
      { code: 2, stderr: "Login failed: Error: Login failed, bad password" },
      false,
      false,
      "invalid_credentials",
    ],
    [
      { code: 2, stderr: "Login failed: TypeError: fetch failed" },
      false,
      false,
      "error",
    ],
    [
      { code: 2, stderr: "Login failed: Error: HTTP Error 503" },
      false,
      false,
      "error",
    ],
    [{ code: 127, stderr: "" }, false, false, "error"],
  ])("%p token=%p code=%p -> %p", (partial, hasToken, mfaGiven, kind) => {
    expect(classifyLogin(run(partial), hasToken, mfaGiven).kind).toBe(kind);
  });
});

describe("adoptLogin and discardLogin", () => {
  test("moves the token into the user's config home with tight modes", async () => {
    const result = await service.login({
      email: "ada@example.com",
      password: "pw-ada",
    });
    if (result.kind !== "ok") throw new Error(result.kind);
    await service.adoptLogin(result.handle, "u1");
    expect(readFileSync(tokenPath("u1"), "utf8")).toBe(
      "fake-token:ada@example.com",
    );
    expect(statSync(tokenPath("u1")).mode & 0o777).toBe(0o600);
    expect(
      statSync(join(obConfigHome(config, "u1"), "obsidian-headless")).mode &
        0o777,
    ).toBe(0o700);
    expect(statSync(obConfigHome(config, "u1")).mode & 0o777).toBe(0o700);
    expect(existsSync(result.handle)).toBe(false);
  });

  test("replacing a session signs the previous one out first", async () => {
    await signIn("u1");
    const second = await service.login({
      email: "bob@example.com",
      password: "pw-bob",
      mfaCode: "246810",
    });
    if (second.kind !== "ok") throw new Error(second.kind);
    await service.adoptLogin(second.handle, "u1");
    expect(readFileSync(tokenPath("u1"), "utf8")).toBe(
      "fake-token:bob@example.com",
    );
    expect(fake.events()).toEqual([
      { event: "signout", token: "fake-token:ada@example.com" },
    ]);
    const logout = fake.invocations().find((i) => i.args[0] === "logout");
    expect(logout?.args).toEqual(["logout"]);
    expect(statSync(tokenPath("u1")).mode & 0o777).toBe(0o600);
    expect(scratchDirs()).toEqual([]);
  });

  test("rejects handles that are not scratch logins", async () => {
    mkdirSync(config.tmpDir, { recursive: true });
    const outside = join(dir, "login-abc");
    mkdirSync(outside);
    for (const handle of [
      outside,
      join(config.tmpDir, "..", "login-abc"),
      join(config.tmpDir, "other"),
      config.tmpDir,
      join(config.tmpDir, "login-0123456789abcdef01234567", ".."),
    ]) {
      await expect(service.adoptLogin(handle, "u1")).rejects.toThrow();
      await expect(service.discardLogin(handle)).rejects.toThrow();
    }
    expect(existsSync(outside)).toBe(true);
    expect(existsSync(config.tmpDir)).toBe(true);
  });

  test("rejects unsafe user ids", async () => {
    const result = await service.login({
      email: "ada@example.com",
      password: "pw-ada",
    });
    if (result.kind !== "ok") throw new Error(result.kind);
    await expect(
      service.adoptLogin(result.handle, "../evil"),
    ).rejects.toThrow();
    await expect(service.adoptLogin(result.handle, "")).rejects.toThrow();
  });

  test("discardLogin removes the scratch directory", async () => {
    const result = await service.login({
      email: "ada@example.com",
      password: "pw-ada",
    });
    if (result.kind !== "ok") throw new Error(result.kind);
    await service.discardLogin(result.handle);
    expect(existsSync(result.handle)).toBe(false);
  });
});

describe("listRemoteVaults", () => {
  test("lists owned and shared vaults", async () => {
    await signIn("u1");
    expect(await service.listRemoteVaults("u1")).toEqual({
      kind: "ok",
      vaults: [
        { id: "v-notes", name: "Notes", region: "us", shared: false },
        { id: "v-secret", name: "Secret", region: "eu", shared: false },
        { id: "v-shared", name: "Team", region: "eu", shared: true },
      ],
    });
    expectCleanInvocations("pw-ada");
  });

  test("sign_in_required without a session", async () => {
    expect(await service.listRemoteVaults("u1")).toEqual({
      kind: "sign_in_required",
    });
  });

  test("sign_in_required when the session has expired", async () => {
    await signIn("u1");
    fake.setScenario({ ...scenario, failures: { expiredSession: true } });
    expect(await service.listRemoteVaults("u1")).toEqual({
      kind: "sign_in_required",
    });
  });

  test("error when Obsidian can't be reached", async () => {
    await signIn("u1");
    fake.setScenario({ ...scenario, failures: { network: true } });
    expect(await service.listRemoteVaults("u1")).toEqual({
      kind: "error",
      message: NETWORK_ERROR_MESSAGE,
    });
  });

  test("error on unparseable output", async () => {
    const run: ObRunner = async () => ({
      code: 0,
      stdout: "not json",
      stderr: "",
      timedOut: false,
    });
    const odd = createObsidianService({ config, run });
    expect((await odd.listRemoteVaults("u1")).kind).toBe("error");
  });
});

describe("connectVault", () => {
  test("sets up and configures a standard vault in a new directory", async () => {
    await signIn("u1");
    const result = await service.connectVault("u1", { vaultId: "v-notes" });
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.vaultName).toBe("Notes");
    expect(result.vaultDir).toMatch(/^vault-[0-9a-f]{8}$/);
    const path = vaultPath(config, "u1", result.vaultDir);
    expect(statSync(path).isDirectory()).toBe(true);
    const syncConfig = JSON.parse(
      readFileSync(syncConfigPath("u1", "v-notes"), "utf8"),
    );
    expect(syncConfig.vaultPath).toBe(path);
    expect(syncConfig.allowTypes).toEqual(["image", "pdf"]);
    expect(syncConfig.allowSpecialFiles).toBeUndefined();
    expect(syncConfig.deviceName).toBe("notes-mcp");
    const setup = fake.invocations().find((i) => i.args[0] === "sync-setup");
    expect(setup?.args).toEqual([
      "sync-setup",
      "--vault",
      "v-notes",
      "--path",
      path,
      "--device-name",
      "notes-mcp",
    ]);
    expect(setup?.stdin).toBe("");
    const configure = fake
      .invocations()
      .find((i) => i.args[0] === "sync-config");
    expect(configure?.args).toEqual([
      "sync-config",
      "--path",
      path,
      "--file-types",
      "image,pdf",
      "--configs",
      "",
      "--device-name",
      "notes-mcp",
    ]);
    expectCleanInvocations();
  });

  test("e2e_password_required when no password was given", async () => {
    await signIn("u1");
    expect(await service.connectVault("u1", { vaultId: "v-secret" })).toEqual({
      kind: "e2e_password_required",
    });
    expect(vaultDirs("u1")).toEqual([]);
    expect(existsSync(syncConfigPath("u1", "v-secret"))).toBe(false);
  });

  test("e2e_password_invalid when the password is wrong", async () => {
    await signIn("u1");
    expect(
      await service.connectVault("u1", {
        vaultId: "v-secret",
        e2ePassword: "wrong",
      }),
    ).toEqual({ kind: "e2e_password_invalid" });
    expect(vaultDirs("u1")).toEqual([]);
    expectCleanInvocations("wrong");
  });

  test("ok with the right password, piped on stdin", async () => {
    await signIn("u1");
    const result = await service.connectVault("u1", {
      vaultId: "v-secret",
      e2ePassword: "e2e-pass",
    });
    expect(result).toMatchObject({ kind: "ok", vaultName: "Secret" });
    const setup = fake.invocations().find((i) => i.args[0] === "sync-setup");
    expect(setup?.stdin).toBe("e2e-pass");
    expectCleanInvocations("e2e-pass", "pw-ada");
  });

  test("not_found for an unknown vault, without running setup", async () => {
    await signIn("u1");
    expect(await service.connectVault("u1", { vaultId: "v-nope" })).toEqual({
      kind: "not_found",
    });
    expect(fake.invocations().some((i) => i.args[0] === "sync-setup")).toBe(
      false,
    );
    expect(vaultDirs("u1")).toEqual([]);
  });

  test("not_found when setup reports the vault missing", async () => {
    const run: ObRunner = async (input) =>
      input.args[0] === "sync-setup"
        ? {
            code: 3,
            stdout: "",
            stderr: `Vault "v-notes" not found.`,
            timedOut: false,
          }
        : runOb(input);
    await signIn("u1");
    const flaky = createObsidianService({ config, run });
    expect(await flaky.connectVault("u1", { vaultId: "v-notes" })).toEqual({
      kind: "not_found",
    });
    expect(vaultDirs("u1")).toEqual([]);
  });

  test("sign_in_required without a session", async () => {
    expect(await service.connectVault("u1", { vaultId: "v-notes" })).toEqual({
      kind: "sign_in_required",
    });
  });

  test("error when Obsidian can't be reached", async () => {
    await signIn("u1");
    fake.setScenario({ ...scenario, failures: { network: true } });
    expect(await service.connectVault("u1", { vaultId: "v-notes" })).toEqual({
      kind: "error",
      message: NETWORK_ERROR_MESSAGE,
    });
    expect(vaultDirs("u1")).toEqual([]);
  });

  test("a failed sync-config unlinks and removes the new directory", async () => {
    const run: ObRunner = async (input) =>
      input.args[0] === "sync-config"
        ? {
            code: 1,
            stdout: "",
            stderr: "Config update failed: x",
            timedOut: false,
          }
        : runOb(input);
    await signIn("u1");
    const flaky = createObsidianService({ config, run });
    const result = await flaky.connectVault("u1", { vaultId: "v-notes" });
    expect(result.kind).toBe("error");
    expect(vaultDirs("u1")).toEqual([]);
    expect(existsSync(syncConfigPath("u1", "v-notes"))).toBe(false);
    expect(fake.invocations().some((i) => i.args[0] === "sync-unlink")).toBe(
      true,
    );
  });

  test("leaves the current vault alone", async () => {
    await signIn("u1");
    const first = await service.connectVault("u1", { vaultId: "v-notes" });
    if (first.kind !== "ok") throw new Error(first.kind);
    writeFileSync(
      join(vaultPath(config, "u1", first.vaultDir), "keep.md"),
      "x",
    );
    await service.connectVault("u1", { vaultId: "v-secret" });
    expect(vaultDirs("u1")).toEqual([first.vaultDir]);
    expect(
      existsSync(join(vaultPath(config, "u1", first.vaultDir), "keep.md")),
    ).toBe(true);
  });
});

describe("classifySetup", () => {
  const run = (partial: Partial<ObRunResult>): ObRunResult => ({
    code: 2,
    stdout: "",
    stderr: "",
    timedOut: false,
    ...partial,
  });

  test.each<[Partial<ObRunResult>, SetupFailure["kind"] | null]>([
    [{ code: 0 }, null],
    [
      { stderr: `No account logged in. Run "ob login" first.` },
      "sign_in_required",
    ],
    [{ code: 3, stderr: `Vault "x" not found.` }, "not_found"],
    [{ stderr: "Password not provided." }, "e2e_password_required"],
    [
      { stderr: "Failed to validate password. Error: nope" },
      "e2e_password_invalid",
    ],
    [
      { stderr: "Failed to validate password. TypeError: fetch failed" },
      "error",
    ],
    [{ code: 1, stderr: "Setup failed: TypeError: fetch failed" }, "error"],
    [
      { code: 1, stderr: "Setup failed: Error: Not logged in" },
      "sign_in_required",
    ],
    [{ timedOut: true, code: 137 }, "error"],
  ])("%p -> %p", (partial, kind) => {
    expect(classifySetup(run(partial))?.kind ?? null).toBe(kind);
  });
});

describe("disconnectVault", () => {
  test("unlinks and deletes the vault directory", async () => {
    await signIn("u1");
    const result = await service.connectVault("u1", { vaultId: "v-notes" });
    if (result.kind !== "ok") throw new Error(result.kind);
    await service.disconnectVault("u1", result.vaultDir);
    expect(existsSync(vaultPath(config, "u1", result.vaultDir))).toBe(false);
    expect(existsSync(syncConfigPath("u1", "v-notes"))).toBe(false);
    expect(existsSync(tokenPath("u1"))).toBe(true);
  });

  test("still deletes the directory when unlink fails", async () => {
    await signIn("u1");
    const path = vaultPath(config, "u1", "vault-0000abcd");
    mkdirSync(path);
    await service.disconnectVault("u1", "vault-0000abcd");
    expect(existsSync(path)).toBe(false);
  });

  test("rejects names that are not vault directories", async () => {
    await signIn("u1");
    for (const name of ["ob", "../u2", "vault-../x", ".", "", "vault-a/b"]) {
      await expect(service.disconnectVault("u1", name)).rejects.toThrow();
    }
    expect(existsSync(obConfigHome(config, "u1"))).toBe(true);
  });
});

describe("deleteUserData", () => {
  test("signs out and removes everything of the user", async () => {
    await signIn("u1");
    await signIn("u2");
    await service.connectVault("u1", { vaultId: "v-notes" });
    await service.deleteUserData("u1");
    expect(existsSync(userDir(config, "u1"))).toBe(false);
    expect(existsSync(userDir(config, "u2"))).toBe(true);
    expect(fake.events()).toEqual([
      { event: "signout", token: "fake-token:ada@example.com" },
    ]);
  });

  test("works for a user with no directory", async () => {
    await service.deleteUserData("nobody");
    expect(existsSync(userDir(config, "nobody"))).toBe(false);
  });

  test("rejects unsafe user ids", async () => {
    await expect(service.deleteUserData("..")).rejects.toThrow();
    await expect(service.deleteUserData("")).rejects.toThrow();
  });
});

describe("cleanScratch", () => {
  test("removes login scratch dirs older than ten minutes", async () => {
    mkdirSync(config.tmpDir, { recursive: true });
    const old = join(config.tmpDir, "login-old");
    const fresh = join(config.tmpDir, "login-fresh");
    const other = join(config.tmpDir, "keep-me");
    for (const path of [old, fresh, other]) mkdirSync(path);
    const elevenMinutesAgo = (Date.now() - 11 * 60 * 1000) / 1000;
    utimesSync(old, elevenMinutesAgo, elevenMinutesAgo);
    utimesSync(other, elevenMinutesAgo, elevenMinutesAgo);
    expect(await cleanScratch(config)).toBe(1);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(other)).toBe(true);
  });

  test("copes with a missing tmp directory", async () => {
    expect(await cleanScratch(config)).toBe(0);
  });
});
