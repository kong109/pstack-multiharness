import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  WINDOWS_REX_PIPE_NAME_PREFIX,
  WINDOWS_REX_PIPE_URL_PREFIX,
  assertLaunchGuard,
  assertWindowsRexPipeAddress,
  buildRexServerEnv,
  buildToolConfigs,
  buildToolEnv,
  buildWindowsRexPipeAddress,
} from "../tools/lane-parity/env.mjs";
import { ALLOWED_STUB_AGENTS, ParityRefusalError } from "../tools/lane-parity/policy.mjs";
import {
  assertRunOwnedSocket,
  createRexAdapter,
  createShortSocketDir,
} from "../tools/lane-parity/rex.mjs";

const REPO_ROOT = resolve(import.meta.dir, "..");
const STUB_PATH = join(REPO_ROOT, "tools", "lane-parity", "stub-agent.mjs");

const tempDirs = [];

function makeTempDir(prefix) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeServerDirs(root) {
  const dirs = {
    home: join(root, "h"),
    config: join(root, "c"),
    state: join(root, "s"),
    cache: join(root, "k"),
    claude: join(root, "cl"),
    codex: join(root, "cx"),
    grok: join(root, "gr"),
    pi: join(root, "pi"),
    tmp: join(root, "t"),
  };
  for (const d of Object.values(dirs)) {
    mkdirSync(d, { recursive: true });
  }
  return dirs;
}

function makeLaunchFixture(runRoot, { rexServer, rexRunId, platform }) {
  const runDirs = {
    config: join(runRoot, "c"),
    state: join(runRoot, "s"),
    cache: join(runRoot, "k"),
    claude: join(runRoot, "cl"),
    codex: join(runRoot, "cx"),
    grok: join(runRoot, "gr"),
    pi: join(runRoot, "pi"),
    tmp: join(runRoot, "t"),
  };
  const repoDir = join(runRoot, "r");
  const worktreeDir = join(runRoot, "w");
  const socketDir = join(runRoot, "sock");
  for (const d of [...Object.values(runDirs), repoDir, worktreeDir, socketDir]) {
    mkdirSync(d, { recursive: true });
  }
  buildToolConfigs({
    xdgConfigHome: runDirs.config,
    stubPath: STUB_PATH,
    nodePath: process.execPath,
    worktreeDir,
  });
  const laneEntry = join(runRoot, "lane.mjs");
  writeFileSync(laneEntry, "// stub lane entry\n", "utf8");

  const validEnv = buildToolEnv({
    runDirs,
    sourceEnv: { HOME: "/home/tester", PATH: "/usr/bin" },
    rexServer,
    rexSession: "session:run",
    rexBlock: "block:case-1",
  });
  const runCtx = {
    mux: "rex",
    platform,
    rexRunId,
    runPrefix: rexRunId,
    runRoot,
    repoDir,
    worktreeDir,
    ownedDirs: [...Object.values(runDirs), repoDir, worktreeDir],
    rexServer,
    socketDir,
    isRexServerRunning: () => true,
    nodeRoots: [join(runRoot, "node-root")],
    callerRexSession: "session:caller",
    callerRexBlock: "block:caller",
    activeRexSession: "session:run",
    activeRexBlock: "block:case-1",
    allowedAgents: ALLOWED_STUB_AGENTS,
  };

  return {
    baseCall: {
      tool: "lane",
      binaryPath: laneEntry,
      argv: ["list", "--json"],
      cwd: repoDir,
      env: validEnv,
      runCtx,
    },
    validEnv,
    runCtx,
    socketDir,
  };
}

