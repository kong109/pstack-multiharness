import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  ALLOWED_SYSTEM_SHELLS,
  WINDOWS_PATHEXT,
  WINDOWS_REX_PIPE_NAME_PREFIX,
  WINDOWS_REX_PIPE_URL_PREFIX,
  WINDOWS_REX_SERVER_ENV_ALLOWLIST,
  WINDOWS_TOOL_ENV_ALLOWLIST,
  assertAllowedShell,
  assertLaunchGuard,
  assertWindowsRexPipeAddress,
  buildRexServerEnv,
  buildToolConfigs,
  buildToolEnv,
  buildWindowsRexPipeAddress,
  getWindowsComspec,
  getWindowsSystemPathDirs,
  getWindowsSystemShells,
  readSourceEnv,
  resolveWindowsSystemRoot,
} from "../tools/lane-parity/env.mjs";
import { ALLOWED_STUB_AGENTS, ParityRefusalError } from "../tools/lane-parity/policy.mjs";
import {
  assertRunOwnedSocket,
  createRexAdapter,
  createShortSocketDir,
  verifyRexPaneIsolation,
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

const FAKE_WIN_SYSTEM_ROOT = "C:\\Windows";
const fakeWinDirExists = (p) => {
  if (typeof p !== "string") return false;
  const lower = p.toLowerCase();
  return (
    lower === "c:\\windows" ||
    lower === "c:\\windows\\system32" ||
    lower === "c:\\windows\\system32\\wbem" ||
    lower === "c:\\windows\\system32\\windowspowershell\\v1.0"
  );
};

function makeLaunchFixture(runRoot, { rexServer, rexRunId, platform, sourceEnv, dirExists }) {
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

  const isWin = platform === "win32";
  const effectiveDirExists = dirExists ?? (isWin ? fakeWinDirExists : undefined);
  const defaultSourceEnv = isWin
    ? {
        HOME: runRoot,
        SYSTEMROOT: FAKE_WIN_SYSTEM_ROOT,
        PATH: `${FAKE_WIN_SYSTEM_ROOT}\\System32;${FAKE_WIN_SYSTEM_ROOT}`,
      }
    : { HOME: "/home/tester", PATH: "/usr/bin" };

  const validEnv = buildToolEnv({
    runDirs,
    sourceEnv: sourceEnv ?? defaultSourceEnv,
    rexServer,
    rexSession: "session:run",
    rexBlock: "block:case-1",
    platform,
    ...(effectiveDirExists ? { dirExists: effectiveDirExists } : {}),
  });
  const runCtx = {
    mux: "rex",
    platform,
    ...(effectiveDirExists ? { dirExists: effectiveDirExists } : {}),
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
    runDirs,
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
      serverEnv: { SYSTEMROOT: FAKE_WIN_SYSTEM_ROOT },
      platform: "win32",
      runId,
      dirExists: fakeWinDirExists,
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
        createRexAdapter({
          server: address,
          socketDir,
          serverEnv: { SYSTEMROOT: FAKE_WIN_SYSTEM_ROOT },
          platform: "win32",
          runId,
          dirExists: fakeWinDirExists,
        }),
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
      sourceEnv: { SYSTEMROOT: FAKE_WIN_SYSTEM_ROOT },
      platform: "win32",
      runId,
      dirExists: fakeWinDirExists,
    });
    expect(env.REX_SERVER).toBe(validPipe);

    for (const { address } of refusalCases) {
      expect(() =>
        buildRexServerEnv({
          serverDirs,
          rexServer: address,
          sourceEnv: { SYSTEMROOT: FAKE_WIN_SYSTEM_ROOT },
          platform: "win32",
          runId,
          dirExists: fakeWinDirExists,
        }),
      ).toThrow(ParityRefusalError);
    }
    expect(() =>
      buildRexServerEnv({
        serverDirs,
        rexServer: validPipe,
        sourceEnv: { SYSTEMROOT: FAKE_WIN_SYSTEM_ROOT },
        platform: "win32",
        runId: "",
        dirExists: fakeWinDirExists,
      }),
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

describe("lane-parity closed per-OS shell, SystemRoot, PATH, and env refusal tables (#356)", () => {
  const runId = "lp-win356";
  const validPipe = `npipe:////./pipe/${WINDOWS_REX_PIPE_NAME_PREFIX}${runId}`;
  const defaultWinShell = `${FAKE_WIN_SYSTEM_ROOT}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
  const cmdWinShell = `${FAKE_WIN_SYSTEM_ROOT}\\System32\\cmd.exe`;

  const invalidSystemRoots = [
    { label: "missing SYSTEMROOT", value: undefined },
    { label: "empty SYSTEMROOT", value: "" },
    { label: "relative path", value: "Windows" },
    { label: "dot-relative path", value: ".\\Windows" },
    { label: "drive-relative path", value: "C:Windows" },
    { label: "root-relative backslash path", value: "\\Windows" },
    { label: "POSIX path", value: "/usr/bin" },
    { label: "UNC path", value: "\\\\server\\share\\Windows" },
    { label: "traversal segment", value: "C:\\Windows\\..\\Windows" },
    { label: "PATH delimiter injection", value: "C:\\Windows;C:\\Evil" },
    { label: "empty interior segment", value: "C:\\Windows\\\\Sub" },
    { label: "non-existent absolute drive path", value: "Z:\\DoesNotExist" },
  ];

  const windowsRefusedShells = [
    { label: "POSIX /bin/sh on Windows", shell: "/bin/sh" },
    { label: "POSIX /bin/bash on Windows", shell: "/bin/bash" },
    { label: "POSIX /bin/zsh on Windows", shell: "/bin/zsh" },
    { label: "pwsh.exe under user profile", shell: "C:\\Users\\tester\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe" },
    { label: "pwsh.exe under scoop profile", shell: "C:\\Users\\tester\\scoop\\shims\\pwsh.exe" },
    { label: "pwsh.exe under Program Files", shell: "C:\\Program Files\\PowerShell\\7\\pwsh.exe" },
    { label: "shell directly under SystemRoot (outside System32)", shell: `${FAKE_WIN_SYSTEM_ROOT}\\cmd.exe` },
    { label: "shell under SysWOW64 (outside System32)", shell: `${FAKE_WIN_SYSTEM_ROOT}\\SysWOW64\\cmd.exe` },
    { label: "shell under arbitrary drive dir", shell: "C:\\Tools\\cmd.exe" },
    { label: "non-shell binary in System32", shell: `${FAKE_WIN_SYSTEM_ROOT}\\System32\\notepad.exe` },
    { label: "traversal into System32", shell: `${FAKE_WIN_SYSTEM_ROOT}\\System32\\..\\System32\\cmd.exe` },
    { label: "empty shell", shell: "" },
    { label: "undefined shell", shell: undefined },
  ];

  const posixRefusedWindowsShells = [
    { label: "Windows PowerShell on POSIX", shell: defaultWinShell },
    { label: "Windows cmd.exe on POSIX", shell: cmdWinShell },
  ];

  test("refusal table: missing, relative, or non-existent SystemRoot refuses startup everywhere on win32", () => {
    const root = makeTempDir("lp-win356-root-");
    const serverDirs = makeServerDirs(join(root, "srv"));
    const { baseCall, validEnv, runDirs, socketDir } = makeLaunchFixture(join(root, "run"), {
      rexServer: validPipe,
      rexRunId: runId,
      platform: "win32",
    });

    for (const { value } of invalidSystemRoots) {
      const sourceEnv = value === undefined ? {} : { SYSTEMROOT: value };

      expect(() =>
        resolveWindowsSystemRoot(sourceEnv, { dirExists: fakeWinDirExists }),
      ).toThrow(ParityRefusalError);

      expect(() =>
        buildRexServerEnv({
          serverDirs,
          rexServer: validPipe,
          sourceEnv,
          platform: "win32",
          runId,
          dirExists: fakeWinDirExists,
        }),
      ).toThrow(ParityRefusalError);

      expect(() =>
        buildToolEnv({
          runDirs,
          sourceEnv,
          rexServer: validPipe,
          rexSession: "session:run",
          rexBlock: "block:case-1",
          platform: "win32",
          dirExists: fakeWinDirExists,
        }),
      ).toThrow(ParityRefusalError);

      expect(() =>
        createRexAdapter({
          server: validPipe,
          socketDir,
          serverEnv: sourceEnv,
          platform: "win32",
          runId,
          dirExists: fakeWinDirExists,
        }),
      ).toThrow(ParityRefusalError);

      const badEnv = { ...validEnv };
      if (value === undefined) delete badEnv.SYSTEMROOT;
      else badEnv.SYSTEMROOT = value;
      expect(() => assertLaunchGuard({ ...baseCall, env: badEnv })).toThrow(ParityRefusalError);
    }
  });

  test("refusal table: Windows refuses POSIX shells, pwsh.exe under profile, and shells outside System32", () => {
    const root = makeTempDir("lp-win356-shells-");
    const serverDirs = makeServerDirs(join(root, "srv"));
    const { baseCall, validEnv, runDirs, socketDir } = makeLaunchFixture(join(root, "run"), {
      rexServer: validPipe,
      rexRunId: runId,
      platform: "win32",
    });

    for (const { shell } of windowsRefusedShells) {
      expect(() =>
        assertAllowedShell(shell, { platform: "win32", systemRoot: FAKE_WIN_SYSTEM_ROOT }),
      ).toThrow(ParityRefusalError);

      const badEnv = { ...validEnv };
      if (shell === undefined) delete badEnv.SHELL;
      else badEnv.SHELL = shell;
      expect(() => assertLaunchGuard({ ...baseCall, env: badEnv })).toThrow(ParityRefusalError);

      if (shell !== undefined) {
        expect(() =>
          createRexAdapter({
            server: validPipe,
            socketDir,
            serverEnv: { SYSTEMROOT: FAKE_WIN_SYSTEM_ROOT, SHELL: shell },
            platform: "win32",
            runId,
            dirExists: fakeWinDirExists,
          }),
        ).toThrow(ParityRefusalError);
      }

      const clampedServerEnv = buildRexServerEnv({
        serverDirs,
        rexServer: validPipe,
        sourceEnv: { SYSTEMROOT: FAKE_WIN_SYSTEM_ROOT, SHELL: shell },
        platform: "win32",
        runId,
        dirExists: fakeWinDirExists,
      });
      expect(clampedServerEnv.SHELL).toBe(defaultWinShell);

      const clampedToolEnv = buildToolEnv({
        runDirs,
        sourceEnv: { SYSTEMROOT: FAKE_WIN_SYSTEM_ROOT, PATH: `${FAKE_WIN_SYSTEM_ROOT}\\System32`, SHELL: shell },
        rexServer: validPipe,
        rexSession: "session:run",
        rexBlock: "block:case-1",
        platform: "win32",
        dirExists: fakeWinDirExists,
      });
      expect(clampedToolEnv.SHELL).toBe(defaultWinShell);
    }
  });

  test("refusal table: Windows refuses TEMP/TMP outside the run and passed-through COMSPEC/PATHEXT/WINDIR", () => {
    const root = makeTempDir("lp-win356-env-");
    const outside = makeTempDir("lp-win356-outside-");
    const serverDirs = makeServerDirs(join(root, "srv"));
    const { baseCall, validEnv, runDirs } = makeLaunchFixture(join(root, "run"), {
      rexServer: validPipe,
      rexRunId: runId,
      platform: "win32",
    });

    const poisonedSource = {
      SYSTEMROOT: FAKE_WIN_SYSTEM_ROOT,
      WINDIR: "C:\\EvilWinDir",
      COMSPEC: "C:\\Users\\owner\\evil-cmd.exe",
      PATHEXT: ".EXE;.EVIL",
      TEMP: outside,
      TMP: outside,
      PATH: `${FAKE_WIN_SYSTEM_ROOT}\\System32`,
      PSMODULEPATH: "C:\\Users\\owner\\Documents\\PowerShell\\Modules",
    };

    const serverEnv = buildRexServerEnv({
      serverDirs,
      rexServer: validPipe,
      sourceEnv: poisonedSource,
      platform: "win32",
      runId,
      dirExists: fakeWinDirExists,
    });
    expect(serverEnv.SYSTEMROOT).toBe(FAKE_WIN_SYSTEM_ROOT);
    expect(serverEnv.WINDIR).toBe(FAKE_WIN_SYSTEM_ROOT);
    expect(serverEnv.COMSPEC).toBe(cmdWinShell);
    expect(serverEnv.PATHEXT).toBe(WINDOWS_PATHEXT);
    expect(serverEnv.TEMP).toBe(serverDirs.tmp);
    expect(serverEnv.TMP).toBe(serverDirs.tmp);
    expect(serverEnv.PSMODULEPATH).toBeUndefined();
    for (const key of Object.keys(serverEnv)) {
      expect(WINDOWS_REX_SERVER_ENV_ALLOWLIST.has(key)).toBe(true);
    }

    const toolEnv = buildToolEnv({
      runDirs,
      sourceEnv: poisonedSource,
      rexServer: validPipe,
      rexSession: "session:run",
      rexBlock: "block:case-1",
      platform: "win32",
      dirExists: fakeWinDirExists,
    });
    expect(toolEnv.SYSTEMROOT).toBe(FAKE_WIN_SYSTEM_ROOT);
    expect(toolEnv.WINDIR).toBe(FAKE_WIN_SYSTEM_ROOT);
    expect(toolEnv.COMSPEC).toBe(cmdWinShell);
    expect(toolEnv.PATHEXT).toBe(WINDOWS_PATHEXT);
    expect(toolEnv.TEMP).toBe(runDirs.tmp);
    expect(toolEnv.TMP).toBe(runDirs.tmp);
    expect(toolEnv.PSMODULEPATH).toBeUndefined();
    for (const key of Object.keys(toolEnv)) {
      expect(WINDOWS_TOOL_ENV_ALLOWLIST.has(key)).toBe(true);
    }

    const guardRefusalOverrides = [
      { label: "TEMP outside run", patch: { TEMP: outside } },
      { label: "TMP outside run", patch: { TMP: outside } },
      { label: "missing TEMP", patch: { TEMP: undefined } },
      { label: "passed-through COMSPEC", patch: { COMSPEC: "C:\\Users\\owner\\evil-cmd.exe" } },
      { label: "missing COMSPEC", patch: { COMSPEC: undefined } },
      { label: "passed-through PATHEXT", patch: { PATHEXT: ".EXE;.EVIL" } },
      { label: "mismatched WINDIR", patch: { WINDIR: "C:\\EvilWinDir" } },
      { label: "unlisted Windows env var", patch: { PSMODULEPATH: "C:\\Modules" } },
      { label: "POSIX PATH entry on Windows", patch: { PATH: "/usr/bin" } },
      { label: "UNC PATH entry on Windows", patch: { PATH: "\\\\attacker\\share" } },
      { label: "drive-relative PATH entry on Windows", patch: { PATH: "\\Windows\\System32" } },
    ];
    for (const { patch } of guardRefusalOverrides) {
      const badEnv = { ...validEnv };
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined) delete badEnv[k];
        else badEnv[k] = v;
      }
      expect(() => assertLaunchGuard({ ...baseCall, env: badEnv })).toThrow(ParityRefusalError);
    }
  });

  test("refusal table: POSIX refuses Windows shells and Windows-only environment keys", () => {
    const root = makeTempDir("lp-posix356-");

    for (const platform of ["darwin", "linux"]) {
      const platformRoot = join(root, platform);
      const socketDir = join(platformRoot, "sock");
      mkdirSync(socketDir, { recursive: true });
      const posixServer = `unix://${join(socketDir, "s.sock")}`;
      const { baseCall, validEnv } = makeLaunchFixture(platformRoot, {
        rexServer: posixServer,
        rexRunId: runId,
        platform,
      });
      expect(() => assertLaunchGuard(baseCall)).not.toThrow();

      for (const { shell } of posixRefusedWindowsShells) {
        expect(() => assertAllowedShell(shell, { platform })).toThrow(ParityRefusalError);
        expect(() =>
          assertLaunchGuard({ ...baseCall, env: { ...validEnv, SHELL: shell } }),
        ).toThrow(ParityRefusalError);
        expect(() =>
          createRexAdapter({
            server: posixServer,
            socketDir,
            serverEnv: { SHELL: shell },
            platform,
          }),
        ).toThrow(ParityRefusalError);
      }

      for (const winKey of ["SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP"]) {
        expect(() =>
          assertLaunchGuard({ ...baseCall, env: { ...validEnv, [winKey]: "x" } }),
        ).toThrow(ParityRefusalError);
      }

      expect(() =>
        assertLaunchGuard({ ...baseCall, env: { ...validEnv, PATH: `${FAKE_WIN_SYSTEM_ROOT}\\System32` } }),
      ).toThrow(ParityRefusalError);
    }

    expect([...ALLOWED_SYSTEM_SHELLS]).toEqual(["/bin/zsh", "/bin/bash", "/bin/sh"]);
  });

  test("Windows happy path: case-insensitive allowed shells, Windows system PATH dirs, and session.create command without -l", () => {
    const root = makeTempDir("lp-win356-ok-");
    const serverDirs = makeServerDirs(join(root, "srv"));
    const socketDir = makeTempDir("lp-win356-sock-");

    const sourceUpper = readSourceEnv({ SystemRoot: "C:\\WINDOWS" }, { platform: "win32" });
    expect(sourceUpper.SYSTEMROOT).toBe("C:\\WINDOWS");
    expect(readSourceEnv({ systemroot: "C:\\Windows", Path: "C:\\Windows\\System32" }, { platform: "win32" })).toMatchObject({
      SYSTEMROOT: "C:\\Windows",
      PATH: "C:\\Windows\\System32",
    });
    for (const posixPlatform of ["darwin", "linux"]) {
      const posixSource = readSourceEnv({ Path: "/bin", SystemRoot: "C:\\Windows" }, { platform: posixPlatform });
      expect(posixSource.PATH).toBeUndefined();
      expect("SYSTEMROOT" in posixSource).toBe(false);
    }

    const serverEnvDefault = buildRexServerEnv({
      serverDirs,
      rexServer: validPipe,
      sourceEnv: { SYSTEMROOT: FAKE_WIN_SYSTEM_ROOT },
      platform: "win32",
      runId,
      dirExists: fakeWinDirExists,
    });
    expect(serverEnvDefault.SHELL).toBe(defaultWinShell);
    expect(serverEnvDefault.COMSPEC).toBe(getWindowsComspec(FAKE_WIN_SYSTEM_ROOT));
    expect(serverEnvDefault.PATH.split(";")).toEqual(getWindowsSystemPathDirs(FAKE_WIN_SYSTEM_ROOT));
    expect(getWindowsSystemShells(FAKE_WIN_SYSTEM_ROOT)).toEqual([defaultWinShell, cmdWinShell]);

    const serverEnvCmdLower = buildRexServerEnv({
      serverDirs,
      rexServer: validPipe,
      sourceEnv: {
        SYSTEMROOT: FAKE_WIN_SYSTEM_ROOT,
        SHELL: "c:\\windows\\system32\\cmd.exe",
      },
      platform: "win32",
      runId,
      dirExists: fakeWinDirExists,
    });
    expect(serverEnvCmdLower.SHELL).toBe(cmdWinShell);

    const payloads = [];
    const psAdapter = createRexAdapter({
      server: validPipe,
      socketDir,
      serverEnv: serverEnvDefault,
      platform: "win32",
      runId,
      dirExists: fakeWinDirExists,
      exec: (_bin, _args, opts) => {
        const body = JSON.parse(opts.input);
        payloads.push(body);
        return {
          code: 0,
          stdout: JSON.stringify({ session_id: "s1", window_id: "w1", block_id: "b1" }),
          stderr: "",
        };
      },
    });
    psAdapter.createSession("lp-356", "C:\\temp\\r");
    psAdapter.createCasePane("s1", "case-0", "C:\\temp\\r");

    expect(payloads[0].initial_windows[0].layout.block.options.command).toEqual([
      defaultWinShell,
      "-NoLogo",
      "-NoProfile",
    ]);
    expect(payloads[1].layout.block.options.command).toEqual([
      defaultWinShell,
      "-NoLogo",
      "-NoProfile",
    ]);

    const cmdPayloads = [];
    const cmdAdapter = createRexAdapter({
      server: validPipe,
      socketDir,
      serverEnv: serverEnvCmdLower,
      platform: "win32",
      runId,
      dirExists: fakeWinDirExists,
      exec: (_bin, _args, opts) => {
        cmdPayloads.push(JSON.parse(opts.input));
        return {
          code: 0,
          stdout: JSON.stringify({ session_id: "s2", window_id: "w2", block_id: "b2" }),
          stderr: "",
        };
      },
    });
    cmdAdapter.createSession("lp-356", "C:\\temp\\r");
    expect(cmdPayloads[0].initial_windows[0].layout.block.options.command).toEqual([cmdWinShell]);

    expect(resolveWindowsSystemRoot({ SYSTEMROOT: "C:\\\\" }, { dirExists: (p) => p === "C:\\" })).toBe("C:\\");
    expect(resolveWindowsSystemRoot({ systemroot: FAKE_WIN_SYSTEM_ROOT }, { dirExists: fakeWinDirExists })).toBe(FAKE_WIN_SYSTEM_ROOT);
    expect(getWindowsSystemPathDirs("C:\\")[1]).toBe("C:\\");
  });

  test("verifyRexPaneIsolation cmd.exe branch uses newline-delimited commands with no trailing echo spaces and defined checks", async () => {
    const root = makeTempDir("lp-win356-cmd-probe-");
    const probeDir = join(root, "probe");
    const serverEnv = {
      HOME: join(root, "h"),
      XDG_CONFIG_HOME: join(root, "c"),
      XDG_STATE_HOME: join(root, "s"),
      XDG_CACHE_HOME: join(root, "k"),
      REX_SERVER: validPipe,
      GIT_CONFIG_GLOBAL: join(root, "c", "gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
      SHELL: cmdWinShell,
    };

    const written = [];
    const fakeAdapter = {
      createSession: () => ({ sessionId: "s1" }),
      createCasePane: () => ({ sessionId: "s1", windowId: "w1", blockId: "b1" }),
      resetSessions: () => {},
      blockCall: (_blockId, method, args) => {
        if (method === "write") {
          written.push(args.data);
          writeFileSync(
            join(probeDir, "pane-isolation.env"),
            [
              `HOME=${serverEnv.HOME}`,
              `XDG_CONFIG_HOME=${serverEnv.XDG_CONFIG_HOME}`,
              `XDG_STATE_HOME=${serverEnv.XDG_STATE_HOME}`,
              `XDG_CACHE_HOME=${serverEnv.XDG_CACHE_HOME}`,
              `REX_SERVER=${serverEnv.REX_SERVER}`,
              `GIT_CONFIG_GLOBAL=${serverEnv.GIT_CONFIG_GLOBAL}`,
              `GIT_CONFIG_NOSYSTEM=${serverEnv.GIT_CONFIG_NOSYSTEM}`,
              "WORKREX=",
              "LANE=",
            ].join("\r\n") + "\r\n",
            "utf8",
          );
        }
        return {};
      },
    };

    const report = await verifyRexPaneIsolation({
      rexAdapter: fakeAdapter,
      serverEnv,
      probeDir,
      prefix: "356",
      platform: "win32",
    });
    expect(report.REX_SERVER).toBe(validPipe);
    expect(report.WORKREX).toBe("");
    expect(report.LANE).toBe("");

    expect(written.length).toBe(1);
    const lines = written[0].split("\r\n").filter(Boolean);
    expect(lines.some((line) => line.includes("where workrex"))).toBe(true);
    expect(lines.some((line) => line.includes("where lane"))).toBe(true);
    expect(lines.some((line) => line.startsWith("if defined _LP_W >> "))).toBe(true);
    expect(lines.some((line) => line.startsWith("if not defined _LP_W >> "))).toBe(true);
    expect(lines.some((line) => line.startsWith("if defined _LP_L >> "))).toBe(true);
    expect(lines.some((line) => line.startsWith("if not defined _LP_L >> "))).toBe(true);
    for (const line of lines) {
      if (line.includes("echo ")) {
        expect(line.endsWith(" ")).toBe(false);
        expect(line).not.toMatch(/echo [^&]+ &/);
      }
      if (line.includes("%_LP_W%") || line.includes("%_LP_L%")) {
        expect(line).not.toMatch(/[()]/);
      }
    }
  });
});
