import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isAuthFailure,
  isNetworkFailure,
  obEnvironment,
  runOb,
} from "../src/obsidian/ob";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "notes-mcp-ob-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("isAuthFailure", () => {
  test.each([
    `No account logged in. Run "ob login" first.`,
    "Failed to list vaults: Error: Not logged in",
    "Failed to list vaults: Error: HTTP Error 401",
    "Setup failed: Error: HTTP Error 403",
    "Error: Failed to authenticate: Not logged in",
    "Error: invalid token",
    "Unauthorized",
    "Your session has expired",
  ])("recognises %p", (text) => {
    expect(isAuthFailure(text)).toBe(true);
  });

  test.each([
    "Login failed: Error: Login failed, incorrect email or password.",
    "Login failed: TypeError: fetch failed",
    "Another sync instance is already running for this vault.",
    "Password not provided.",
    "Sync failed: Error: Simulated crash",
    "",
  ])("ignores %p", (text) => {
    expect(isAuthFailure(text)).toBe(false);
  });
});

describe("isNetworkFailure", () => {
  test.each([
    "TypeError: fetch failed",
    "Error: getaddrinfo ENOTFOUND api.obsidian.md",
    "Error: getaddrinfo EAI_AGAIN api.obsidian.md",
    "connect ECONNREFUSED 1.2.3.4:443",
    "read ECONNRESET",
    "connect ETIMEDOUT 1.2.3.4:443",
    "connect ENETUNREACH",
    "socket hang up",
    "Error: HTTP Error 502",
    "Error: HTTP Error 429",
    "UND_ERR_CONNECT_TIMEOUT",
  ])("recognises %p", (text) => {
    expect(isNetworkFailure(text)).toBe(true);
  });

  test.each([
    "Error: HTTP Error 401",
    "Password not provided.",
    "Login failed: Error: Login failed, incorrect email or password.",
    "",
  ])("ignores %p", (text) => {
    expect(isNetworkFailure(text)).toBe(false);
  });
});

describe("obEnvironment", () => {
  test("carries only PATH, HOME, XDG_CONFIG_HOME and LANG", () => {
    const env = obEnvironment("/data/users/u1/ob");
    expect(Object.keys(env).sort()).toEqual([
      "HOME",
      "LANG",
      "PATH",
      "XDG_CONFIG_HOME",
    ]);
    expect(env.HOME).toBe("/data/users/u1/ob");
    expect(env.XDG_CONFIG_HOME).toBe("/data/users/u1/ob");
    expect(env.LANG).toBe("C.UTF-8");
  });
});

describe("runOb", () => {
  test("runs with a minimal environment and creates the config home 0700", async () => {
    process.env.NOTES_MCP_SHOULD_NOT_LEAK = "secret";
    try {
      const configHome = join(dir, "users", "u1", "ob");
      const result = await runOb({
        command: "/usr/bin/env",
        configHome,
        args: [],
        timeoutMs: 5000,
      });
      expect(result.code).toBe(0);
      expect(result.timedOut).toBe(false);
      const env = Object.fromEntries(
        result.stdout
          .trim()
          .split("\n")
          .map((line) => [
            line.split("=")[0],
            line.slice(line.indexOf("=") + 1),
          ]),
      );
      expect(Object.keys(env).sort()).toEqual([
        "HOME",
        "LANG",
        "PATH",
        "XDG_CONFIG_HOME",
      ]);
      expect(env.HOME).toBe(configHome);
      expect(env.XDG_CONFIG_HOME).toBe(configHome);
      expect(statSync(configHome).mode & 0o777).toBe(0o700);
    } finally {
      delete process.env.NOTES_MCP_SHOULD_NOT_LEAK;
    }
  });

  test("tightens an existing config home to 0700", async () => {
    const configHome = join(dir, "loose");
    mkdirSync(configHome, { mode: 0o755 });
    await runOb({
      command: "/bin/true",
      configHome,
      args: [],
      timeoutMs: 5000,
    });
    expect(statSync(configHome).mode & 0o777).toBe(0o700);
  });

  test("pipes stdin and closes it", async () => {
    const result = await runOb({
      command: "/bin/cat",
      configHome: join(dir, "ob"),
      args: [],
      stdin: "hunter2",
      timeoutMs: 5000,
    });
    expect(result).toEqual({
      code: 0,
      stdout: "hunter2",
      stderr: "",
      timedOut: false,
    });
  });

  test("closes stdin when there is none, so prompts end", async () => {
    const result = await runOb({
      command: "/bin/cat",
      configHome: join(dir, "ob"),
      args: [],
      timeoutMs: 5000,
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.timedOut).toBe(false);
  });

  test("reports the exit code and stderr", async () => {
    const result = await runOb({
      command: "/bin/sh",
      configHome: join(dir, "ob"),
      args: ["-c", "echo out; echo oops >&2; exit 3"],
      timeoutMs: 5000,
    });
    expect(result).toEqual({
      code: 3,
      stdout: "out\n",
      stderr: "oops\n",
      timedOut: false,
    });
  });

  test("kills the process on timeout", async () => {
    const started = Date.now();
    const result = await runOb({
      command: "/bin/sleep",
      configHome: join(dir, "ob"),
      args: ["30"],
      timeoutMs: 200,
    });
    expect(result.timedOut).toBe(true);
    expect(result.code).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  test("reports a missing executable without throwing", async () => {
    const result = await runOb({
      command: join(dir, "no-such-ob"),
      configHome: join(dir, "ob"),
      args: ["login"],
      timeoutMs: 5000,
    });
    expect(result.code).toBe(127);
    expect(result.timedOut).toBe(false);
  });
});