describe("lane-parity Windows Rex named-pipe address construction", () => {
  test("createShortSocketDir builds a run-owned npipe:////./pipe/ address on win32", () => {
    const runId = "lp-deadbeef";
    const sock = createShortSocketDir({ platform: "win32", runId });
    tempDirs.push(sock.socketDir);

    expect(sock.address).toBe(`${WINDOWS_REX_PIPE_URL_PREFIX}${WINDOWS_REX_PIPE_NAME_PREFIX}${runId}`);
    expect(sock.address.startsWith("npipe:////./pipe/")).toBe(true);
    const pipeName = sock.address.slice("npipe:////./pipe/".length);
    expect(pipeName.toLowerCase().startsWith("rex-")).toBe(false);
    expect(pipeName.endsWith(runId)).toBe(true);
    expect(/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(pipeName)).toBe(true);
    expect(sock.runId).toBe(runId);
  });

  test("createShortSocketDir generates a valid runId on win32 when omitted", () => {
    const sock = createShortSocketDir({ platform: "win32" });
    tempDirs.push(sock.socketDir);

    expect(typeof sock.runId).toBe("string");
    expect(sock.runId.length).toBeGreaterThan(0);
    expect(sock.address).toBe(`npipe:////./pipe/${WINDOWS_REX_PIPE_NAME_PREFIX}${sock.runId}`);
    expect(sock.address.slice("npipe:////./pipe/".length).toLowerCase().startsWith("rex-")).toBe(false);
  });

  test("createShortSocketDir keeps unix:// socket address on darwin and linux", () => {
    for (const platform of ["darwin", "linux"]) {
      const sock = createShortSocketDir({ platform, runId: "lp-deadbeef" });
      tempDirs.push(sock.socketDir);
      expect(sock.address).toBe(`unix://${sock.socketPath}`);
    }
  });

  test("buildWindowsRexPipeAddress refuses invalid runId values", () => {
    for (const badRunId of ["", " ", "../escape", "a/b", "a\\b", "a:b", "a.b", "a b", "x".repeat(65), null, undefined]) {
      expect(() => buildWindowsRexPipeAddress(badRunId)).toThrow(ParityRefusalError);
    }
  });
});

