import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { USAGE, parseCliArgs, runParity } from "../tools/lane-parity.mjs";
import { ParityRefusalError } from "../tools/lane-parity/policy.mjs";
import { DEFAULT_TOOL_TIMEOUT_MS } from "../tools/lane-parity/runner.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = join(REPO_ROOT, "tools", "lane-parity.mjs");

const tempDirs = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = "lp-timeout-test-") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function createFakeRex() {
  let paneCounter = 0;
  return {
    createSession(label, cwd) {
      return {
        sessionId: "session:11111111-1111-1111-1111-111111111111",
        label,
        cwd,
        initWindowId: "window:22222222-2222-2222-2222-222222222222",
        initBlockId: "block:33333333-3333-3333-3333-333333333333",
      };
    },
    createCasePane(sessionId, label, cwd) {
      paneCounter += 1;
      const hex = String(paneCounter).padStart(12, "0");
      return {
        sessionId,
        label,
        cwd,
        windowId: `window:44444444-4444-4444-4444-${hex}`,
        blockId: `block:55555555-5555-5555-5555-${hex}`,
      };
    },
    collectSessions() {
      return [];
    },
    resetSessions() {},
  };
}

function runGit(args, cwd) {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout;
}

function createBareScratchRepo(baseDir) {
  const bareDir = join(baseDir, "scratch-repo.git");
  const seedDir = join(baseDir, "seed");
  mkdirSync(bareDir, { recursive: true });
  mkdirSync(seedDir, { recursive: true });
  runGit(["init", "--bare", "-b", "main", bareDir], baseDir);
  runGit(["init", "-b", "main", seedDir], baseDir);
  runGit(["config", "user.name", "Parity Test"], seedDir);
  runGit(["config", "user.email", "parity@example.test"], seedDir);
  runGit(["config", "commit.gpgsign", "false"], seedDir);
  writeFileSync(join(seedDir, "README.md"), "# scratch\n", "utf8");
  runGit(["add", "README.md"], seedDir);
  runGit(["commit", "-m", "initial"], seedDir);
  runGit(["remote", "add", "origin", bareDir], seedDir);
  runGit(["push", "-u", "origin", "main"], seedDir);
  return bareDir;
}