describe("lane-parity Windows Rex guard refusal table", () => {
  const runId = "lp-deadbeef";
  const validPipe = `npipe:////./pipe/${WINDOWS_REX_PIPE_NAME_PREFIX}${runId}`;

  const refusalCases = [
    { label: "owner rex- default pipe", address: "npipe:////./pipe/rex-default" },
    { label: "owner rex- numbered pipe", address: "npipe:////./pipe/rex-1234" },
    { label: "owner REX- uppercase pipe", address: "npipe:////./pipe/REX-default" },
    { label: "harness prefix without run id", address: `npipe:////./pipe/${WINDOWS_REX_PIPE_NAME_PREFIX}` },
    { label: "different run id", address: `npipe:////./pipe/${WINDOWS_REX_PIPE_NAME_PREFIX}lp-other999` },
    { label: "run id with trailing suffix", address: `${validPipe}-extra` },
    { label: "unrelated pipe name", address: "npipe:////./pipe/custom-pipe" },
    { label: "pipe path traversal", address: `npipe:////./pipe/../${WINDOWS_REX_PIPE_NAME_PREFIX}${runId}` },
    { label: "pipe subpath", address: `${validPipe}/sub` },
    { label: "npipe host form without //./pipe/", address: `npipe://${WINDOWS_REX_PIPE_NAME_PREFIX}${runId}` },
    { label: "loopback TCP address", address: "tcp://127.0.0.1:7777" },
    { label: "localhost TCP address", address: "tcp://localhost:9999" },
    { label: "Windows drive unix:// address", address: "unix://C:\\temp\\s.sock" },
    { label: "POSIX unix:// address", address: "unix:///tmp/rx1234/s.sock" },
    { label: "empty string address", address: "" },
    { label: "undefined address", address: undefined },
    { label: "null address", address: null },
  ];

  test("assertWindowsRexPipeAddress refuses every invalid Windows address", () => {
    expect(() => assertWindowsRexPipeAddress(validPipe, runId)).not.toThrow();

    for (const { address } of refusalCases) {
      expect(() => assertWindowsRexPipeAddress(address, runId)).toThrow(ParityRefusalError);
    }
    expect(() => assertWindowsRexPipeAddress(validPipe, "")).toThrow(ParityRefusalError);
    expect(() => assertWindowsRexPipeAddress(validPipe, undefined)).toThrow(ParityRefusalError);
  });

  test("assertRunOwnedSocket and createRexAdapter enforce the Windows refusal table", () => {
    const socketDir = makeTempDir("lp-win-sock-");
    expect(() => assertRunOwnedSocket(validPipe, socketDir, { platform: "win32", runId })).not.toThrow();

    const calls = [];
    const adapter = createRexAdapter({
      server: validPipe,
      socketDir,
      platform: "win32",
      runId,
      exec: (_bin, args) => {
        calls.push(args);
        return { code: 0, stdout: JSON.stringify({ sessions: [] }), stderr: "" };
      },
    });
    expect(adapter.collectSessions("caller", "lp-")).toEqual([]);
    expect(calls[0]).toEqual(["--autostart=false", "-S", validPipe, "api", "call", "session.list", "-"]);

    for (const { address } of refusalCases) {
      expect(() =>
        assertRunOwnedSocket(address, socketDir, { platform: "win32", runId }),
      ).toThrow(ParityRefusalError);
      expect(() =>
        createRexAdapter({ server: address, socketDir, platform: "win32", runId }),
      ).toThrow(ParityRefusalError);
    }
    expect(() =>
      assertRunOwnedSocket(validPipe, socketDir, { platform: "win32", runId: "" }),
    ).toThrow(ParityRefusalError);
  });

  test("buildRexServerEnv enforces the Windows refusal table", () => {
    const root = makeTempDir("lp-win-env-");
    const serverDirs = makeServerDirs(root);

    const env = buildRexServerEnv({
      serverDirs,
      rexServer: validPipe,
      platform: "win32",
      runId,
    });
    expect(env.REX_SERVER).toBe(validPipe);

    for (const { address } of refusalCases) {
      expect(() =>
        buildRexServerEnv({ serverDirs, rexServer: address, platform: "win32", runId }),
      ).toThrow(ParityRefusalError);
    }
    expect(() =>
      buildRexServerEnv({ serverDirs, rexServer: validPipe, platform: "win32", runId: "" }),
    ).toThrow(ParityRefusalError);
  });

  test("assertLaunchGuard enforces the Windows refusal table", () => {
    const runRoot = makeTempDir("lp-win-guard-");
    const { baseCall, validEnv, runCtx } = makeLaunchFixture(runRoot, {
      rexServer: validPipe,
      rexRunId: runId,
      platform: "win32",
    });

    expect(() => assertLaunchGuard(baseCall)).not.toThrow();

    for (const { address } of refusalCases) {
      const badEnv = { ...validEnv };
      if (address === undefined) delete badEnv.REX_SERVER;
      else badEnv.REX_SERVER = address;
      expect(() => assertLaunchGuard({ ...baseCall, env: badEnv })).toThrow(ParityRefusalError);
    }

    expect(() =>
      assertLaunchGuard({
        ...baseCall,
        runCtx: { ...runCtx, rexRunId: "", runPrefix: "" },
      }),
    ).toThrow(ParityRefusalError);

    expect(() =>
      assertLaunchGuard({
        ...baseCall,
        runCtx: { ...runCtx, rexServer: `npipe:////./pipe/${WINDOWS_REX_PIPE_NAME_PREFIX}lp-other999` },
      }),
    ).toThrow(ParityRefusalError);
  });

  test("macOS and Linux guards still refuse npipe:// addresses", () => {
    const runRoot = makeTempDir("lp-posix-guard-");
    const serverDirs = makeServerDirs(join(runRoot, "srv"));
    const { baseCall, validEnv, runCtx, socketDir } = makeLaunchFixture(runRoot, {
      rexServer: validPipe,
      rexRunId: runId,
      platform: "darwin",
    });

    for (const platform of ["darwin", "linux"]) {
      expect(() =>
        assertRunOwnedSocket(validPipe, socketDir, { platform, runId }),
      ).toThrow(ParityRefusalError);
      expect(() =>
        buildRexServerEnv({ serverDirs, rexServer: validPipe, platform, runId }),
      ).toThrow(ParityRefusalError);
      expect(() =>
        assertLaunchGuard({ ...baseCall, env: validEnv, runCtx: { ...runCtx, platform } }),
      ).toThrow(ParityRefusalError);
    }
  });
});