function setupHostFixture(mux = "rex") {
  const root = makeTempDir("lp-timeout-host-");
  const bareRepo = createBareScratchRepo(root);
  const fakeHostHome = join(root, "host-home");
  const fakeHostProjects = join(root, "host-projects");
  const opConfigDir = join(root, "op-config", "lane");
  const opWxConfigDir = join(root, "op-config", "workrex");
  const binDir = join(root, "local-bins");

  mkdirSync(fakeHostHome, { recursive: true });
  mkdirSync(fakeHostProjects, { recursive: true });
  mkdirSync(opConfigDir, { recursive: true });
  mkdirSync(opWxConfigDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const laneEntryPath = join(binDir, "lane.mjs");
  writeFileSync(laneEntryPath, "// fake lane\n", "utf8");

  const laneCfgYaml = [
    "parity:",
    `  repo: ${JSON.stringify(bareRepo)}`,
    "hosts:",
    "  linux-host:",
    '    os: "linux"',
    `    projects: ${JSON.stringify(fakeHostProjects)}`,
    '    rex: "linux-host"',
    '    herdr: "linux-host"',
  ].join("\n");
  writeFileSync(join(opConfigDir, "config.yaml"), `${laneCfgYaml}\n`, "utf8");

  const opWxConfigPath = join(opWxConfigDir, "config.yaml");
  writeFileSync(opWxConfigPath, "remotes: {}\n", "utf8");

  const rawDriver = createTestDriver({
    id: mux,
    env: { ...process.env, HOME: fakeHostHome },
  });
  const driver = {
    ...rawDriver,
    async exec(host, argv, opts) {
      if (Array.isArray(argv) && argv[0] === "rex") {
        if (argv.includes("session.list")) {
          return { code: 0, stdout: JSON.stringify({ sessions: [] }), stderr: "" };
        }
        return { code: 0, stdout: "{}", stderr: "" };
      }
      if (Array.isArray(argv) && (argv[0] === "herdr" || argv[0] === "tuios" || argv[0] === "tmux")) {
        return { code: 0, stdout: "", stderr: "" };
      }
      return rawDriver.exec(host, argv, opts);
    },
  };

  const baseExecCommand = (cmd, args, opts = {}) => {
    const res = spawnSync(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      encoding: "utf8",
      timeout: opts.timeoutMs ?? 30_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (res.error) throw res.error;
    return { code: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
  };

  return {
    root,
    opConfigDir,
    opWxConfigPath,
    laneEntryPath,
    driver,
    baseExecCommand,
  };
}

function setupLocalFixture() {
  const dir = makeTempDir("lp-timeout-local-");
  const laneEntryPath = join(dir, "lane.mjs");
  writeFileSync(laneEntryPath, "// fake lane\n", "utf8");
  const fakeRexBin = join(dir, "rex");
  writeFileSync(fakeRexBin, "#!/bin/sh\nexit 0\n", "utf8");
  chmodSync(fakeRexBin, 0o755);
  return { dir, laneEntryPath };
}

describe("lane-parity toolTimeoutMs defaults and CLI validation", () => {
  test("local run keeps the 30_000 ms default timeout for setup and main tool calls", async () => {
    expect(DEFAULT_TOOL_TIMEOUT_MS).toBe(30_000);
    const { dir, laneEntryPath } = setupLocalFixture();
    const seenTimeouts = [];

    const res = await runParity({
      only: "lane",
      cases: [
        {
          name: "local-default-timeout",
          command: "list",
          setup: [["{tool}", "list"]],
          argv: ["list"],
          compare: ["exit"],
        },
      ],
      laneEntry: { path: laneEntryPath, exists: true },
      rex: createFakeRex(),
      startRexServer: async ({ socketInfo }) => ({
        address: socketInfo.address,
        socketDir: socketInfo.socketDir,
        env: { REX_SERVER: socketInfo.address },
        isAlive: () => true,
        async stop() {},
      }),
      sourceEnv: { HOME: dir, PATH: "/usr/bin:/bin" },
      execTool: async ({ timeoutMs }) => {
        seenTimeouts.push(timeoutMs);
        return { code: 0, stdout: "ok\n", stderr: "" };
      },
    });

    expect(res.exitCode).toBe(0);
    expect(seenTimeouts).toEqual([30_000, 30_000]);
  });

  test("--host run raises default timeout above 30_000 ms (90_000 ms for non-herdr)", async () => {
    const fx = setupHostFixture("rex");
    const seenTimeouts = [];

    const res = await runParity({
      host: "linux-host",
      only: "lane",
      cases: [
        {
          name: "host-rex-default-timeout",
          command: "remote",
          setup: [["{tool}", "remote", "doctor", "{host}"]],
          argv: ["remote", "doctor", "{host}"],
          compare: ["exit"],
        },
      ],
      laneEntry: { path: fx.laneEntryPath, exists: true },
      rex: createFakeRex(),
      driver: fx.driver,
      operatorConfigDir: fx.opConfigDir,
      operatorWorkrexConfigPath: fx.opWxConfigPath,
      execCommand: fx.baseExecCommand,
      execTool: async ({ timeoutMs }) => {
        seenTimeouts.push(timeoutMs);
        return { code: 0, stdout: "ok\n", stderr: "" };
      },
    });

    expect(res.exitCode).toBe(0);
    expect(seenTimeouts).toEqual([90_000, 90_000]);
  }, 15_000);

  test("--host --mux herdr uses the common 90_000 ms remote host default timeout", async () => {
    const fx = setupHostFixture("herdr");
    const seenTimeouts = [];

    const res = await runParity({
      host: "linux-host",
      mux: "herdr",
      only: "lane",
      cases: [
        {
          name: "host-herdr-default-timeout",
          command: "remote",
          setup: [["{tool}", "remote", "doctor", "{host}"]],
          argv: ["remote", "doctor", "{host}"],
          compare: ["exit"],
        },
      ],
      laneEntry: { path: fx.laneEntryPath, exists: true },
      rex: createFakeRex(),
      driver: fx.driver,
      operatorConfigDir: fx.opConfigDir,
      operatorWorkrexConfigPath: fx.opWxConfigPath,
      execCommand: fx.baseExecCommand,
      execTool: async ({ timeoutMs }) => {
        seenTimeouts.push(timeoutMs);
        return { code: 0, stdout: "ok\n", stderr: "" };
      },
    });

    expect(res.exitCode).toBe(0);
    expect(seenTimeouts).toEqual([90_000, 90_000]);
  }, 15_000);

  test("explicit toolTimeoutMs overrides both local and --host --mux herdr defaults", async () => {
    const { dir, laneEntryPath } = setupLocalFixture();
    const localSeen = [];

    const localRes = await runParity({
      only: "lane",
      toolTimeoutMs: 45_000,
      cases: [{ name: "local-override", command: "list", setup: [], argv: ["list"], compare: ["exit"] }],
      laneEntry: { path: laneEntryPath, exists: true },
      rex: createFakeRex(),
      startRexServer: async ({ socketInfo }) => ({
        address: socketInfo.address,
        socketDir: socketInfo.socketDir,
        env: { REX_SERVER: socketInfo.address },
        isAlive: () => true,
        async stop() {},
      }),
      sourceEnv: { HOME: dir, PATH: "/usr/bin:/bin" },
      execTool: async ({ timeoutMs }) => {
        localSeen.push(timeoutMs);
        return { code: 0, stdout: "ok\n", stderr: "" };
      },
    });
    expect(localRes.exitCode).toBe(0);
    expect(localSeen).toEqual([45_000]);

    const fx = setupHostFixture("herdr");
    const hostSeen = [];
    const hostRes = await runParity({
      host: "linux-host",
      mux: "herdr",
      only: "lane",
      toolTimeoutMs: 180_000,
      cases: [
        {
          name: "host-herdr-override",
          command: "remote",
          setup: [],
          argv: ["remote", "doctor", "{host}"],
          compare: ["exit"],
        },
      ],
      laneEntry: { path: fx.laneEntryPath, exists: true },
      rex: createFakeRex(),
      driver: fx.driver,
      operatorConfigDir: fx.opConfigDir,
      operatorWorkrexConfigPath: fx.opWxConfigPath,
      execCommand: fx.baseExecCommand,
      execTool: async ({ timeoutMs }) => {
        hostSeen.push(timeoutMs);
        return { code: 0, stdout: "ok\n", stderr: "" };
      },
    });
    expect(hostRes.exitCode).toBe(0);
    expect(hostSeen).toEqual([180_000]);
  }, 15_000);

  test("parseCliArgs accepts valid --tool-timeout-ms forms and USAGE documents the flag", () => {
    expect(USAGE).toContain("--tool-timeout-ms");

    expect(parseCliArgs(["--tool-timeout-ms", "120000"])).toMatchObject({
      toolTimeoutMs: 120_000,
    });
    expect(parseCliArgs(["--tool-timeout-ms=90000", "--host", "linux-host", "--mux", "herdr"])).toMatchObject({
      toolTimeoutMs: 90_000,
      host: "linux-host",
      mux: "herdr",
    });
    expect(parseCliArgs(["--tool-timeout-ms", "600000"])).toMatchObject({
      toolTimeoutMs: 600_000,
    });
    expect(parseCliArgs(["--tool-timeout-ms", "1"])).toMatchObject({
      toolTimeoutMs: 1,
    });
  });

  test("parseCliArgs refuses invalid or out-of-bounds --tool-timeout-ms values", () => {
    const invalidValues = ["0", "-1", "-30000", "abc", "120ms", "12.5", "1e5", "Infinity", "NaN", "600001", "999999999"];
    for (const raw of invalidValues) {
      for (const argv of [
        ["--tool-timeout-ms", raw],
        [`--tool-timeout-ms=${raw}`],
      ]) {
        let caught = null;
        try {
          parseCliArgs(argv);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(ParityRefusalError);
        expect(caught.code).toBe("invalid-timeout");
      }
    }

    for (const argv of [["--tool-timeout-ms"], ["--tool-timeout-ms", "--strict"], ["--tool-timeout-ms="]]) {
      let caught = null;
      try {
        parseCliArgs(argv);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ParityRefusalError);
      expect(caught.code).toBe("missing-flag-value");
    }
  });

  test("runParity refuses invalid or out-of-bounds toolTimeoutMs values", async () => {
    const invalidValues = [0, -1, -30_000, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1.5, "120000", 600_001, Number.MAX_SAFE_INTEGER];
    for (const bad of invalidValues) {
      let caught = null;
      try {
        await runParity({ cases: [], toolTimeoutMs: bad });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ParityRefusalError);
      expect(caught.code).toBe("invalid-timeout");
    }
  });

  test("CLI subprocess documents --tool-timeout-ms in --help and exits 2 on invalid values", () => {
    const helpRes = spawnSync("node", [CLI_PATH, "--help"], { encoding: "utf8" });
    expect(helpRes.error).toBeUndefined();
    expect(helpRes.status).toBe(0);
    expect(helpRes.stdout).toContain("--tool-timeout-ms");

    for (const badArgs of [
      ["--tool-timeout-ms", "0"],
      ["--tool-timeout-ms", "-50"],
      ["--tool-timeout-ms", "abc"],
      ["--tool-timeout-ms", "999999999"],
    ]) {
      const res = spawnSync("node", [CLI_PATH, ...badArgs], { encoding: "utf8" });
      expect(res.error).toBeUndefined();
      expect(res.status).toBe(2);
      expect(res.stderr).toContain("Error:");
    }
  });
});
