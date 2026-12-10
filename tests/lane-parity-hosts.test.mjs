import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter as PATH_DELIMITER, join } from "node:path";

import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { parseYaml } from "../plugins/pstack/skills/lane/scripts/lib/yaml.mjs";
import { parseCliArgs, runParity } from "../tools/lane-parity.mjs";
import { expandCase } from "../tools/lane-parity/cases.mjs";
import { ParityLeakError, compareFacts, detectLeakage, formatCaseLine } from "../tools/lane-parity/compare.mjs";
import { cases as addCases } from "../tools/lane-parity/cases/add.mjs";
import {
  assertLaunchGuard,
  buildToolConfigs,
  buildToolEnv,
  resolveMuxBinary,
} from "../tools/lane-parity/env.mjs";
import {
  assertWorkrexHostNodeRoot,
  buildHostLaneTable,
  cleanupHostRun,
  cleanupHostSlot,
  closePrefixedHostSessions,
  collectHostFacts,
  killLocalMatchingProcesses,
  loadHostTarget,
  prepareHostRun,
  prepareHostWorkrexSlot,
  resolveScratchRepoUrl,
  resolveWorkrexPinName,
  restoreHostShim,
  stopHostBackgroundProcesses,
} from "../tools/lane-parity/hosts.mjs";
import {
  caseNeedsAgentState,
  createDriverSessionAdapter,
  extractPrefixedSessionCandidates,
  injectMuxFlag,
  pathBase,
  resolveCaseAgentKind,
  resolveMuxServerEnv,
} from "../tools/lane-parity/mux.mjs";
import { normalizeString, normalizeValue } from "../tools/lane-parity/normalize.mjs";
import { ParityRefusalError, validateAgentConfigs } from "../tools/lane-parity/policy.mjs";

const MACHO_64_LE_HEADER = [0xcf, 0xfa, 0xed, 0xfe, 0x00, 0x00, 0x00, 0x00];

const tempDirs = [];
const restorePermissions = [];

afterEach(() => {
  for (const { path, mode } of restorePermissions.splice(0).reverse()) {
    try {
      chmodSync(path, mode);
    } catch {
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = "lp-host-test-") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function writeFakeNativeBinary(filePath) {
  writeFileSync(filePath, Buffer.from(MACHO_64_LE_HEADER));
  chmodSync(filePath, 0o755);
  return filePath;
}

function createFakeRex() {
  let paneCounter = 0;
  const adapter = {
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
  return adapter;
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

function createBareScratchRepo(baseDir, name = "scratch-repo.git") {
  const bareDir = join(baseDir, name);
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
  runGit(["checkout", "-b", "other-branch"], seedDir);
  writeFileSync(join(seedDir, "other.txt"), "keep me\n", "utf8");
  runGit(["add", "other.txt"], seedDir);
  runGit(["commit", "-m", "other branch"], seedDir);
  runGit(["push", "origin", "other-branch"], seedDir);

  return bareDir;
}

function setupHostFixture({
  includeWorkrexRemote = true,
  includeHostBinary = true,
  shimMode = "existing",
  shimContent = "#!/bin/sh\necho 'workrex 1.2.3'\n",
  shimPerms = 0o750,
  operatorNodeRootRel = "~/.workrex-node",
  workrexRemoteExtra = "",
  hostOs = "linux",
  hostName = "linux-host",
  hostMuxMappings = { rex: "linux-host", herdr: "linux-host" },
  parityRepo = null,
} = {}) {
  const root = makeTempDir("lp-host-fix-");
  const bareRepo = parityRepo ?? createBareScratchRepo(root);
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

  const workrexBin = writeFakeNativeBinary(join(binDir, "workrex"));
  const laneEntryPath = join(binDir, "lane.mjs");
  writeFileSync(laneEntryPath, "// fake lane\n", "utf8");

  const resolvedOpNodeRoot =
    operatorNodeRootRel.startsWith("~/")
      ? join(fakeHostHome, operatorNodeRootRel.slice(2))
      : operatorNodeRootRel;
  if (includeHostBinary) {
    const opBinDir = join(resolvedOpNodeRoot, "bin");
    mkdirSync(opBinDir, { recursive: true });
    const hostPin = join(opBinDir, "workrex-1.2.3");
    writeFileSync(hostPin, "#!/bin/sh\necho 'workrex 1.2.3'\n", "utf8");
    chmodSync(hostPin, 0o755);
  }

  const shimPath = join(fakeHostHome, ".local", "bin", "workrex");
  if (shimMode === "existing") {
    mkdirSync(join(fakeHostHome, ".local", "bin"), { recursive: true });
    writeFileSync(shimPath, shimContent, "utf8");
    chmodSync(shimPath, shimPerms);
  }

  const muxYaml = Object.entries(hostMuxMappings)
    .map(([k, v]) => `    ${k}: ${JSON.stringify(v)}`)
    .join("\n");
  const laneCfgYaml = [
    "parity:",
    `  repo: ${JSON.stringify(bareRepo)}`,
    "hosts:",
    `  ${hostName}:`,
    `    os: ${JSON.stringify(hostOs)}`,
    `    projects: ${JSON.stringify(fakeHostProjects)}`,
    muxYaml,
  ].join("\n");
  writeFileSync(join(opConfigDir, "config.yaml"), `${laneCfgYaml}\n`, "utf8");

  const opWxConfigPath = join(opWxConfigDir, "config.yaml");
  if (includeWorkrexRemote) {
    const wxYaml = [
      "remotes:",
      `  ${hostName}:`,
      '    ssh: "host-a.example"',
      `    path: ${JSON.stringify(operatorNodeRootRel)}`,
      '    isolation: "container"',
      workrexRemoteExtra,
    ]
      .filter(Boolean)
      .join("\n");
    writeFileSync(opWxConfigPath, `${wxYaml}\n`, "utf8");
  } else {
    writeFileSync(opWxConfigPath, "remotes: {}\n", "utf8");
  }

  const rawDriver = createTestDriver({
    id: "rex",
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
      if (Array.isArray(argv) && (argv[0] === "herdr" || argv[0] === "tuios")) {
        return { code: 1, stdout: "", stderr: "intercepted in test fixture" };
      }
      return rawDriver.exec(host, argv, opts);
    },
  };

  const baseExecCommand = (cmd, args, opts = {}) => {
    if (cmd === workrexBin && args[0] === "--version") {
      return { code: 0, stdout: "workrex 1.2.3\n", stderr: "" };
    }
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
    bareRepo,
    fakeHostHome,
    fakeHostProjects,
    opConfigDir,
    opWxConfigPath,
    workrexBin,
    laneEntryPath,
    shimPath,
    resolvedOpNodeRoot,
    driver,
    baseExecCommand,
  };
}

describe("CLI parsing, prefix formatting, and {host} selection", () => {
  test("parseCliArgs parses --host, --mux, and --only lane", () => {
    const parsed = parseCliArgs([
      "--host",
      "linux-host",
      "--mux=herdr",
      "--only",
      "lane",
      "--prefix",
      "probe-85-",
    ]);
    expect(parsed).toMatchObject({
      host: "linux-host",
      mux: "herdr",
      only: "lane",
      prefix: "probe-85-",
    });
  });

  test("{host} expands in argv, setup, and written files; host vs local case skipping works", async () => {
    const expanded = expandCase(
      {
        name: "host-expand",
        command: "add",
        setup: [
          ["write", "notes.txt", "target={host} prefix={prefix}\n"],
          ["{tool}", "add", "--remote", "{host}", "{prefix}-a"],
        ],
        argv: ["status", "--json", "{prefix}-a"],
        compare: ["exit"],
      },
      { prefix: "p-1234", host: "host-a" },
    );
    expect(expanded.setup[0]).toEqual(["write", "notes.txt", "target=host-a prefix=p-1234\n"]);
    expect(expanded.setup[1]).toEqual(["{tool}", "add", "--remote", "host-a", "p-1234-a"]);
    expect(expanded.argv).toEqual(["status", "--json", "p-1234-a"]);

    const fx = setupHostFixture();
    const cases = [
      {
        name: "local-only-case",
        command: "list",
        setup: [],
        argv: ["list"],
        compare: ["exit"],
      },
      {
        name: "remote-host-case",
        command: "remote",
        setup: [],
        argv: ["remote", "doctor", "{host}"],
        compare: ["exit"],
      },
    ];

    const localRun = await runParity({
      cases,
      only: "lane",
      laneEntry: { path: fx.laneEntryPath, exists: true },
      rex: createFakeRex(),
      execTool: async () => ({ code: 0, stdout: "ok\n", stderr: "" }),
      prefix: "probe-85-",
    });
    expect(localRun.runPrefix).toMatch(/^probe-85-[0-9a-f]{8}$/);
    expect(localRun.runPrefix).not.toContain("--");
    expect(localRun.results.find((r) => r.name === "remote-host-case")).toMatchObject({
      status: "skip",
      reason: "remote {host} case; requires --host",
    });
    expect(localRun.results.find((r) => r.name === "local-only-case")?.status).toBe("lane");

    const seenArgvs = [];
    const seenStateDirs = [];
    const hostRun = await runParity({
      cases,
      host: "linux-host",
      only: "lane",
      laneEntry: { path: fx.laneEntryPath, exists: true },
      rex: createFakeRex(),
      driver: fx.driver,
      operatorConfigDir: fx.opConfigDir,
      operatorWorkrexConfigPath: fx.opWxConfigPath,
      execCommand: fx.baseExecCommand,
      execTool: async ({ argv, env }) => {
        seenArgvs.push(argv);
        seenStateDirs.push(env.XDG_STATE_HOME);
        return { code: 0, stdout: "ok\n", stderr: "" };
      },
      prefix: "probe-85",
    });
    expect(hostRun.runPrefix).toMatch(/^probe-85-[0-9a-f]{8}$/);
    expect(hostRun.results.find((r) => r.name === "local-only-case")).toMatchObject({
      status: "skip",
      reason: "local case; skipped under --host",
    });
    expect(hostRun.results.find((r) => r.name === "remote-host-case")?.status).toBe("lane");
    expect(seenArgvs).toEqual([["remote", "doctor", "linux-host"]]);
    expect(Buffer.byteLength(seenStateDirs[0], "utf8")).toBeLessThanOrEqual(64);
  });
});

describe("host config and boundary refusals", () => {
  test("refuses missing parity.repo, unknown host, missing mux mapping, and missing Workrex remote", async () => {
    const repoRoot = makeTempDir("lp-cfg-refuse-");

    await expect(
      loadHostTarget({
        hostName: "host-a",
        mux: "rex",
        repoRoot,
        laneConfig: { hosts: { "host-a": { os: "linux", projects: "/srv/p", rex: "host-a" } }, parity: { repo: null } },
      }),
    ).rejects.toThrow(/parity\.repo/);

    await expect(
      loadHostTarget({
        hostName: "missing-host",
        mux: "rex",
        repoRoot,
        laneConfig: { hosts: { "host-a": { os: "linux", projects: "/srv/p", rex: "host-a" } }, parity: { repo: "example/scratch-repo" } },
      }),
    ).rejects.toMatchObject({ code: "unknown-host" });

    await expect(
      loadHostTarget({
        hostName: "host-a",
        mux: "herdr",
        repoRoot,
        laneConfig: { hosts: { "host-a": { os: "linux", projects: "/srv/p", rex: "host-a" } }, parity: { repo: "example/scratch-repo" } },
      }),
    ).rejects.toMatchObject({ code: "missing-host-mux" });

    const emptyWx = join(repoRoot, "wx.yaml");
    writeFileSync(emptyWx, "remotes: {}\n", "utf8");
    await expect(
      loadHostTarget({
        hostName: "host-a",
        mux: "rex",
        repoRoot,
        needsWorkrex: true,
        operatorWorkrexConfigPath: emptyWx,
        laneConfig: { hosts: { "host-a": { os: "linux", projects: "/srv/p", rex: "host-a" } }, parity: { repo: "example/scratch-repo" } },
      }),
    ).rejects.toMatchObject({ code: "missing-workrex-remote" });
  });

  test("Windows-like host without Workrex remote succeeds with --only lane and supports Windows agent paths", async () => {
    validateAgentConfigs(
      {
        claude: {
          type: "claude",
          command: "exec",
          args: [
            "env",
            "CLAUDE_CONFIG_DIR=.lane-parity-agent/claude",
            "C:\\Program Files\\nodejs\\node.exe",
            "C:\\Users\\dev\\projects\\lp-1\\_stub\\lane-parity\\stub-agent.mjs",
            "--agent",
            "claude",
            "--",
          ],
          env: {},
        },
      },
      {
        nodePath: "C:\\Program Files\\nodejs\\node.exe",
        stubPath: "C:\\Users\\dev\\projects\\lp-1\\_stub\\lane-parity\\stub-agent.mjs",
      },
    );

    const fx = setupHostFixture({
      hostName: "win-host",
      hostOs: "windows",
      hostMuxMappings: { herdr: "win-host" },
      includeWorkrexRemote: false,
      includeHostBinary: false,
      shimMode: "absent",
    });

    const driver = createTestDriver({
      id: "herdr",
      env: { ...process.env, HOME: fx.fakeHostHome },
    });

    const res = await runParity({
      host: "win-host",
      mux: "herdr",
      only: "lane",
      cases: [
        {
          name: "win-doctor",
          command: "remote",
          setup: [],
          argv: ["remote", "doctor", "{host}"],
          compare: ["exit"],
        },
      ],
      laneEntry: { path: fx.laneEntryPath, exists: true },
      driver,
      operatorConfigDir: fx.opConfigDir,
      operatorWorkrexConfigPath: fx.opWxConfigPath,
      execCommand: fx.baseExecCommand,
      execTool: async () => ({ code: 0, stdout: "ok\n", stderr: "" }),
    });

    expect(res.exitCode).toBe(0);
    expect(res.results[0]).toMatchObject({ name: "win-doctor", status: "lane" });
  });

  test("resolveScratchRepoUrl expands owner/repo slugs and keeps local paths", () => {
    expect(resolveScratchRepoUrl("example/scratch-repo")).toBe(
      "https://github.com/example/scratch-repo.git",
    );
    const localDir = makeTempDir("lp-local-url-");
    expect(resolveScratchRepoUrl(localDir)).toBe(localDir);
  });
});

describe("Workrex host node root guard, binary pin, and config rewriting", () => {
  test("assertWorkrexHostNodeRoot refuses operator root, missing prefix, default tilde path, and isolation key", () => {
    const dir = makeTempDir("lp-noderoot-");
    const cfg = join(dir, "config.yaml");

    const writeAndCheck = (yaml) => {
      writeFileSync(cfg, yaml, "utf8");
      assertWorkrexHostNodeRoot({
        workrexConfigPath: cfg,
        hostName: "linux-host",
        expectedNodeRoot: "/home/dev/.workrex-parity-lp-abc/0w",
        operatorNodeRoot: "/home/dev/.workrex-node",
        runPrefix: "lp-abc",
      });
    };

    expect(() =>
      writeAndCheck('remotes:\n  linux-host:\n    path: "/home/dev/.workrex-node"\n'),
    ).toThrow(ParityRefusalError);

    expect(() =>
      writeAndCheck('remotes:\n  linux-host:\n    path: "~/.workrex-parity-lp-abc/0w"\n'),
    ).toThrow(ParityRefusalError);

    expect(() =>
      writeAndCheck('remotes:\n  linux-host:\n    path: "/home/dev/other/0w"\n'),
    ).toThrow(ParityRefusalError);

    expect(() =>
      writeAndCheck(
        'remotes:\n  linux-host:\n    path: "/home/dev/.workrex-parity-lp-abc/0w"\n    isolation: "container"\n',
      ),
    ).toThrow(ParityRefusalError);

    expect(() =>
      writeAndCheck('remotes:\n  linux-host:\n    path: "/home/dev/.workrex-parity-lp-abc/0w"\n'),
    ).not.toThrow();
  });

  test("resolveWorkrexPinName handles version output and binary override SHA-256", () => {
    const dir = makeTempDir("lp-pin-");
    const fakeBin = join(dir, "workrex-custom");
    const payload = Buffer.from("custom-binary-payload-for-hash");
    writeFileSync(fakeBin, payload);
    const expectedHash = createHash("sha256").update(payload).digest("hex").slice(0, 12);

    expect(
      resolveWorkrexPinName({
        workrexBinary: fakeBin,
        binaryOverride: fakeBin,
      }),
    ).toBe(`workrex-dev-${expectedHash}`);

    expect(
      resolveWorkrexPinName({
        workrexBinary: fakeBin,
        execCommand: () => ({ code: 0, stdout: "workrex 2.4.1\n", stderr: "" }),
      }),
    ).toBe("workrex-2.4.1");
  });

  test("missing operator host binary refuses run; copying bin/ into slot root preserves permissions and strips isolation", async () => {
    const missingFx = setupHostFixture({ includeHostBinary: false });
    await expect(
      runParity({
        host: "linux-host",
        cases: [
          {
            name: "host-check",
            command: "remote",
            setup: [],
            argv: ["remote", "doctor", "{host}"],
            compare: ["exit"],
          },
        ],
        workrexPath: missingFx.workrexBin,
        laneEntry: { path: missingFx.laneEntryPath, exists: true },
        rex: createFakeRex(),
        driver: missingFx.driver,
        operatorConfigDir: missingFx.opConfigDir,
        operatorWorkrexConfigPath: missingFx.opWxConfigPath,
        execCommand: missingFx.baseExecCommand,
        execTool: async () => ({ code: 0, stdout: "ok\n", stderr: "" }),
      }),
    ).rejects.toMatchObject({ code: "missing-workrex-host-binary" });

    const fx = setupHostFixture({ includeHostBinary: true });
    let inspectedWxConfig = null;
    let inspectedLaneConfig = null;
    let inspectedSlotBinMode = null;

    const res = await runParity({
      host: "linux-host",
      cases: [
        {
          name: "host-both",
          command: "remote",
          setup: [],
          argv: ["remote", "doctor", "{host}"],
          compare: ["exit"],
        },
      ],
      workrexPath: fx.workrexBin,
      laneEntry: { path: fx.laneEntryPath, exists: true },
      rex: createFakeRex(),
      driver: fx.driver,
      operatorConfigDir: fx.opConfigDir,
      operatorWorkrexConfigPath: fx.opWxConfigPath,
      execCommand: fx.baseExecCommand,
      execTool: async ({ tool, env }) => {
        if (tool === "workrex") {
          const parsed = parseYaml(readFileSync(join(env.XDG_CONFIG_HOME, "workrex", "config.yaml"), "utf8"));
          inspectedWxConfig = parsed;
          const slotBin = join(parsed.remotes["linux-host"].path, "bin", "workrex-1.2.3");
          inspectedSlotBinMode = lstatSync(slotBin).mode & 0o777;
        } else {
          inspectedLaneConfig = parseYaml(
            readFileSync(join(env.XDG_CONFIG_HOME, "lane", "config.yaml"), "utf8"),
          );
        }
        return { code: 0, stdout: "ok\n", stderr: "" };
      },
    });

    expect(res.exitCode).toBe(0);
    expect(inspectedWxConfig.remotes["linux-host"].isolation).toBeUndefined();
    expect(inspectedWxConfig.remotes["linux-host"].path).toContain(res.runPrefix);
    expect(inspectedWxConfig.remotes["linux-host"].ssh).toBe("host-a.example");
    expect(inspectedSlotBinMode).toBe(0o755);
    expect(inspectedLaneConfig.hosts["linux-host"].projects).toContain(res.runPrefix);
    expect(inspectedLaneConfig.remotes).toBeUndefined();
  });
});

describe("~/.local/bin/workrex shim snapshot/restore and host cleanup", () => {
  test("restores mutated existing shim with exact bytes and mode, and verifies workrex --version", async () => {
    const origContent = "#!/bin/sh\necho 'workrex 1.2.3'\n# original-sentinel\n";
    const fx = setupHostFixture({
      shimMode: "existing",
      shimContent: origContent,
      shimPerms: 0o750,
    });
    const steps = [];

    const res = await runParity({
      host: "linux-host",
      cases: [
        {
          name: "mutate-shim",
          command: "remote",
          setup: [],
          argv: ["remote", "doctor", "{host}"],
          compare: ["exit"],
        },
      ],
      workrexPath: fx.workrexBin,
      laneEntry: { path: fx.laneEntryPath, exists: true },
      rex: createFakeRex(),
      driver: fx.driver,
      operatorConfigDir: fx.opConfigDir,
      operatorWorkrexConfigPath: fx.opWxConfigPath,
      execCommand: fx.baseExecCommand,
      onCleanupStep: (s) => steps.push(s),
      execTool: async ({ tool }) => {
        if (tool === "workrex") {
          writeFileSync(fx.shimPath, "#!/bin/sh\necho 'mutated'\n", "utf8");
          chmodSync(fx.shimPath, 0o700);
        }
        return { code: 0, stdout: "ok\n", stderr: "" };
      },
    });

    expect(res.exitCode).toBe(0);
    expect(readFileSync(fx.shimPath, "utf8")).toBe(origContent);
    expect(lstatSync(fx.shimPath).mode & 0o777).toBe(0o750);
    expect(steps).toEqual([
      "restore-shim",
      "kill-background",
      "close-host-sessions",
      "remove-host-dirs",
      "delete-remote-branches",
      "verify-workrex-version",
    ]);
  });

  test("removes shim created during run when originally absent", async () => {
    const fx = setupHostFixture({ shimMode: "absent" });
    expect(existsSync(fx.shimPath)).toBe(false);

    const res = await runParity({
      host: "linux-host",
      prefix: "probe-85-abs-",
      cases: [
        {
          name: "create-shim",
          command: "remote",
          setup: [],
          argv: ["remote", "doctor", "{host}"],
          compare: ["exit"],
        },
      ],
      workrexPath: fx.workrexBin,
      laneEntry: { path: fx.laneEntryPath, exists: true },
      rex: createFakeRex(),
      driver: fx.driver,
      operatorConfigDir: fx.opConfigDir,
      operatorWorkrexConfigPath: fx.opWxConfigPath,
      execCommand: fx.baseExecCommand,
      execTool: async ({ tool, env }) => {
        if (tool === "workrex") {
          const wxCfg = readFileSync(join(env.XDG_CONFIG_HOME, "workrex", "config.yaml"), "utf8");
          const m = wxCfg.match(/([^\s"']+\.workrex-parity-[^\s"']+)/);
          mkdirSync(join(fx.fakeHostHome, ".local", "bin"), { recursive: true });
          writeFileSync(fx.shimPath, `#!/bin/sh\nexec ${m[1]}/bin/workrex-1.2.3 "$@"\n`, "utf8");
          chmodSync(fx.shimPath, 0o755);
        }
        return { code: 0, stdout: "ok\n", stderr: "" };
      },
    });

    expect(res.exitCode).toBe(0);
    expect(existsSync(fx.shimPath)).toBe(false);
  });

  test("refuses host run before starting tools when shim snapshot fails", async () => {
    const fx = setupHostFixture({ shimMode: "existing" });
    chmodSync(fx.shimPath, 0o000);
    restorePermissions.push({ path: fx.shimPath, mode: 0o750 });

    let toolStarted = false;
    await expect(
      runParity({
        host: "linux-host",
        cases: [
          {
            name: "unreadable-shim",
            command: "remote",
            setup: [],
            argv: ["remote", "doctor", "{host}"],
            compare: ["exit"],
          },
        ],
        workrexPath: fx.workrexBin,
        laneEntry: { path: fx.laneEntryPath, exists: true },
        rex: createFakeRex(),
        driver: fx.driver,
        operatorConfigDir: fx.opConfigDir,
        operatorWorkrexConfigPath: fx.opWxConfigPath,
        execCommand: fx.baseExecCommand,
        execTool: async () => {
          toolStarted = true;
          return { code: 0, stdout: "", stderr: "" };
        },
      }),
    ).rejects.toMatchObject({ code: "shim-snapshot-failed" });
    expect(toolStarted).toBe(false);
  });

  test("deletes prefixed remote branches, keeps non-prefixed branches, and cleans up even after a failure", async () => {
    const origContent = "#!/bin/sh\necho 'workrex 1.2.3'\n";
    const fx = setupHostFixture({ shimMode: "existing", shimContent: origContent, shimPerms: 0o755 });
    let capturedPrefix = null;

    await expect(
      runParity({
        host: "linux-host",
        prefix: "cleanup-test",
        cases: [
          {
            name: "push-and-throw",
            command: "add",
            setup: [],
            argv: ["add", "--remote", "{host}", "{prefix}-feat"],
            compare: ["exit"],
          },
        ],
        workrexPath: fx.workrexBin,
        laneEntry: { path: fx.laneEntryPath, exists: true },
        rex: createFakeRex(),
        driver: fx.driver,
        operatorConfigDir: fx.opConfigDir,
        operatorWorkrexConfigPath: fx.opWxConfigPath,
        execCommand: fx.baseExecCommand,
        execTool: async ({ tool, argv, cwd }) => {
          const branch = argv[argv.length - 1];
          capturedPrefix = branch.replace(/-feat$/, "");
          if (tool === "lane") {
            runGit(["checkout", "-b", branch], cwd);
            runGit(["push", "origin", branch], cwd);
            writeFileSync(fx.shimPath, "corrupted", "utf8");
            throw new Error("simulated case crash");
          }
          return { code: 0, stdout: "", stderr: "" };
        },
      }),
    ).rejects.toThrow("simulated case crash");

    expect(capturedPrefix).toBeTruthy();
    expect(existsSync(join(fx.fakeHostProjects, capturedPrefix))).toBe(false);
    expect(existsSync(join(fx.fakeHostHome, `.workrex-parity-${capturedPrefix}`))).toBe(false);
    expect(readFileSync(fx.shimPath, "utf8")).toBe(origContent);
    const heads = runGit(["for-each-ref", "--format=%(refname:short)", "refs/heads"], fx.bareRepo)
      .trim()
      .split("\n")
      .sort();
    expect(heads).toEqual(["main", "other-branch"]);
  });
});

describe("--mux driver selection, flag injection, env forwarding, and reportsState", () => {
  test("injectMuxFlag injects only on allowed lane commands and never mutates input", () => {
    const addArgv = ["add", "--background", "lp-1"];
    expect(injectMuxFlag(addArgv, "herdr")).toEqual(["add", "--mux", "herdr", "--background", "lp-1"]);
    expect(addArgv).toEqual(["add", "--background", "lp-1"]);

    expect(injectMuxFlag(["open", "lp-1"], "tuios")).toEqual(["open", "--mux", "tuios", "lp-1"]);
    expect(injectMuxFlag(["worktrees", "--prune"], "tmux")).toEqual([
      "worktrees",
      "--mux",
      "tmux",
      "--prune",
    ]);
    expect(injectMuxFlag(["remote", "doctor", "host-a"], "herdr")).toEqual([
      "remote",
      "doctor",
      "host-a",
    ]);
    expect(injectMuxFlag(["remote", "gc", "--dry-run", "host-a"], "herdr")).toEqual([
      "remote",
      "gc",
      "--dry-run",
      "host-a",
    ]);
    expect(injectMuxFlag(["remote", "pull", "lp-1"], "herdr")).toEqual([
      "remote",
      "pull",
      "lp-1",
    ]);

    expect(injectMuxFlag(["list"], "herdr")).toEqual(["list"]);
    expect(injectMuxFlag(["status", "--json"], "herdr")).toEqual(["status", "--json"]);
    expect(injectMuxFlag(["remove", "lp-1"], "herdr")).toEqual(["remove", "lp-1"]);
    expect(injectMuxFlag(["remote", "list"], "herdr")).toEqual(["remote", "list"]);
  });

  test("refuses invalid --mux, invalid --only, and non-Rex mux without --baseline or --only lane", async () => {
    await expect(runParity({ mux: "invalid", cases: [] })).rejects.toMatchObject({
      code: "invalid-mux",
    });
    await expect(runParity({ only: "other", cases: [] })).rejects.toMatchObject({
      code: "invalid-only",
    });
    await expect(runParity({ mux: "herdr", cases: [] })).rejects.toMatchObject({
      code: "conflicting-options",
    });
    await expect(runParity({ mux: "tuios", cases: [] })).rejects.toMatchObject({
      code: "conflicting-options",
    });
    await expect(runParity({ mux: "tmux", cases: [] })).rejects.toMatchObject({
      code: "conflicting-options",
    });
    await expect(
      runParity({ mux: "herdr", only: "workrex", cases: [] }),
    ).rejects.toMatchObject({ code: "conflicting-options" });
  });

  test("resolveMuxServerEnv forwards server discovery env vars and assertLaunchGuard blocks caller leaks and REX_*", async () => {
    const herdrEnv = resolveMuxServerEnv(
      "herdr",
      { HOME: "/fake/home", XDG_CONFIG_HOME: "/fake/xdg", HERDR_SESSION: "main" },
      () => ({ code: 0, stdout: JSON.stringify({ server: { socket: "/run/herdr/custom.sock" } }), stderr: "" }),
    );
    expect(herdrEnv).toEqual({
      HERDR_SOCKET_PATH: "/run/herdr/custom.sock",
      HERDR_SESSION: "main",
    });

    const tuiosEnv = resolveMuxServerEnv("tuios", {
      TUIOS_SERVER: "devsrv",
      XDG_RUNTIME_DIR: "/run/user/1000",
    });
    expect(tuiosEnv).toEqual({
      TUIOS_SERVER: "devsrv",
      XDG_RUNTIME_DIR: "/run/user/1000",
    });

    const tmuxEnv = resolveMuxServerEnv("tmux", {
      TMUX: "/tmp/tmux-1000/default,123,0",
      TMUX_PANE: "%99",
    });
    expect(tmuxEnv).toEqual({ TMUX: "/tmp/tmux-1000/default,123,0" });
    expect(tmuxEnv.TMUX_PANE).toBeUndefined();

    const root = makeTempDir("lp-mux-guard-");
    const runDirs = {
      config: join(root, "c"),
      state: join(root, "s"),
      cache: join(root, "k"),
      claude: join(root, "cl"),
      codex: join(root, "cx"),
      grok: join(root, "gr"),
      pi: join(root, "pi"),
      tmp: join(root, "t"),
    };
    const repoDir = join(root, "r");
    const wtDir = join(root, "w");
    for (const d of [...Object.values(runDirs), repoDir, wtDir]) mkdirSync(d, { recursive: true });
    buildToolConfigs({
      xdgConfigHome: runDirs.config,
      stubPath: "/usr/local/stub.mjs",
      nodePath: process.execPath,
      worktreeDir: wtDir,
    });
    const laneBin = join(root, "lane.mjs");
    writeFileSync(laneBin, "// lane\n");

    const baseRunCtx = {
      mux: "herdr",
      runRoot: root,
      repoDir,
      repoDirReal: repoDir,
      worktreeDir: wtDir,
      ownedDirs: [...Object.values(runDirs), repoDir, wtDir],
      isDriverSessionActive: () => true,
      callerHerdrPane: "caller-pane-1",
      callerHerdrWorkspace: "caller-ws-1",
      nodePath: process.execPath,
      stubPath: "/usr/local/stub.mjs",
    };

    const goodEnv = buildToolEnv({
      runDirs,
      sourceEnv: { PATH: "/usr/bin:/bin", HOME: root, SHELL: "/bin/sh" },
      mux: "herdr",
      muxEnv: {
        HERDR_SOCKET_PATH: "/run/herdr/herdr.sock",
        HERDR_ENV: "1",
        HERDR_PANE_ID: "run-pane-2",
        HERDR_WORKSPACE_ID: "run-ws-2",
      },
    });
    expect(() =>
      assertLaunchGuard({ tool: "lane", binaryPath: laneBin, argv: ["list"], cwd: repoDir, env: goodEnv, runCtx: baseRunCtx }),
    ).not.toThrow();

    expect(() =>
      assertLaunchGuard({
        tool: "lane",
        binaryPath: laneBin,
        argv: ["list"],
        cwd: repoDir,
        env: { ...goodEnv, REX_SERVER: "unix:///tmp/s.sock" },
        runCtx: baseRunCtx,
      }),
    ).toThrow(ParityRefusalError);

    expect(() =>
      assertLaunchGuard({
        tool: "lane",
        binaryPath: laneBin,
        argv: ["list"],
        cwd: repoDir,
        env: { ...goodEnv, HERDR_PANE_ID: "caller-pane-1" },
        runCtx: baseRunCtx,
      }),
    ).toThrow(ParityRefusalError);

    expect(() =>
      assertLaunchGuard({
        tool: "workrex",
        binaryPath: laneBin,
        argv: ["list"],
        cwd: repoDir,
        env: goodEnv,
        runCtx: baseRunCtx,
        skipBinaryCheck: true,
      }),
    ).toThrow(ParityRefusalError);
  });

  test("driver reportsState=false reports state-dependent cases as not-possible (exit 0 with --strict) while running non-state cases", async () => {
    const dir = makeTempDir("lp-not-possible-");
    const laneEntryPath = join(dir, "lane.mjs");
    writeFileSync(laneEntryPath, "// fake lane\n");

    const driver = createTestDriver({ id: "tmux", reportsState: false });

    const cases = [
      {
        name: "wait-on-lane",
        command: "wait",
        setup: [["{tool}", "add", "--background", "{prefix}-w"]],
        argv: ["wait", "--status", "done", "{prefix}-w"],
        compare: ["exit"],
      },
      {
        name: "send-wait-case",
        command: "send",
        setup: [["{tool}", "add", "--background", "{prefix}-s"]],
        argv: ["send", "--wait", "{prefix}-s", "hello"],
        compare: ["exit"],
      },
      {
        name: "live-status-case",
        command: "status",
        setup: [["{tool}", "add", "--background", "--agent", "codex", "{prefix}-st"]],
        argv: ["status", "{prefix}-st"],
        compare: ["exit"],
      },
      {
        name: "plain-list-case",
        command: "list",
        setup: [],
        argv: ["list"],
        compare: ["exit"],
      },
    ];

    expect(caseNeedsAgentState(cases[0])).toBe(true);
    expect(caseNeedsAgentState(cases[1])).toBe(true);
    expect(caseNeedsAgentState(cases[2])).toBe(true);
    expect(resolveCaseAgentKind(cases[2], { codex: { type: "codex" } })).toBe("codex");
    expect(caseNeedsAgentState(cases[3])).toBe(false);

    const seen = [];
    const res = await runParity({
      mux: "tmux",
      only: "lane",
      strict: true,
      cases,
      driver,
      laneEntry: { path: laneEntryPath, exists: true },
      sourceEnv: { PATH: "/usr/bin:/bin", HOME: dir, TMUX: "/tmp/tmux/default,1,0", TMUX_PANE: "%1" },
      execTool: async ({ argv, env }) => {
        seen.push({ argv, env });
        return { code: 0, stdout: "ok\n", stderr: "" };
      },
    });

    expect(res.exitCode).toBe(0);
    expect(res.results.map((r) => [r.name, r.status])).toEqual([
      ["wait-on-lane", "not-possible"],
      ["send-wait-case", "not-possible"],
      ["live-status-case", "not-possible"],
      ["plain-list-case", "lane"],
    ]);
    expect(formatCaseLine(res.results[0])).toMatch(/^not possible wait-on-lane \(/);
    expect(seen).toHaveLength(1);
    expect(seen[0].argv).toEqual(["list"]);
    expect(seen[0].env.TMUX).toBe("/tmp/tmux/default,1,0");
    expect(seen[0].env.TMUX_PANE).toBeUndefined();
  });

  test("round-trips --only lane --mux rex --write-baseline and --mux herdr --baseline", async () => {
    const dir = makeTempDir("lp-mux-baseline-");
    const laneEntryPath = join(dir, "lane.mjs");
    writeFileSync(laneEntryPath, "// fake lane\n");
    const baselineFile = join(dir, "lane-rex-baseline.json");

    const cases = [
      {
        name: "add-and-list",
        command: "add",
        setup: [],
        argv: ["add", "--background", "{prefix}-a"],
        compare: ["exit", "stdout"],
      },
      {
        name: "lane-only-reap",
        command: "reap-agents",
        setup: [],
        argv: ["reap-agents", "--force"],
        compare: ["exit", "stdout"],
      },
    ];

    const writeSeenArgvs = [];
    const writeRes = await runParity({
      mux: "rex",
      only: "lane",
      writeBaseline: baselineFile,
      cases,
      laneEntry: { path: laneEntryPath, exists: true },
      rex: createFakeRex(),
      execTool: async ({ argv }) => {
        writeSeenArgvs.push(argv);
        return { code: 0, stdout: "created\n", stderr: "" };
      },
    });
    expect(writeRes.exitCode).toBe(0);
    expect(existsSync(baselineFile)).toBe(true);
    expect(writeSeenArgvs[0].slice(0, 3)).toEqual(["add", "--mux", "rex"]);
    expect(writeSeenArgvs[1]).toEqual(["reap-agents", "--force"]);

    const herdrDriver = createTestDriver({ id: "herdr" });
    const herdrSeen = [];
    const sameRes = await runParity({
      mux: "herdr",
      baseline: baselineFile,
      cases,
      driver: herdrDriver,
      laneEntry: { path: laneEntryPath, exists: true },
      sourceEnv: {
        PATH: "/usr/bin:/bin",
        HOME: dir,
        HERDR_SOCKET_PATH: "/tmp/herdr.sock",
        HERDR_PANE_ID: "caller-pane-99",
      },
      execTool: async ({ argv, env }) => {
        herdrSeen.push({ argv, env });
        return { code: 0, stdout: "created\n", stderr: "" };
      },
    });
    expect(sameRes.exitCode).toBe(0);
    expect(sameRes.results.map((r) => r.status)).toEqual(["same", "same"]);
    expect(herdrSeen[0].argv.slice(0, 3)).toEqual(["add", "--mux", "herdr"]);
    expect(herdrSeen[0].env.HERDR_SOCKET_PATH).toBe("/tmp/herdr.sock");
    expect(herdrSeen[0].env.HERDR_PANE_ID).not.toBe("caller-pane-99");
    expect(herdrSeen[0].env.REX_SERVER).toBeUndefined();

    const diffRes = await runParity({
      mux: "herdr",
      baseline: baselineFile,
      cases,
      driver: createTestDriver({ id: "herdr" }),
      laneEntry: { path: laneEntryPath, exists: true },
      sourceEnv: { PATH: "/usr/bin:/bin", HOME: dir, HERDR_SOCKET_PATH: "/tmp/herdr.sock" },
      execTool: async () => ({ code: 0, stdout: "different-output\n", stderr: "" }),
    });
    expect(diffRes.exitCode).toBe(1);
    expect(diffRes.results[0].status).toBe("differs");
  });

  test("createDriverSessionAdapter decodes herdr:1 refs and closes all created sessions on reset", async () => {
    const payload = Buffer.from(
      JSON.stringify({ v: 1, kind: "pane", host: null, workspaceId: "ws-10", tabId: "tab-20", paneId: "pane-30" }),
      "utf8",
    ).toString("base64url");
    const closed = [];
    const fakeDriver = {
      async open() {
        return `herdr:1:${payload}`;
      },
      async close(ref) {
        closed.push(ref);
      },
    };
    const adapter = createDriverSessionAdapter({
      mux: "herdr",
      driver: fakeDriver,
      runPrefix: "lp-1",
      muxServerEnv: { HERDR_SOCKET_PATH: "/tmp/h.sock" },
      sourceEnv: { HERDR_PANE_ID: "caller-pane" },
    });
    const session = await adapter.createSession("lp-1", "/tmp");
    expect(adapter.isActive()).toBe(true);
    expect(session.env).toEqual({
      HERDR_SOCKET_PATH: "/tmp/h.sock",
      HERDR_ENV: "1",
      HERDR_WORKSPACE_ID: "ws-10",
      HERDR_TAB_ID: "tab-20",
      HERDR_PANE_ID: "pane-30",
    });
    await adapter.resetSessions();
    expect(adapter.isActive()).toBe(false);
    expect(closed).toEqual([`herdr:1:${payload}`]);
  });
});

describe("remote facts collection, normalization, and leakage detection", () => {
  test("collectHostFacts filters worktrees, branches, and files to runPrefix via driver.exec", async () => {
    const root = makeTempDir("lp-host-facts-");
    const runPrefix = "lp-abcd1234";
    const slotId = "0l";
    const hostProjectsRunDir = join(root, "projects", runPrefix);
    const repoDir = join(hostProjectsRunDir, slotId, "scratch-repo");
    mkdirSync(repoDir, { recursive: true });

    runGit(["init", "-b", "main", repoDir], root);
    runGit(["config", "user.name", "Parity Test"], repoDir);
    runGit(["config", "user.email", "parity@example.test"], repoDir);
    runGit(["config", "commit.gpgsign", "false"], repoDir);
    writeFileSync(join(repoDir, "README.md"), "base\n", "utf8");
    runGit(["add", "README.md"], repoDir);
    runGit(["commit", "-m", "init"], repoDir);

    runGit(["branch", "foreign-branch"], repoDir);
    const wtDir = join(hostProjectsRunDir, slotId, `${runPrefix}-feat`);
    runGit(["worktree", "add", "-b", `${runPrefix}-feat`, wtDir], repoDir);
    writeFileSync(join(wtDir, "hello.txt"), "remote file\n", "utf8");
    mkdirSync(join(wtDir, ".lane-parity-agent"), { recursive: true });
    writeFileSync(join(wtDir, ".lane-parity-agent", "ignored.txt"), "skip\n", "utf8");

    const driver = createTestDriver({ id: "rex" });
    const facts = await collectHostFacts({
      driver,
      muxHost: "linux-host",
      hostSession: { hostProjectsRunDir, hostWorkrexRunRoot: null },
      slotId,
      tool: "lane",
      repoName: "scratch-repo",
      runPrefix,
      compare: ["worktrees", "branches", "files"],
      mux: "rex",
    });

    expect(facts.worktrees).toHaveLength(1);
    expect(facts.worktrees[0].branch).toBe(`${runPrefix}-feat`);
    expect(facts.branches).toHaveLength(1);
    expect(facts.branches[0].name).toBe(`${runPrefix}-feat`);
    const fileKeys = Object.keys(facts.files);
    expect(fileKeys.some((k) => k.endsWith("/hello.txt"))).toBe(true);
    expect(fileKeys.some((k) => k.includes(".lane-parity-agent"))).toBe(false);

    const norm = normalizeValue(facts, {
      hostProjectsDir: join(hostProjectsRunDir, slotId),
      hostHome: root,
      hostName: "linux-host",
      prefix: runPrefix,
    });
    expect(norm.worktrees[0].path).toBe("<HOST_WORKTREES>/<PREFIX>-feat");
    expect(normalizeString("remote linux-host ready (localhost ok)", { hostName: "linux-host" })).toBe(
      "remote <HOST> ready (localhost ok)",
    );

    const localRepo = join(root, "local-r");
    const localWt = join(root, "local-w");
    mkdirSync(localRepo, { recursive: true });
    mkdirSync(localWt, { recursive: true });

    expect(() =>
      detectLeakage(facts, {
        prefix: runPrefix,
        repoDir: localRepo,
        worktreeDir: localWt,
        allowedRemoteRoots: [join(hostProjectsRunDir, slotId)],
      }),
    ).not.toThrow();

    expect(() =>
      detectLeakage(
        {
          worktrees: [{ path: "/outside/foreign/wt", branch: `${runPrefix}-feat` }],
          branches: [],
        },
        {
          prefix: runPrefix,
          repoDir: localRepo,
          worktreeDir: localWt,
          allowedRemoteRoots: [join(hostProjectsRunDir, slotId)],
        },
      ),
    ).toThrow(ParityLeakError);

    expect(() =>
      detectLeakage(
        {
          json: [{ handle: "other-handle", path: join(hostProjectsRunDir, slotId, "wt") }],
        },
        {
          prefix: runPrefix,
          repoDir: localRepo,
          worktreeDir: localWt,
          allowedRemoteRoots: [join(hostProjectsRunDir, slotId)],
        },
      ),
    ).toThrow(ParityLeakError);

    const table = buildHostLaneTable(
      { "linux-host": { os: "linux", projects: "/srv/projects/", rex: "linux-host", herdr: "h-linux" } },
      "lp-123",
      "0l",
    );
    expect(table).toEqual({
      "linux-host": {
        os: "linux",
        projects: "/srv/projects/lp-123/0l",
        rex: "linux-host",
        herdr: "h-linux",
      },
    });
  });

  test("setup {tool} injects --mux on lane only, send state commands trigger not-possible, and Workrex baseline keeps lane-only", async () => {
    const dir = makeTempDir("lp-mux-extra-");
    const laneEntryPath = join(dir, "lane.mjs");
    writeFileSync(laneEntryPath, "// fake lane\n");
    const wxBaseline = join(dir, "wx-base.json");
    writeFileSync(
      wxBaseline,
      JSON.stringify({
        version: 1,
        tool: "workrex",
        mux: "rex",
        cases: { "setup-mux-case": { exit: 0, stdout: "ok\n" } },
      }),
      "utf8",
    );

    expect(
      caseNeedsAgentState({
        name: "send-state-done",
        command: "send",
        setup: [["{tool}", "add", "--background", "{prefix}-a"]],
        argv: ["send", "{prefix}-a", "done"],
        compare: ["exit"],
      }),
    ).toBe(true);
    expect(
      caseNeedsAgentState({
        name: "send-state-cmd",
        command: "send",
        setup: [["{tool}", "add", "--background", "{prefix}-a"]],
        argv: ["send", "{prefix}-a", "state working"],
        compare: ["exit"],
      }),
    ).toBe(true);
    expect(
      caseNeedsAgentState({
        name: "send-state-missing-no-setup",
        command: "send",
        setup: [],
        argv: ["send", "{prefix}-a", "done"],
        compare: ["exit"],
      }),
    ).toBe(false);
    expect(
      caseNeedsAgentState({
        name: "send-plain-text",
        command: "send",
        setup: [["{tool}", "add", "--background", "{prefix}-a"]],
        argv: ["send", "{prefix}-a", "hello world"],
        compare: ["exit"],
      }),
    ).toBe(false);
    expect(
      caseNeedsAgentState({
        name: "status-headless",
        command: "status",
        setup: [["{tool}", "add", "--headless", "{prefix}-h"]],
        argv: ["status", "{prefix}-h"],
        compare: ["exit"],
      }),
    ).toBe(false);

    const seenArgvs = [];
    const res = await runParity({
      mux: "herdr",
      baseline: wxBaseline,
      driver: createTestDriver({ id: "herdr", reportsState: true }),
      laneEntry: { path: laneEntryPath, exists: true },
      sourceEnv: { PATH: "/usr/bin:/bin", HOME: dir, HERDR_SOCKET_PATH: "/tmp/h.sock" },
      cases: [
        {
          name: "setup-mux-case",
          command: "list",
          setup: [["{tool}", "add", "--background", "{prefix}-s"]],
          argv: ["list"],
          compare: ["exit", "stdout"],
        },
        {
          name: "lane-only-absent-in-wx-baseline",
          command: "reap-agents",
          setup: [],
          argv: ["reap-agents", "--force"],
          compare: ["exit"],
        },
      ],
      execTool: async ({ argv }) => {
        seenArgvs.push(argv);
        return { code: 0, stdout: "ok\n", stderr: "" };
      },
    });

    expect(res.exitCode).toBe(0);
    expect(seenArgvs[0].slice(0, 3)).toEqual(["add", "--mux", "herdr"]);
    expect(seenArgvs[1]).toEqual(["list"]);
    expect(res.results.map((r) => [r.name, r.status])).toEqual([
      ["setup-mux-case", "same"],
      ["lane-only-absent-in-wx-baseline", "lane-only"],
    ]);
  });

  test("host Rex session collection and cleanup only touches run-prefixed sessions and windows", async () => {
    const runPrefix = "lp-sess99";
    const rexCalls = [];
    const sessionsState = new Map([
      [
        "session:11111111-1111-1111-1111-111111111111",
        {
          id: "session:11111111-1111-1111-1111-111111111111",
          label: "operator-work",
          windows: [
            { id: "window:keep", label: "editor", blocks: [{ id: "b1" }] },
            { id: "window:drop", label: `wr-${runPrefix}-win`, blocks: [{ id: "b2" }] },
          ],
        },
      ],
      [
        "session:22222222-2222-2222-2222-222222222222",
        {
          id: "session:22222222-2222-2222-2222-222222222222",
          label: `wr-${runPrefix}-feat`,
          windows: [{ id: "window:aaa", label: "main", blocks: [{ id: "block:1" }] }],
        },
      ],
    ]);
    const fakeDriver = {
      async exec(_host, argv) {
        if (argv[0] === "rex") {
          rexCalls.push(argv);
          if (argv[4] === "session.list") {
            const list = [...sessionsState.values()].map((s) =>
              s.id.includes("11111111") ? { id: s.id, label: s.label } : s,
            );
            return { code: 0, stdout: JSON.stringify({ sessions: list }), stderr: "" };
          }
          if (argv[4] === "session.view") {
            const { session_id } = JSON.parse(argv[5]);
            const sess = sessionsState.get(session_id);
            return { code: 0, stdout: JSON.stringify(sess ?? {}), stderr: "" };
          }
          if (argv[4] === "session.destroy") {
            const { session_id } = JSON.parse(argv[5]);
            sessionsState.delete(session_id);
            return { code: 0, stdout: "{}", stderr: "" };
          }
          if (argv[2] === "window" && argv[3] === "close") {
            const sId = argv[5];
            const wId = argv[6];
            const sess = sessionsState.get(sId);
            if (sess) sess.windows = sess.windows.filter((w) => w.id !== wId);
            return { code: 0, stdout: "{}", stderr: "" };
          }
          return { code: 0, stdout: "{}", stderr: "" };
        }
        return {
          code: 0,
          stdout: JSON.stringify({ hostRepo: null, worktrees: [], branches: [], files: null }),
          stderr: "",
        };
      },
    };

    const facts = await collectHostFacts({
      driver: fakeDriver,
      muxHost: "linux-host",
      hostSession: { hostProjectsRunDir: "/srv/projects/lp-sess99", hostWorkrexRunRoot: null },
      slotId: "0l",
      tool: "lane",
      repoName: "scratch-repo",
      runPrefix,
      compare: ["session"],
      mux: "rex",
    });

    expect(facts.session).toEqual([
      {
        kind: "session",
        label: `wr-${runPrefix}-feat`,
        firstWindowLabel: "main",
        windowCount: 1,
        blockCount: 1,
      },
      { kind: "window", label: `wr-${runPrefix}-win`, windowCount: 1, blockCount: 1 },
    ]);

    rexCalls.length = 0;
    await cleanupHostSlot({
      driver: fakeDriver,
      muxHost: "linux-host",
      hostSession: { hostProjectsRunDir: "/srv/projects/lp-sess99", hostWorkrexRunRoot: null },
      slotId: "0l",
      runPrefix,
      mux: "rex",
    });

    expect(rexCalls.some((c) => c[4] === "session.destroy" && c[5].includes("22222222"))).toBe(true);
    expect(rexCalls.some((c) => c[2] === "window" && c[3] === "close" && c[6] === "window:drop")).toBe(
      true,
    );
    expect(rexCalls.some((c) => c[4] === "session.destroy" && c[5].includes("11111111"))).toBe(false);
    expect(rexCalls.some((c) => c.includes("window:keep"))).toBe(false);
  });

  test("destroys a hashed host session when every window inside it carries runPrefix", async () => {
    const runPrefix = "probe-85-hash01";
    const rexCalls = [];
    const sessionsState = new Map([
      [
        "session:11111111-1111-1111-1111-111111111111",
        {
          id: "session:11111111-1111-1111-1111-111111111111",
          label: "operator-work",
          windows: [{ id: "window:keep", label: "editor", blocks: [{ id: "b0" }] }],
        },
      ],
      [
        "session:33333333-3333-3333-3333-333333333333",
        {
          id: "session:33333333-3333-3333-3333-333333333333",
          label: "wrdeadbeef.x1234-0",
          windows: [{ id: "window:only", label: `wm-${runPrefix}-remote`, blocks: [{ id: "b1" }] }],
        },
      ],
    ]);
    const fakeDriver = {
      async exec(_host, argv) {
        if (argv[0] === "rex") {
          rexCalls.push(argv);
          if (argv[4] === "session.list") {
            return {
              code: 0,
              stdout: JSON.stringify({
                sessions: [...sessionsState.values()].map((s) => ({ id: s.id, label: s.label })),
              }),
              stderr: "",
            };
          }
          if (argv[4] === "session.view") {
            const { session_id } = JSON.parse(argv[5]);
            return { code: 0, stdout: JSON.stringify(sessionsState.get(session_id) ?? {}), stderr: "" };
          }
          if (argv[4] === "session.destroy") {
            const { session_id } = JSON.parse(argv[5]);
            sessionsState.delete(session_id);
            return { code: 0, stdout: "{}", stderr: "" };
          }
          if (argv[2] === "window" && argv[3] === "close") {
            const sId = argv[5];
            const wId = argv[6];
            const sess = sessionsState.get(sId);
            if (sess) {
              sess.windows = sess.windows.filter((w) => w.id !== wId);
            }
            return { code: 0, stdout: "", stderr: "" };
          }
          return { code: 0, stdout: "{}", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    };

    await cleanupHostSlot({
      driver: fakeDriver,
      muxHost: "linux-host",
      hostSession: { hostProjectsRunDir: "/srv/projects/probe-85-hash01", hostWorkrexRunRoot: null },
      slotId: "0w",
      runPrefix,
      mux: "rex",
    });

    expect(rexCalls.some((c) => c[2] === "window" && c[3] === "close" && c[6] === "window:only")).toBe(
      true,
    );
    expect(rexCalls.some((c) => c[4] === "session.destroy" && c[5].includes("33333333"))).toBe(true);
    expect(rexCalls.some((c) => c[4] === "session.destroy" && c[5].includes("11111111"))).toBe(false);
  });

  test("collectHostFacts reports Workrex hashed remote Rex sessions truthfully as <WORKREX_NODE_SESSION> with firstWindowLabel", async () => {
    const runPrefix = "probe-86-rem01";
    const sessionsState = new Map([
      [
        "session:11111111-1111-1111-1111-111111111111",
        {
          id: "session:11111111-1111-1111-1111-111111111111",
          label: "wrdeadbeef.x1a2b-0",
          windows: [{ id: "window:rem", label: `${runPrefix}-rem`, blocks: [{ id: "block:1" }] }],
        },
      ],
      [
        "session:22222222-2222-2222-2222-222222222222",
        {
          id: "session:22222222-2222-2222-2222-222222222222",
          label: "wrcafebabe.x9f00-0",
          windows: [{ id: "window:other", label: "other-run-rem", blocks: [{ id: "block:2" }] }],
        },
      ],
      [
        "session:33333333-3333-3333-3333-333333333333",
        {
          id: "session:33333333-3333-3333-3333-333333333333",
          label: "wr01234567.xabcd-0",
          windows: [{ id: "window:pref", label: `wr-${runPrefix}-pref`, blocks: [{ id: "block:3" }] }],
        },
      ],
      [
        "session:44444444-4444-4444-4444-444444444444",
        {
          id: "session:44444444-4444-4444-4444-444444444444",
          label: "operator-shared",
          windows: [{ id: "window:win", label: `wr-${runPrefix}-win`, blocks: [{ id: "block:4" }] }],
        },
      ],
    ]);

    const fakeDriver = {
      async exec(_host, argv) {
        if (argv[0] === "rex") {
          if (argv[4] === "session.list") {
            return {
              code: 0,
              stdout: JSON.stringify({
                sessions: [...sessionsState.values()].map((s) => ({ id: s.id, label: s.label })),
              }),
              stderr: "",
            };
          }
          if (argv[4] === "session.view") {
            const { session_id } = JSON.parse(argv[5]);
            return { code: 0, stdout: JSON.stringify(sessionsState.get(session_id) ?? {}), stderr: "" };
          }
          return { code: 0, stdout: "{}", stderr: "" };
        }
        return {
          code: 0,
          stdout: JSON.stringify({ hostRepo: null, worktrees: [], branches: [], files: null }),
          stderr: "",
        };
      },
    };

    const facts = await collectHostFacts({
      driver: fakeDriver,
      muxHost: "linux-host",
      hostSession: { hostProjectsRunDir: "/srv/projects/probe-86-rem01", hostWorkrexRunRoot: "/srv/wr" },
      slotId: "0w",
      tool: "workrex",
      repoName: "scratch-repo",
      runPrefix,
      compare: ["session"],
      mux: "rex",
    });

    expect(facts.session).toEqual([
      {
        kind: "session",
        label: "<WORKREX_NODE_SESSION>",
        firstWindowLabel: `${runPrefix}-rem`,
        windowCount: 1,
        blockCount: 1,
      },
      {
        kind: "session",
        label: "<WORKREX_NODE_SESSION>",
        firstWindowLabel: `wr-${runPrefix}-pref`,
        windowCount: 1,
        blockCount: 1,
      },
      { kind: "window", label: `wr-${runPrefix}-win`, windowCount: 1, blockCount: 1 },
    ]);

    expect(() =>
      detectLeakage(
        { session: facts.session },
        { prefix: runPrefix, repoDir: "/tmp/repo", worktreeDir: "/tmp/wt", command: "add" },
      ),
    ).not.toThrow();

    expect(() =>
      detectLeakage(
        {
          session: [
            {
              kind: "session",
              label: "<WORKREX_NODE_SESSION>",
              firstWindowLabel: "foreign-window",
              windowCount: 1,
              blockCount: 1,
            },
          ],
        },
        { prefix: runPrefix, repoDir: "/tmp/repo", worktreeDir: "/tmp/wt", command: "add" },
      ),
    ).toThrow(ParityLeakError);

    expect(normalizeString("session wrdeadbeef.x1a2b-0 ready", { prefix: runPrefix })).toBe(
      "session <WORKREX_NODE_SESSION> ready",
    );

    const addRemoteBasic = addCases.find((c) => c.name === "add-remote-basic");
    expect(addRemoteBasic?.expectedDifference).toBeTruthy();
    expect(addRemoteBasic?.expectedDifference).not.toMatch(/#\d+/);
    const compared = compareFacts(
      addRemoteBasic,
      {
        exit: 0,
        worktrees: [],
        branches: [],
        session: [
          {
            kind: "session",
            label: "<WORKREX_NODE_SESSION>",
            firstWindowLabel: "<PREFIX>-rem",
            windowCount: 1,
            blockCount: 1,
          },
        ],
      },
      {
        exit: 0,
        worktrees: [],
        branches: [],
        session: [
          {
            kind: "session",
            label: "wr-<PREFIX>-rem",
            firstWindowLabel: null,
            windowCount: 1,
            blockCount: 1,
          },
        ],
      },
    );
    expect(compared.status).toBe("expected-difference");
    expect(compared.firstDiff?.fact).toBe("session");
  });

  test("collectHostFacts keeps tool=lane window inside an existing hashed Rex session as kind window", async () => {
    const runPrefix = "probe-336";
    const sessionsState = new Map([
      [
        "session:11111111-1111-1111-1111-111111111111",
        {
          id: "session:11111111-1111-1111-1111-111111111111",
          label: "wrdeadbeef.x1234-0",
          windows: [
            { id: "window:other", label: "unrelated", blocks: [{ id: "block:1" }] },
            { id: "window:lane", label: `wr-${runPrefix}-rem`, blocks: [{ id: "block:2" }] },
          ],
        },
      ],
    ]);

    const fakeDriver = {
      async exec(_host, argv) {
        if (argv[0] === "rex") {
          if (argv[4] === "session.list") {
            return {
              code: 0,
              stdout: JSON.stringify({
                sessions: [...sessionsState.values()].map((s) => ({ id: s.id, label: s.label })),
              }),
              stderr: "",
            };
          }
          if (argv[4] === "session.view") {
            const { session_id } = JSON.parse(argv[5]);
            return { code: 0, stdout: JSON.stringify(sessionsState.get(session_id) ?? {}), stderr: "" };
          }
          return { code: 0, stdout: "{}", stderr: "" };
        }
        return {
          code: 0,
          stdout: JSON.stringify({ hostRepo: null, worktrees: [], branches: [], files: null }),
          stderr: "",
        };
      },
    };

    const facts = await collectHostFacts({
      driver: fakeDriver,
      muxHost: "linux-host",
      hostSession: { hostProjectsRunDir: "/srv/projects/probe-336", hostWorkrexRunRoot: null },
      slotId: "0l",
      tool: "lane",
      repoName: "scratch-repo",
      runPrefix,
      compare: ["session"],
      mux: "rex",
    });

    expect(facts.session).toEqual([
      { kind: "window", label: `wr-${runPrefix}-rem`, windowCount: 1, blockCount: 1 },
    ]);
  });

  test("normalizes Workrex node-root worktrees and lane __worktrees to identical <HOST_WORKTREES> paths", () => {
    const wxNorm = normalizeValue(
      "/home/dev/.workrex-parity-probe-85-aaaa/0w/projects/r-709a894079fb/worktrees/probe-85-aaaa-remote",
      {
        hostWorkrexNodeRoot: "/home/dev/.workrex-parity-probe-85-aaaa/0w",
        prefix: "probe-85-aaaa",
      },
    );
    const laneNorm = normalizeValue(
      "/home/dev/projects/probe-85-aaaa/0l/scratch-repo__worktrees/probe-85-aaaa-remote",
      {
        hostProjectsDir: "/home/dev/projects/probe-85-aaaa/0l",
        prefix: "probe-85-aaaa",
      },
    );
    expect(wxNorm).toBe("<HOST_WORKTREES>/<PREFIX>-remote");
    expect(laneNorm).toBe("<HOST_WORKTREES>/<PREFIX>-remote");
  });

  test("--only lane combined with --baseline compares against baseline instead of skipping comparison", async () => {
    const dir = makeTempDir("lp-only-lane-base-");
    const lanePath = join(dir, "lane.mjs");
    writeFileSync(lanePath, "// fake lane\n", "utf8");
    const baselinePath = join(dir, "baseline.json");
    writeFileSync(
      baselinePath,
      JSON.stringify({
        version: 1,
        tool: "lane",
        mux: "rex",
        cases: {
          "baseline-check": { exit: 0, stdout: "expected\n", worktrees: [], branches: [] },
        },
      }),
      "utf8",
    );

    const driver = createTestDriver({ id: "herdr", reportsState: true });
    const res = await runParity({
      only: "lane",
      mux: "herdr",
      baseline: baselinePath,
      driver,
      laneEntry: { path: lanePath, exists: true },
      cases: [
        {
          name: "baseline-check",
          command: "list",
          setup: [],
          argv: ["list"],
          compare: ["exit", "stdout"],
        },
      ],
      sourceEnv: { HOME: dir, PATH: process.env.PATH, HERDR_SOCKET_PATH: join(dir, "herdr.sock") },
      execTool: async () => ({ code: 0, stdout: "different\n", stderr: "" }),
    });

    expect(res.exitCode).toBe(1);
    expect(res.results[0].status).toBe("differs");
  });
});

describe("PR #217 round 1 review fixes (12 act-on + 4 consider)", () => {
  test("fix 1: pathBase, extractPrefixedSessionCandidates, non-Rex host/local cleanup, and Windows wr- discovery", async () => {
    expect(pathBase("C:\\Users\\dev\\projects\\lp-win-feat\\")).toBe("lp-win-feat");
    expect(pathBase("/srv/projects/lp-nix-feat/")).toBe("lp-nix-feat");

    const cands = extractPrefixedSessionCandidates({
      runPrefix: "lp-r1",
      expandedCase: {
        argv: ["add", "--name=lp-r1-from-flag", "lp-r1-main"],
        setup: [
          ["{tool}", "add", "--background", "lp-r1-setup"],
          ["branch", "lp-r1-br"],
        ],
      },
      worktrees: [{ path: "C:\\Users\\dev\\w\\lp-r1-wt", branch: "lp-r1-wtbr" }],
      branches: [{ name: "lp-r1-other" }],
    });
    for (const base of [
      "lp-r1",
      "lp-r1-from-flag",
      "lp-r1-main",
      "lp-r1-setup",
      "lp-r1-br",
      "lp-r1-wt",
      "lp-r1-wtbr",
      "lp-r1-other",
    ]) {
      expect(cands).toContain(base);
      expect(cands).toContain(`wr-${base}`);
    }

    const herdrHostDriver = createTestDriver({ id: "herdr" });
    const hostRef1 = await herdrHostDriver.open("linux-host", {
      name: "wr-lp-h1-feat",
      cwd: "/tmp",
      windows: [{ panes: [{}] }],
      mode: "session",
      focus: false,
    });
    const hostRef2 = await herdrHostDriver.open("linux-host", {
      name: "operator-keep",
      cwd: "/tmp",
      windows: [{ panes: [{}] }],
      mode: "session",
      focus: false,
    });
    const herdrHostWrapped = {
      ...herdrHostDriver,
      async exec(_h, argv) {
        if (argv[0] === "herdr") return { code: 1, stdout: "", stderr: "no cli" };
        return herdrHostDriver.exec(_h, argv);
      },
    };
    await closePrefixedHostSessions(herdrHostWrapped, "linux-host", "lp-h1", "herdr", [
      "lp-h1-feat",
      "wr-lp-h1-feat",
    ]);
    expect(await herdrHostDriver.alive(hostRef1)).toBe(false);
    expect(await herdrHostDriver.alive(hostRef2)).toBe(true);

    const stubbornDriver = {
      async find(_host, name) {
        return name === "wr-lp-stubborn-a" ? "herdr:ref:stubborn" : null;
      },
      async alive() {
        return true;
      },
      async close() {},
      async exec() {
        return { code: 1, stdout: "", stderr: "" };
      },
    };
    await expect(
      closePrefixedHostSessions(stubbornDriver, "linux-host", "lp-stubborn", "tuios", [
        "lp-stubborn-a",
        "wr-lp-stubborn-a",
      ]),
    ).rejects.toThrow(/surviving prefixed host sessions.*wr-lp-stubborn-a/);

    const dir = makeTempDir("lp-fix1-local-");
    const lanePath = join(dir, "lane.mjs");
    writeFileSync(lanePath, "// fake lane\n", "utf8");
    const localDriver = createTestDriver({ id: "herdr", reportsState: true });
    let createdToolRef = null;
    await expect(
      runParity({
        mux: "herdr",
        only: "lane",
        prefix: "fix1loc",
        driver: localDriver,
        laneEntry: { path: lanePath, exists: true },
        sourceEnv: { PATH: "/usr/bin:/bin", HOME: dir, HERDR_SOCKET_PATH: join(dir, "h.sock") },
        cases: [
          {
            name: "exit-only-crash",
            command: "add",
            setup: [],
            argv: ["add", "--background", "{prefix}-leaked"],
            compare: ["exit"],
          },
        ],
        execTool: async ({ argv }) => {
          const handle = argv[argv.length - 1];
          createdToolRef = await localDriver.open(null, {
            name: `wr-${handle}`,
            cwd: dir,
            windows: [{ panes: [{}] }],
            mode: "session",
            focus: false,
          });
          throw new Error("boom-after-session-create");
        },
      }),
    ).rejects.toThrow("boom-after-session-create");
    expect(createdToolRef).toBeTruthy();
    expect(await localDriver.alive(createdToolRef)).toBe(false);

    const stubbornLocalAdapter = createDriverSessionAdapter({
      mux: "herdr",
      driver: {
        async open() {
          return "local:caller";
        },
        async find(_host, name) {
          return name === "wr-lp-loc-x" ? "local:leaked" : null;
        },
        async alive() {
          return true;
        },
        async close() {},
      },
      runPrefix: "lp-loc",
    });
    await expect(stubbornLocalAdapter.resetSessions(["lp-loc-x", "wr-lp-loc-x"])).rejects.toThrow(
      /surviving local sessions.*wr-lp-loc-x/,
    );

    const winFindDriver = {
      async exec(_h, argv) {
        if (argv[0] === "herdr") return { code: 1, stdout: "", stderr: "" };
        return {
          code: 0,
          stdout: JSON.stringify({
            hostRepo: "C:\\Users\\dev\\projects\\lp-w1\\0l\\scratch-repo",
            worktrees: [
              { path: "C:\\Users\\dev\\projects\\lp-w1\\0l\\lp-w1-feat", branch: "lp-w1-feat" },
            ],
            branches: [{ name: "lp-w1-feat", commits: 1, tree: "abc" }],
            files: null,
          }),
          stderr: "",
        };
      },
      async find(_h, name) {
        if (name === "wr-lp-w1-feat" || name === "lp-w1-feat") return "herdr:1:same-ref";
        return null;
      },
      async alive() {
        return true;
      },
    };
    const winFacts = await collectHostFacts({
      driver: winFindDriver,
      muxHost: "win-host",
      hostSession: { hostProjectsRunDir: "C:/Users/dev/projects/lp-w1", hostWorkrexRunRoot: null },
      slotId: "0l",
      tool: "lane",
      repoName: "scratch-repo",
      runPrefix: "lp-w1",
      compare: ["session"],
      mux: "herdr",
    });
    expect(winFacts.session).toHaveLength(1);
    expect(winFacts.session[0].label).toContain("lp-w1-feat");
  });

  test("fix 2: kills run-owned _remote-observer processes locally and remotely without touching operator observers", async () => {
    const runRoot = makeTempDir("lp-fix2-run-");
    const opRoot = makeTempDir("lp-fix2-op-");

    const signals = [];
    const aliveSet = new Set([41001, 41002, 41003]);
    const fakePsExec = (cmd) => {
      if (cmd === "ps") {
        return {
          code: 0,
          stdout: [
            `41001 1 workrex _remote-observer linux-host`,
            `41002 1 workrex _remote-observer linux-host`,
            `41003 1 tail -f ${runRoot}/log`,
          ].join("\n"),
          stderr: "",
        };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const killed = await killLocalMatchingProcesses([runRoot, "lp-obs"], fakePsExec, {
      runRoot,
      inspectProcessOwnership: (pid) => pid === 41001,
      killProcess: (pid, sig) => {
        if (sig === 0) {
          if (!aliveSet.has(pid)) throw new Error("ESRCH");
          return;
        }
        signals.push({ pid, sig });
        if (sig === "SIGTERM") aliveSet.delete(pid);
      },
    });
    expect(killed.sort((a, b) => a - b)).toEqual([41001, 41003]);
    expect(signals.some((s) => s.pid === 41002)).toBe(false);

    if (process.platform !== "win32") {
      const { spawn } = await import("node:child_process");
      const runStateDir = join(runRoot, "0w", "s");
      const opStateDir = join(opRoot, "s");
      mkdirSync(runStateDir, { recursive: true });
      mkdirSync(opStateDir, { recursive: true });

      const spawnObserver = (stateDir) =>
        spawn(process.execPath, ["-e", "setInterval(()=>{}, 10000)", "--", "workrex", "_remote-observer", "host-a"], {
          cwd: stateDir,
          env: { ...process.env, XDG_STATE_HOME: stateDir },
          stdio: "ignore",
        });

      const runObs = spawnObserver(runStateDir);
      const opObs = spawnObserver(opStateDir);
      const realExec = (cmd, args, opts = {}) => {
        const res = spawnSync(cmd, args, {
          encoding: "utf8",
          timeout: opts.timeoutMs ?? 5000,
          stdio: ["ignore", "pipe", "pipe"],
        });
        return { code: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
      };
      try {
        await new Promise((r) => setTimeout(r, 150));
        await killLocalMatchingProcesses([runRoot, "lp-real-obs"], realExec, { runRoot });
        await new Promise((r) => setTimeout(r, 150));

        const isAlive = (pid) => {
          try {
            process.kill(pid, 0);
            return true;
          } catch {
            return false;
          }
        };
        expect(isAlive(runObs.pid)).toBe(false);
        expect(isAlive(opObs.pid)).toBe(true);

        const remoteObsRoot = makeTempDir("lp-fix2-rem-");
        const remoteStateDir = join(remoteObsRoot, "0w");
        mkdirSync(remoteStateDir, { recursive: true });
        const remObs = spawnObserver(remoteStateDir);
        try {
          await new Promise((r) => setTimeout(r, 150));
          const testDriver = createTestDriver({ id: "rex" });
          await stopHostBackgroundProcesses({
            driver: testDriver,
            muxHost: "linux-host",
            hostSession: { hostWorkrexRunRoot: remoteObsRoot, hostProjectsRunDir: null },
            runRoot: null,
            runPrefix: "lp-rem-obs",
            execCommand: null,
          });
          await new Promise((r) => setTimeout(r, 150));
          expect(isAlive(remObs.pid)).toBe(false);
          expect(isAlive(opObs.pid)).toBe(true);
        } finally {
          try { remObs.kill("SIGKILL"); } catch {}
        }
      } finally {
        try { runObs.kill("SIGKILL"); } catch {}
        try { opObs.kill("SIGKILL"); } catch {}
      }
    }
  });

  test("fix 3: Rex host session cleanup checks exit codes on list/view/destroy/close and rejects survivors", async () => {
    const runPrefix = "lp-rexerr";

    await expect(
      closePrefixedHostSessions(
        { async exec() { return { code: 1, stdout: "", stderr: "server down" }; } },
        "linux-host",
        runPrefix,
        "rex",
      ),
    ).rejects.toThrow(/session\.list failed/);

    await expect(
      closePrefixedHostSessions(
        {
          async exec(_h, argv) {
            if (argv[4] === "session.list") {
              return { code: 0, stdout: JSON.stringify({ sessions: [{ id: "s1", label: "other" }] }), stderr: "" };
            }
            if (argv[4] === "session.view") {
              return { code: 1, stdout: "", stderr: "view failed" };
            }
            return { code: 0, stdout: "{}", stderr: "" };
          },
        },
        "linux-host",
        runPrefix,
        "rex",
      ),
    ).rejects.toThrow(/session\.view\(s1\) failed/);

    await expect(
      closePrefixedHostSessions(
        {
          async exec(_h, argv) {
            if (argv[4] === "session.list") {
              return {
                code: 0,
                stdout: JSON.stringify({ sessions: [{ id: "s2", label: `wr-${runPrefix}-a` }] }),
                stderr: "",
              };
            }
            if (argv[4] === "session.destroy") {
              return { code: 1, stdout: "", stderr: "permission denied" };
            }
            return { code: 0, stdout: "{}", stderr: "" };
          },
        },
        "linux-host",
        runPrefix,
        "rex",
      ),
    ).rejects.toThrow(/session\.destroy.*failed/);

    await expect(
      closePrefixedHostSessions(
        {
          async exec(_h, argv) {
            if (argv[4] === "session.list") {
              return {
                code: 0,
                stdout: JSON.stringify({
                  sessions: [
                    {
                      id: "s1",
                      label: "operator",
                      windows: [
                        { id: "w-keep", label: "editor" },
                        { id: "w-drop", label: `wr-${runPrefix}-w` },
                      ],
                    },
                  ],
                }),
                stderr: "",
              };
            }
            if (argv[2] === "window" && argv[3] === "close") {
              return { code: 1, stdout: "", stderr: "close refused" };
            }
            return { code: 0, stdout: "{}", stderr: "" };
          },
        },
        "linux-host",
        runPrefix,
        "rex",
      ),
    ).rejects.toThrow(/window close.*failed/);

    await expect(
      closePrefixedHostSessions(
        {
          async exec(_h, argv) {
            if (argv[4] === "session.list") {
              return {
                code: 0,
                stdout: JSON.stringify({ sessions: [{ id: "s3", label: `wr-${runPrefix}-zombie` }] }),
                stderr: "",
              };
            }
            return { code: 0, stdout: "{}", stderr: "" };
          },
        },
        "linux-host",
        runPrefix,
        "rex",
      ),
    ).rejects.toThrow(/surviving prefixed host sessions\/windows: session:wr-lp-rexerr-zombie/);
  });

  test("fix 4: per-slot Workrex cleanup restores shim and stops observers BEFORE deleting slot node root", async () => {
    const origContent = "#!/bin/sh\necho 'workrex 1.2.3'\n# untouched-orig\n";
    const fx = setupHostFixture({ shimMode: "existing", shimContent: origContent, shimPerms: 0o750 });
    const slotSteps = [];
    let shimContentAtCase1Start = null;
    let shimContentWhenSlotRemoved = null;

    const trackingDriver = {
      ...fx.driver,
      async exec(host, argv, opts) {
        if (
          Array.isArray(argv) &&
          argv[0] === "node" &&
          typeof argv[2] === "string" &&
          argv[2].includes("fs.rmSync") &&
          argv.some((a) => String(a).endsWith("/0w"))
        ) {
          shimContentWhenSlotRemoved = readFileSync(fx.shimPath, "utf8");
        }
        return fx.driver.exec(host, argv, opts);
      },
    };

    const res = await runParity({
      host: "linux-host",
      cases: [
        {
          name: "slot-0-mutates-shim",
          command: "remote",
          setup: [],
          argv: ["remote", "doctor", "{host}"],
          compare: ["exit"],
        },
        {
          name: "slot-1-sees-restored-shim",
          command: "remote",
          setup: [],
          argv: ["remote", "doctor", "{host}"],
          compare: ["exit"],
        },
      ],
      workrexPath: fx.workrexBin,
      laneEntry: { path: fx.laneEntryPath, exists: true },
      rex: createFakeRex(),
      driver: trackingDriver,
      operatorConfigDir: fx.opConfigDir,
      operatorWorkrexConfigPath: fx.opWxConfigPath,
      execCommand: fx.baseExecCommand,
      onSlotCleanupStep: (s) => slotSteps.push(s),
      execTool: async ({ tool }) => {
        if (tool === "workrex") {
          if (shimContentWhenSlotRemoved === null) {
            writeFileSync(fx.shimPath, "#!/bin/sh\necho 'mutated-in-slot-0'\n", "utf8");
            chmodSync(fx.shimPath, 0o700);
          } else {
            shimContentAtCase1Start = readFileSync(fx.shimPath, "utf8");
          }
        }
        return { code: 0, stdout: "ok\n", stderr: "" };
      },
    });

    expect(res.exitCode).toBe(0);
    expect(shimContentWhenSlotRemoved).toBe(origContent);
    expect(shimContentAtCase1Start).toBe(origContent);
    const firstRestoreIdx = slotSteps.indexOf("restore-shim");
    expect(firstRestoreIdx).toBeGreaterThanOrEqual(0);
    expect(slotSteps.slice(firstRestoreIdx, firstRestoreIdx + 4)).toEqual([
      "restore-shim",
      "kill-background",
      "close-host-sessions",
      "remove-host-dirs",
    ]);
  }, 15_000);

  test("fix 5: partial failure inside prepareHostRun cleans up created host dirs via runner finally and direct rollback", async () => {
    const fx = setupHostFixture();
    let putCount = 0;
    const failingDriver = {
      ...fx.driver,
      async put(host, localPath, hostPath) {
        putCount += 1;
        if (putCount === 2) {
          throw new Error("simulated-put-failure");
        }
        return fx.driver.put(host, localPath, hostPath);
      },
    };
    await expect(
      runParity({
        host: "linux-host",
        prefix: "fix5run",
        cases: [
          {
            name: "host-doc",
            command: "remote",
            setup: [],
            argv: ["remote", "doctor", "{host}"],
            compare: ["exit"],
          },
        ],
        workrexPath: fx.workrexBin,
        laneEntry: { path: fx.laneEntryPath, exists: true },
        rex: createFakeRex(),
        driver: failingDriver,
        operatorConfigDir: fx.opConfigDir,
        operatorWorkrexConfigPath: fx.opWxConfigPath,
        execCommand: fx.baseExecCommand,
        execTool: async () => ({ code: 0, stdout: "ok\n", stderr: "" }),
      }),
    ).rejects.toThrow("simulated-put-failure");

    const { readdirSync } = await import("node:fs");
    expect(readdirSync(fx.fakeHostProjects).filter((n) => n.startsWith("fix5run"))).toEqual([]);
    expect(
      readdirSync(fx.fakeHostHome).filter((n) => n.startsWith(".workrex-parity-fix5run")),
    ).toEqual([]);

    const fx2 = setupHostFixture();
    const hostPlan = await loadHostTarget({
      hostName: "linux-host",
      mux: "rex",
      repoRoot: fx2.root,
      needsWorkrex: true,
      operatorConfigDir: fx2.opConfigDir,
      operatorWorkrexConfigPath: fx2.opWxConfigPath,
    });
    const stubFile = join(fx2.root, "stub.mjs");
    const pluginFile = join(fx2.root, "plugin.mjs");
    writeFileSync(stubFile, "// stub\n");
    writeFileSync(pluginFile, "// plugin\n");
    let directPutCount = 0;
    const directFailDriver = {
      ...fx2.driver,
      async put(h, l, r) {
        directPutCount += 1;
        if (directPutCount === 2) throw new Error("direct-put-boom");
        return fx2.driver.put(h, l, r);
      },
    };
    await expect(
      prepareHostRun({
        driver: directFailDriver,
        muxHost: hostPlan.muxHost,
        hostPlan,
        runPrefix: "fix5direct",
        workrexPinName: "workrex-1.2.3",
        needsWorkrex: true,
        localStubPath: stubFile,
        localPluginPath: pluginFile,
      }),
    ).rejects.toThrow("direct-put-boom");
    expect(existsSync(join(fx2.fakeHostProjects, "fix5direct"))).toBe(false);
    expect(existsSync(join(fx2.fakeHostHome, ".workrex-parity-fix5direct"))).toBe(false);
  });

  test("fix 6: buildHostLaneTable expands leading ~ for target host and normalizes backslashes", async () => {
    const table = buildHostLaneTable(
      {
        "linux-host": { os: "linux", projects: "~/projects", rex: "linux-host" },
        "win-host": { os: "windows", projects: "~\\work\\projects", herdr: "win-host" },
      },
      "lp-tilde",
      "0l",
      { targetHostName: "linux-host", targetHostHome: "/home/dev" },
    );
    expect(table["linux-host"].projects).toBe("/home/dev/projects/lp-tilde/0l");
    expect(table["linux-host"].projects.startsWith("~")).toBe(false);

    const winTable = buildHostLaneTable(
      { "win-host": { os: "windows", projects: "~\\work\\projects", herdr: "win-host" } },
      "lp-tilde",
      "0l",
      { targetHostName: "win-host", targetHostHome: "C:/Users/dev" },
    );
    expect(winTable["win-host"].projects).toBe("C:/Users/dev/work/projects/lp-tilde/0l");

    const fx = setupHostFixture({ includeWorkrexRemote: false, includeHostBinary: false, shimMode: "absent" });
    writeFileSync(
      join(fx.opConfigDir, "config.yaml"),
      [
        "parity:",
        `  repo: ${JSON.stringify(fx.bareRepo)}`,
        "hosts:",
        "  linux-host:",
        '    os: "linux"',
        '    projects: "~/tilde-projects"',
        '    rex: "linux-host"',
      ].join("\n") + "\n",
      "utf8",
    );
    let writtenLaneProjects = null;
    const res = await runParity({
      host: "linux-host",
      only: "lane",
      cases: [
        {
          name: "tilde-check",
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
      execTool: async ({ env }) => {
        const parsed = parseYaml(readFileSync(join(env.XDG_CONFIG_HOME, "lane", "config.yaml"), "utf8"));
        writtenLaneProjects = parsed.hosts["linux-host"].projects;
        return { code: 0, stdout: "ok\n", stderr: "" };
      },
    });
    expect(res.exitCode).toBe(0);
    expect(writtenLaneProjects).toBe(`${fx.fakeHostHome}/tilde-projects/${res.runPrefix}/0l`);
    expect(writtenLaneProjects.includes("~")).toBe(false);
  });

  test("fix 7: buildToolEnv rescues co-located herdr, tuios, and tmux via run-owned symlink without exposing workrex or lane", () => {
    const root = makeTempDir("lp-fix7-muxbin-");
    const colocatedDir = join(root, "local-bin");
    mkdirSync(colocatedDir, { recursive: true });

    const makeExec = (name) => {
      const p = join(colocatedDir, name);
      writeFileSync(p, "#!/bin/sh\necho ok\n", "utf8");
      chmodSync(p, 0o755);
      return p;
    };
    makeExec("workrex");
    makeExec("lane");
    const herdrPath = makeExec("herdr");
    const tuiosPath = makeExec("tuios");
    const tmuxPath = makeExec("tmux");

    const sourceEnv = {
      PATH: `${colocatedDir}${PATH_DELIMITER}/usr/bin${PATH_DELIMITER}/bin`,
      HOME: root,
      SHELL: "/bin/sh",
    };

    expect(resolveMuxBinary({ mux: "herdr", sourceEnv })).toBe(herdrPath);
    expect(resolveMuxBinary({ mux: "tuios", sourceEnv })).toBe(tuiosPath);
    expect(resolveMuxBinary({ mux: "tmux", sourceEnv })).toBe(tmuxPath);

    for (const [muxName, expectedTarget] of [
      ["herdr", herdrPath],
      ["tuios", tuiosPath],
      ["tmux", tmuxPath],
    ]) {
      const slot = makeTempDir(`lp-fix7-${muxName}-`);
      const runDirs = {
        config: join(slot, "c"),
        state: join(slot, "s"),
        cache: join(slot, "k"),
        claude: join(slot, "cl"),
        codex: join(slot, "cx"),
        grok: join(slot, "gr"),
        pi: join(slot, "pi"),
        tmp: join(slot, "t"),
        muxBin: join(slot, "mb"),
      };
      const repoDir = join(slot, "r");
      const wtDir = join(slot, "w");
      for (const d of [...Object.values(runDirs), repoDir, wtDir]) mkdirSync(d, { recursive: true });
      buildToolConfigs({
        xdgConfigHome: runDirs.config,
        stubPath: "/usr/local/stub.mjs",
        nodePath: process.execPath,
        worktreeDir: wtDir,
      });
      const laneBin = join(slot, "lane.mjs");
      writeFileSync(laneBin, "// lane\n");

      const env = buildToolEnv({
        runDirs,
        sourceEnv,
        mux: muxName,
        muxEnv: {},
      });
      const entries = env.PATH.split(PATH_DELIMITER);
      expect(entries).not.toContain(colocatedDir);
      expect(entries).toContain(runDirs.muxBin);
      expect(readlinkSync(join(runDirs.muxBin, muxName))).toBe(expectedTarget);
      expect(existsSync(join(runDirs.muxBin, "workrex"))).toBe(false);
      expect(existsSync(join(runDirs.muxBin, "lane"))).toBe(false);

      expect(() =>
        assertLaunchGuard({
          tool: "lane",
          binaryPath: laneBin,
          argv: ["list"],
          cwd: repoDir,
          env,
          runCtx: {
            mux: muxName,
            runRoot: slot,
            repoDir,
            repoDirReal: repoDir,
            worktreeDir: wtDir,
            ownedDirs: [...Object.values(runDirs), repoDir, wtDir],
            isDriverSessionActive: () => true,
            nodePath: process.execPath,
            stubPath: "/usr/local/stub.mjs",
          },
        }),
      ).not.toThrow();
    }
  });

  test("fix 8: controller vs host branches are tagged distinctly, worktrees sort after normalization, and host git errors propagate", async () => {
    const fx = setupHostFixture();
    const diffRes = await runParity({
      host: "linux-host",
      cases: [
        {
          name: "branch-shadow-check",
          command: "add",
          setup: [],
          argv: ["add", "--remote", "{host}", "{prefix}-feat"],
          compare: ["exit", "branches"],
        },
      ],
      workrexPath: fx.workrexBin,
      laneEntry: { path: fx.laneEntryPath, exists: true },
      rex: createFakeRex(),
      driver: fx.driver,
      operatorConfigDir: fx.opConfigDir,
      operatorWorkrexConfigPath: fx.opWxConfigPath,
      execCommand: fx.baseExecCommand,
      execTool: async ({ tool, argv, cwd, env }) => {
        const branchName = argv[argv.length - 1];
        const prefix = branchName.replace(/-feat$/, "");
        if (tool === "workrex") {
          runGit(["branch", branchName], cwd);
          const parsed = parseYaml(readFileSync(join(env.XDG_CONFIG_HOME, "workrex", "config.yaml"), "utf8"));
          const hostRepo = join(parsed.remotes["linux-host"].path, "repos", "scratch-repo");
          mkdirSync(hostRepo, { recursive: true });
          runGit(["clone", fx.bareRepo, hostRepo], fx.root);
          runGit(["branch", branchName], hostRepo);
        } else {
          const parsed = parseYaml(readFileSync(join(env.XDG_CONFIG_HOME, "lane", "config.yaml"), "utf8"));
          const hostRepo = join(parsed.hosts["linux-host"].projects, "scratch-repo");
          mkdirSync(hostRepo, { recursive: true });
          runGit(["clone", fx.bareRepo, hostRepo], fx.root);
          runGit(["branch", branchName], hostRepo);
          expect(prefix).toBeTruthy();
        }
        return { code: 0, stdout: "ok\n", stderr: "" };
      },
    });
    expect(diffRes.exitCode).toBe(1);
    expect(diffRes.results[0].status).toBe("differs");
    expect(diffRes.results[0].firstDiff.fact).toBe("branches");

    const sortBase = process.platform === "win32" ? tmpdir() : "/tmp";
    const laneProjDir = realpathSync(mkdtempSync(join(sortBase, "zzz-lp-sort-")));
    const wxHomeDir = realpathSync(mkdtempSync(join(sortBase, "aaa-lp-sort-")));
    tempDirs.push(laneProjDir, wxHomeDir);
    const sortFx = setupHostFixture();
    const wxOpBinDir = join(wxHomeDir, ".workrex-node", "bin");
    mkdirSync(wxOpBinDir, { recursive: true });
    writeFileSync(join(wxOpBinDir, "workrex-1.2.3"), "#!/bin/sh\necho 'workrex 1.2.3'\n", "utf8");
    chmodSync(join(wxOpBinDir, "workrex-1.2.3"), 0o755);
    const sortRawDriver = createTestDriver({
      id: "rex",
      env: { ...process.env, HOME: wxHomeDir },
    });
    const sortDriver = {
      ...sortRawDriver,
      async exec(host, argv, opts) {
        if (Array.isArray(argv) && argv[0] === "rex") {
          if (argv.includes("session.list")) {
            return { code: 0, stdout: JSON.stringify({ sessions: [] }), stderr: "" };
          }
          return { code: 0, stdout: "{}", stderr: "" };
        }
        return sortRawDriver.exec(host, argv, opts);
      },
    };
    writeFileSync(
      join(sortFx.opConfigDir, "config.yaml"),
      [
        "parity:",
        `  repo: ${JSON.stringify(sortFx.bareRepo)}`,
        "hosts:",
        "  linux-host:",
        '    os: "linux"',
        `    projects: ${JSON.stringify(laneProjDir)}`,
        '    rex: "linux-host"',
      ].join("\n") + "\n",
      "utf8",
    );
    const sameSortRes = await runParity({
      host: "linux-host",
      cases: [
        {
          name: "worktree-sort-after-norm",
          command: "add",
          setup: [],
          argv: ["add", "--remote", "{host}", "{prefix}-wt"],
          compare: ["exit", "worktrees"],
        },
      ],
      workrexPath: sortFx.workrexBin,
      laneEntry: { path: sortFx.laneEntryPath, exists: true },
      rex: createFakeRex(),
      driver: sortDriver,
      operatorConfigDir: sortFx.opConfigDir,
      operatorWorkrexConfigPath: sortFx.opWxConfigPath,
      execCommand: sortFx.baseExecCommand,
      execTool: async ({ tool, argv, env }) => {
        const branchName = argv[argv.length - 1];
        if (tool === "workrex") {
          const parsed = parseYaml(readFileSync(join(env.XDG_CONFIG_HOME, "workrex", "config.yaml"), "utf8"));
          const slotRoot = parsed.remotes["linux-host"].path;
          const hostRepo = join(slotRoot, "repos", "scratch-repo");
          mkdirSync(hostRepo, { recursive: true });
          runGit(["clone", sortFx.bareRepo, hostRepo], sortFx.root);
          const wtPath = join(slotRoot, "projects", "r-deadbeef", "worktrees", branchName);
          mkdirSync(join(slotRoot, "projects", "r-deadbeef", "worktrees"), { recursive: true });
          runGit(["worktree", "add", "-b", branchName, wtPath], hostRepo);
        } else {
          const parsed = parseYaml(readFileSync(join(env.XDG_CONFIG_HOME, "lane", "config.yaml"), "utf8"));
          const slotRoot = parsed.hosts["linux-host"].projects;
          const hostRepo = join(slotRoot, "scratch-repo");
          mkdirSync(hostRepo, { recursive: true });
          runGit(["clone", sortFx.bareRepo, hostRepo], sortFx.root);
          const wtPath = join(slotRoot, "scratch-repo__worktrees", branchName);
          mkdirSync(join(slotRoot, "scratch-repo__worktrees"), { recursive: true });
          runGit(["worktree", "add", "-b", branchName, wtPath], hostRepo);
        }
        return { code: 0, stdout: "ok\n", stderr: "" };
      },
    });
    expect(sameSortRes.exitCode).toBe(0);
    expect(sameSortRes.results[0].status).toBe("same");

    const badRepoRoot = makeTempDir("lp-fix8-badgit-");
    const badSlotRepo = join(badRepoRoot, "lp-bad", "0l", "scratch-repo");
    mkdirSync(join(badSlotRepo, ".git"), { recursive: true });
    writeFileSync(join(badSlotRepo, ".git", "HEAD"), "corrupted-not-a-valid-git-dir\n");
    await expect(
      collectHostFacts({
        driver: createTestDriver({ id: "rex" }),
        muxHost: "linux-host",
        hostSession: { hostProjectsRunDir: join(badRepoRoot, "lp-bad"), hostWorkrexRunRoot: null },
        slotId: "0l",
        tool: "lane",
        repoName: "scratch-repo",
        runPrefix: "lp-bad",
        compare: ["worktrees", "branches"],
        mux: "rex",
      }),
    ).rejects.toThrow(/git worktree list --porcelain failed/);
  }, 15_000);

  test("fix 9: local Rex loads driver and checks reportsState via agents config, and absent-target cases are not skipped", async () => {
    const dir = makeTempDir("lp-fix9-");
    const lanePath = join(dir, "lane.mjs");
    writeFileSync(lanePath, "// fake lane\n", "utf8");

    expect(
      resolveCaseAgentKind(
        {
          name: "stub-agent-case",
          command: "status",
          setup: [["{tool}", "add", "--background", "--agent", "stub", "{prefix}-a"]],
          argv: ["status", "{prefix}-a"],
          compare: ["exit"],
        },
        { stub: { type: "claude" } },
      ),
    ).toBe("claude");

    expect(
      caseNeedsAgentState({
        name: "wait-missing-no-setup",
        command: "wait",
        setup: [],
        argv: ["wait", "{prefix}-missing"],
        compare: ["exit"],
      }),
    ).toBe(false);
    expect(
      caseNeedsAgentState({
        name: "send-wait-missing-no-setup",
        command: "send",
        setup: [],
        argv: ["send", "--wait", "{prefix}-missing", "hi"],
        compare: ["exit"],
      }),
    ).toBe(false);
    expect(
      caseNeedsAgentState({
        name: "status-missing-no-setup",
        command: "status",
        setup: [],
        argv: ["status", "{prefix}-missing"],
        compare: ["exit"],
      }),
    ).toBe(false);

    const localRexSeen = [];
    const localRexRes = await runParity({
      only: "lane",
      laneEntry: { path: lanePath, exists: true },
      rex: createFakeRex(),
      cases: [
        {
          name: "rex-stub-status",
          command: "status",
          setup: [["{tool}", "add", "--background", "--agent", "stub", "{prefix}-s"]],
          argv: ["status", "{prefix}-s"],
          compare: ["exit"],
        },
        {
          name: "rex-grok-status",
          command: "status",
          setup: [["{tool}", "add", "--background", "--agent", "grok", "{prefix}-g"]],
          argv: ["status", "{prefix}-g"],
          compare: ["exit"],
        },
        {
          name: "rex-claude-status",
          command: "status",
          setup: [["{tool}", "add", "--background", "--agent", "claude", "{prefix}-c"]],
          argv: ["status", "{prefix}-c"],
          compare: ["exit"],
        },
      ],
      execTool: async ({ argv }) => {
        localRexSeen.push(argv);
        return { code: 0, stdout: "ok\n", stderr: "" };
      },
    });
    expect(localRexRes.results.map((r) => [r.name, r.status])).toEqual([
      ["rex-stub-status", "lane"],
      ["rex-grok-status", "not-possible"],
      ["rex-claude-status", "lane"],
    ]);
    expect(localRexSeen).toHaveLength(4);

    const herdrGrokDriver = createTestDriver({
      id: "herdr",
      reportsState: (kind) => kind === "claude",
    });
    const herdrStubRes = await runParity({
      mux: "herdr",
      only: "lane",
      driver: herdrGrokDriver,
      laneEntry: { path: lanePath, exists: true },
      sourceEnv: { PATH: "/usr/bin:/bin", HOME: dir, HERDR_SOCKET_PATH: join(dir, "h.sock") },
      cases: [
        {
          name: "herdr-grok-wait",
          command: "wait",
          setup: [["{tool}", "add", "--background", "--agent", "grok", "{prefix}-w"]],
          argv: ["wait", "{prefix}-w"],
          compare: ["exit"],
        },
        {
          name: "herdr-stub-wait",
          command: "wait",
          setup: [["{tool}", "add", "--background", "--agent", "stub", "{prefix}-sw"]],
          argv: ["wait", "{prefix}-sw"],
          compare: ["exit"],
        },
      ],
      execTool: async () => ({ code: 0, stdout: "ok\n", stderr: "" }),
    });
    expect(herdrStubRes.results.map((r) => [r.name, r.status])).toEqual([
      ["herdr-grok-wait", "not-possible"],
      ["herdr-stub-wait", "lane"],
    ]);

    const strictRes = await runParity({
      mux: "tmux",
      only: "lane",
      strict: true,
      driver: createTestDriver({ id: "tmux", reportsState: false }),
      laneEntry: { path: lanePath, exists: true },
      sourceEnv: { PATH: "/usr/bin:/bin", HOME: dir, TMUX: "/tmp/tmux/default,1,0" },
      cases: [
        { name: "absent-wait", command: "wait", setup: [], argv: ["wait", "{prefix}-missing"], compare: ["exit"] },
        {
          name: "absent-send-wait",
          command: "send",
          setup: [],
          argv: ["send", "--wait", "{prefix}-missing", "hi"],
          compare: ["exit"],
        },
        {
          name: "absent-status",
          command: "status",
          setup: [],
          argv: ["status", "{prefix}-missing"],
          compare: ["exit"],
        },
      ],
      execTool: async () => ({ code: 70, stdout: "", stderr: "not implemented" }),
    });
    expect(strictRes.exitCode).toBe(1);
    expect(strictRes.results.map((r) => r.status)).toEqual(["missing", "missing", "missing"]);
  });

  test("fix 10: Windows hostNodePath with backslashes (with and without spaces) expands cleanly in .lane.yaml", async () => {
    for (const winNode of ["C:\\Program Files\\nodejs\\node.exe", "C:\\node\\node.exe"]) {
      const fx = setupHostFixture({
        hostName: "win-host",
        hostOs: "windows",
        hostMuxMappings: { herdr: "win-host" },
        includeWorkrexRemote: false,
        includeHostBinary: false,
        shimMode: "absent",
      });
      const rawDriver = createTestDriver({ id: "herdr", env: { ...process.env, HOME: fx.fakeHostHome } });
      const winProbeDriver = {
        ...rawDriver,
        async exec(host, argv, opts) {
          if (Array.isArray(argv) && argv[0] === "herdr") {
            return { code: 1, stdout: "", stderr: "intercepted" };
          }
          if (Array.isArray(argv) && argv[0] === "node" && typeof argv[2] === "string" && argv[2].includes("os.homedir()")) {
            return {
              code: 0,
              stdout: JSON.stringify({
                home: "C:\\Users\\dev",
                nodePath: winNode,
                platform: "win32",
              }),
              stderr: "",
            };
          }
          if (Array.isArray(argv) && argv[0] === "node" && typeof argv[2] === "string" && argv[2].includes("COLLECT_HOST_FACTS") === false && argv[2].includes("fs.mkdirSync")) {
            return { code: 0, stdout: "", stderr: "" };
          }
          if (Array.isArray(argv) && argv[0] === "node" && typeof argv[2] === "string" && argv[2].includes("fs.rmSync")) {
            return { code: 0, stdout: "", stderr: "" };
          }
          if (Array.isArray(argv) && argv[0] === "node" && typeof argv[2] === "string" && argv[2].includes("preferredRepoDir")) {
            return {
              code: 0,
              stdout: JSON.stringify({ hostRepo: null, worktrees: [], branches: [], files: null }),
              stderr: "",
            };
          }
          return rawDriver.exec(host, argv, opts);
        },
        async put() {},
      };

      const res = await runParity({
        host: "win-host",
        mux: "herdr",
        only: "lane",
        driver: winProbeDriver,
        laneEntry: { path: fx.laneEntryPath, exists: true },
        operatorConfigDir: fx.opConfigDir,
        operatorWorkrexConfigPath: fx.opWxConfigPath,
        execCommand: fx.baseExecCommand,
        cases: [
          {
            name: "win-lane-yaml-stub",
            command: "add",
            setup: [
              [
                "write",
                ".lane.yaml",
                [
                  "panes:",
                  '  - command: "exec {stub} --"',
                  "post_create:",
                  '  - "{stub} --marker ok.txt"',
                ].join("\n") + "\n",
              ],
            ],
            argv: ["add", "--background", "--remote", "{host}", "{prefix}-w"],
            compare: ["exit"],
          },
        ],
        execTool: async ({ cwd }) => {
          const yamlText = readFileSync(join(cwd, ".lane.yaml"), "utf8");
          expect(yamlText).not.toContain("\\");
          expect(yamlText).toContain(winNode.replace(/\\/g, "/"));
          return { code: 0, stdout: "ok\n", stderr: "" };
        },
      });
      expect(res.exitCode).toBe(0);
      expect(res.results[0].status).toBe("lane");
    }
  });

  test("fix 11: prepareHostWorkrexSlot dereferences relative symlinks and verifies regular executable pin", async () => {
    const root = makeTempDir("lp-fix11-");
    const opRoot = join(root, "op-node");
    const releasesDir = join(opRoot, "releases");
    const opBinDir = join(opRoot, "bin");
    mkdirSync(releasesDir, { recursive: true });
    mkdirSync(opBinDir, { recursive: true });

    const realTarget = join(releasesDir, "workrex-1.2.3");
    writeFileSync(realTarget, "#!/bin/sh\necho 'workrex 1.2.3'\n", "utf8");
    chmodSync(realTarget, 0o755);
    symlinkSync("../releases/workrex-1.2.3", join(opBinDir, "workrex-1.2.3"));

    const driver = createTestDriver({ id: "rex" });
    const runRoot = join(root, ".workrex-parity-lp-sym");
    const slotNodeRoot = await prepareHostWorkrexSlot({
      driver,
      muxHost: "linux-host",
      hostSession: {
        operatorNodeRoot: opRoot,
        hostWorkrexRunRoot: runRoot,
        workrexPinName: "workrex-1.2.3",
      },
      slotId: "0w",
    });

    const copiedPin = join(slotNodeRoot, "bin", "workrex-1.2.3");
    const st = lstatSync(copiedPin);
    expect(st.isSymbolicLink()).toBe(false);
    expect(st.isFile()).toBe(true);
    expect(st.mode & 0o111).toBeGreaterThan(0);
    expect(readFileSync(copiedPin, "utf8")).toContain("workrex 1.2.3");

    chmodSync(realTarget, 0o644);
    await expect(
      prepareHostWorkrexSlot({
        driver,
        muxHost: "linux-host",
        hostSession: {
          operatorNodeRoot: opRoot,
          hostWorkrexRunRoot: runRoot,
          workrexPinName: "workrex-1.2.3",
        },
        slotId: "1w",
      }),
    ).rejects.toThrow(/not executable/);

    rmSync(realTarget, { force: true });
    await expect(
      prepareHostWorkrexSlot({
        driver,
        muxHost: "linux-host",
        hostSession: {
          operatorNodeRoot: opRoot,
          hostWorkrexRunRoot: runRoot,
          workrexPinName: "workrex-1.2.3",
        },
        slotId: "2w",
      }),
    ).rejects.toThrow(/failed to prepare host Workrex slot/);
  });

  test("fix 12: resolveScratchRepoUrl always expands owner/repo slugs even if a matching local dir exists", () => {
    expect(existsSync("tools/lane-parity")).toBe(true);
    expect(resolveScratchRepoUrl("tools/lane-parity")).toBe(
      "https://github.com/tools/lane-parity.git",
    );
    expect(resolveScratchRepoUrl("./tools/lane-parity")).toBe("./tools/lane-parity");
    expect(resolveScratchRepoUrl("../some-repo")).toBe("../some-repo");
    expect(resolveScratchRepoUrl("/tmp/local-repo")).toBe("/tmp/local-repo");
    expect(resolveScratchRepoUrl("file:///tmp/local-repo")).toBe("file:///tmp/local-repo");
    expect(resolveScratchRepoUrl("C:\\repos\\local-repo")).toBe("C:\\repos\\local-repo");
  });

  test("consider 1: prepareHostRun refuses when ~/.local/bin/workrex already points into .workrex-parity-", async () => {
    const fxFile = setupHostFixture({
      shimMode: "existing",
      shimContent: "#!/bin/sh\nexec /home/dev/.workrex-parity-other/0w/bin/workrex-1.2.3 \"$@\"\n",
    });
    await expect(
      runParity({
        host: "linux-host",
        cases: [{ name: "c1", command: "remote", setup: [], argv: ["remote", "doctor", "{host}"], compare: ["exit"] }],
        workrexPath: fxFile.workrexBin,
        laneEntry: { path: fxFile.laneEntryPath, exists: true },
        rex: createFakeRex(),
        driver: fxFile.driver,
        operatorConfigDir: fxFile.opConfigDir,
        operatorWorkrexConfigPath: fxFile.opWxConfigPath,
        execCommand: fxFile.baseExecCommand,
        execTool: async () => ({ code: 0, stdout: "ok\n", stderr: "" }),
      }),
    ).rejects.toMatchObject({ code: "shim-points-to-parity-root" });

    const fxSym = setupHostFixture({ shimMode: "absent" });
    mkdirSync(join(fxSym.fakeHostHome, ".local", "bin"), { recursive: true });
    symlinkSync(
      join(fxSym.fakeHostHome, ".workrex-parity-concurrent", "0w", "bin", "workrex-1.2.3"),
      fxSym.shimPath,
    );
    await expect(
      runParity({
        host: "linux-host",
        cases: [{ name: "c2", command: "remote", setup: [], argv: ["remote", "doctor", "{host}"], compare: ["exit"] }],
        workrexPath: fxSym.workrexBin,
        laneEntry: { path: fxSym.laneEntryPath, exists: true },
        rex: createFakeRex(),
        driver: fxSym.driver,
        operatorConfigDir: fxSym.opConfigDir,
        operatorWorkrexConfigPath: fxSym.opWxConfigPath,
        execCommand: fxSym.baseExecCommand,
        execTool: async () => ({ code: 0, stdout: "ok\n", stderr: "" }),
      }),
    ).rejects.toMatchObject({ code: "shim-points-to-parity-root" });
  });

  test("consider 2: removes newly created empty ~/.local/bin and ~/.local on restore while preserving non-empty dirs", async () => {
    const fxEmpty = setupHostFixture({ shimMode: "absent" });
    const localDir = join(fxEmpty.fakeHostHome, ".local");
    const binDir = join(localDir, "bin");
    expect(existsSync(localDir)).toBe(false);

    const res1 = await runParity({
      host: "linux-host",
      prefix: "probe-85-c2a-",
      cases: [{ name: "c-empty", command: "remote", setup: [], argv: ["remote", "doctor", "{host}"], compare: ["exit"] }],
      workrexPath: fxEmpty.workrexBin,
      laneEntry: { path: fxEmpty.laneEntryPath, exists: true },
      rex: createFakeRex(),
      driver: fxEmpty.driver,
      operatorConfigDir: fxEmpty.opConfigDir,
      operatorWorkrexConfigPath: fxEmpty.opWxConfigPath,
      execCommand: fxEmpty.baseExecCommand,
      execTool: async ({ tool, env }) => {
        if (tool === "workrex") {
          const wxCfg = readFileSync(join(env.XDG_CONFIG_HOME, "workrex", "config.yaml"), "utf8");
          const m = wxCfg.match(/([^\s"']+\.workrex-parity-[^\s"']+)/);
          mkdirSync(binDir, { recursive: true });
          writeFileSync(fxEmpty.shimPath, `#!/bin/sh\nexec ${m[1]}/bin/workrex-1.2.3 "$@"\n`, "utf8");
        }
        return { code: 0, stdout: "ok\n", stderr: "" };
      },
    });
    expect(res1.exitCode).toBe(0);
    expect(existsSync(fxEmpty.shimPath)).toBe(false);
    expect(existsSync(binDir)).toBe(false);
    expect(existsSync(localDir)).toBe(false);

    const fxKeep = setupHostFixture({ shimMode: "absent" });
    const keepBinDir = join(fxKeep.fakeHostHome, ".local", "bin");
    const otherTool = join(keepBinDir, "other-tool");
    mkdirSync(keepBinDir, { recursive: true });
    writeFileSync(otherTool, "#!/bin/sh\necho keep\n", "utf8");

    const res2 = await runParity({
      host: "linux-host",
      prefix: "probe-85-c2b-",
      cases: [{ name: "c-keep", command: "remote", setup: [], argv: ["remote", "doctor", "{host}"], compare: ["exit"] }],
      workrexPath: fxKeep.workrexBin,
      laneEntry: { path: fxKeep.laneEntryPath, exists: true },
      rex: createFakeRex(),
      driver: fxKeep.driver,
      operatorConfigDir: fxKeep.opConfigDir,
      operatorWorkrexConfigPath: fxKeep.opWxConfigPath,
      execCommand: fxKeep.baseExecCommand,
      execTool: async ({ tool, env }) => {
        if (tool === "workrex") {
          const wxCfg = readFileSync(join(env.XDG_CONFIG_HOME, "workrex", "config.yaml"), "utf8");
          const m = wxCfg.match(/([^\s"']+\.workrex-parity-[^\s"']+)/);
          writeFileSync(fxKeep.shimPath, `#!/bin/sh\nexec ${m[1]}/bin/workrex-1.2.3 "$@"\n`, "utf8");
        }
        return { code: 0, stdout: "ok\n", stderr: "" };
      },
    });
    expect(res2.exitCode).toBe(0);
    expect(existsSync(fxKeep.shimPath)).toBe(false);
    expect(existsSync(otherTool)).toBe(true);
  }, 15_000);

  test("consider 3: treats directory at ~/.local/bin/workrex as untouched and skips workrex --version", async () => {
    const fx = setupHostFixture({ shimMode: "absent" });
    mkdirSync(fx.shimPath, { recursive: true });
    const sentinelFile = join(fx.shimPath, "keep.txt");
    writeFileSync(sentinelFile, "do-not-delete\n", "utf8");

    let versionChecked = false;
    const wrappedDriver = {
      ...fx.driver,
      async exec(host, argv, opts) {
        if (Array.isArray(argv) && argv[0] === fx.shimPath && argv[1] === "--version") {
          versionChecked = true;
        }
        return fx.driver.exec(host, argv, opts);
      },
    };

    const res = await runParity({
      host: "linux-host",
      cases: [{ name: "dir-shim", command: "remote", setup: [], argv: ["remote", "doctor", "{host}"], compare: ["exit"] }],
      workrexPath: fx.workrexBin,
      laneEntry: { path: fx.laneEntryPath, exists: true },
      rex: createFakeRex(),
      driver: wrappedDriver,
      operatorConfigDir: fx.opConfigDir,
      operatorWorkrexConfigPath: fx.opWxConfigPath,
      execCommand: fx.baseExecCommand,
      execTool: async () => ({ code: 0, stdout: "ok\n", stderr: "" }),
    });

    expect(res.exitCode).toBe(0);
    expect(lstatSync(fx.shimPath).isDirectory()).toBe(true);
    expect(readFileSync(sentinelFile, "utf8")).toBe("do-not-delete\n");
    expect(versionChecked).toBe(false);
  });

  test("consider 4: collectHostFacts captures real windowCount/blockCount from herdr/tuios snapshots and driver.sessionStats", async () => {
    const herdrDriver = {
      async exec(_h, argv) {
        if (argv[0] === "herdr" && argv[1] === "api" && argv[2] === "snapshot") {
          return {
            code: 0,
            stdout: JSON.stringify({
              result: {
                snapshot: {
                  workspaces: [{ workspace_id: "ws-1", label: "wr-lp-c4-feat" }],
                  tabs: [
                    { tab_id: "t-1", workspace_id: "ws-1", label: "main" },
                    { tab_id: "t-2", workspace_id: "ws-1", label: "aux" },
                  ],
                  panes: [
                    { pane_id: "p-1", tab_id: "t-1", workspace_id: "ws-1" },
                    { pane_id: "p-2", tab_id: "t-1", workspace_id: "ws-1" },
                    { pane_id: "p-3", tab_id: "t-2", workspace_id: "ws-1" },
                  ],
                },
              },
            }),
            stderr: "",
          };
        }
        return {
          code: 0,
          stdout: JSON.stringify({ hostRepo: null, worktrees: [], branches: [], files: null }),
          stderr: "",
        };
      },
      async find(_h, name) {
        return name === "wr-lp-c4-feat" ? "herdr:1:ws1" : null;
      },
      async alive() {
        return true;
      },
    };
    const herdrFacts = await collectHostFacts({
      driver: herdrDriver,
      muxHost: "linux-host",
      hostSession: { hostProjectsRunDir: "/srv/p/lp-c4", hostWorkrexRunRoot: null },
      slotId: "0l",
      tool: "lane",
      repoName: "scratch-repo",
      runPrefix: "lp-c4",
      compare: ["session"],
      mux: "herdr",
    });
    expect(herdrFacts.session).toEqual([
      { kind: "session", label: "wr-lp-c4-feat", windowCount: 2, blockCount: 3 },
    ]);

    const tuiosDriver = {
      async exec(_h, argv) {
        if (argv[0] === "tuios" && argv[1] === "list-sessions") {
          return {
            code: 0,
            stdout: JSON.stringify({
              sessions: [{ name: "wr-lp-c4-t", window_count: 3, pane_count: 5 }],
            }),
            stderr: "",
          };
        }
        return {
          code: 0,
          stdout: JSON.stringify({ hostRepo: null, worktrees: [], branches: [], files: null }),
          stderr: "",
        };
      },
      async find(_h, name) {
        return name === "wr-lp-c4-t" ? "tuios:ref:1" : null;
      },
      async alive() {
        return true;
      },
    };
    const tuiosFacts = await collectHostFacts({
      driver: tuiosDriver,
      muxHost: "linux-host",
      hostSession: { hostProjectsRunDir: "/srv/p/lp-c4", hostWorkrexRunRoot: null },
      slotId: "0l",
      tool: "lane",
      repoName: "scratch-repo",
      runPrefix: "lp-c4",
      compare: ["session"],
      mux: "tuios",
    });
    expect(tuiosFacts.session).toEqual([
      { kind: "session", label: "wr-lp-c4-t", windowCount: 3, blockCount: 5 },
    ]);

    const statsDriver = {
      async exec() {
        return {
          code: 0,
          stdout: JSON.stringify({ hostRepo: null, worktrees: [], branches: [], files: null }),
          stderr: "",
        };
      },
      async find(_h, name) {
        return name === "lp-c4-stats" ? "ref:stats" : null;
      },
      async alive() {
        return true;
      },
      async sessionStats(ref) {
        return ref === "ref:stats" ? { kind: "window", windowCount: 1, blockCount: 4 } : null;
      },
    };
    const statsFacts = await collectHostFacts({
      driver: statsDriver,
      muxHost: "linux-host",
      hostSession: { hostProjectsRunDir: "/srv/p/lp-c4", hostWorkrexRunRoot: null },
      slotId: "0l",
      tool: "lane",
      repoName: "scratch-repo",
      runPrefix: "lp-c4",
      compare: ["session"],
      mux: "tmux",
      expandedCase: { argv: ["add", "lp-c4-stats"], setup: [] },
    });
    expect(statsFacts.session).toEqual([
      { kind: "window", label: "lp-c4-stats", windowCount: 1, blockCount: 4 },
    ]);
  });

  test("destroys hashed host Rex session even when kill-background empties its windows first", async () => {
    const runPrefix = "probe-85-empty1";
    let windowsEmptied = false;
    let sessionDestroyed = false;
    const steps = [];

    const fakeDriver = {
      async exec(_host, argv) {
        if (argv[0] === "node" && String(argv[2] ?? "").includes("ps")) {
          windowsEmptied = true;
          return { code: 0, stdout: "", stderr: "" };
        }
        if (argv[0] === "rex") {
          if (argv[4] === "session.list") {
            const sessions = [{ id: "session:1111", label: "operator-work" }];
            if (!sessionDestroyed) {
              sessions.push({ id: "session:9999", label: "wr7ef22648.xcee02af0c5a8-0" });
            }
            return { code: 0, stdout: JSON.stringify({ sessions }), stderr: "" };
          }
          if (argv[4] === "session.view") {
            if (argv[5].includes("9999")) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  id: "session:9999",
                  label: "wr7ef22648.xcee02af0c5a8-0",
                  windows: windowsEmptied
                    ? []
                    : [{ id: "win:1", label: `wm-${runPrefix}-remote`, blocks: [{ id: "b1" }] }],
                }),
                stderr: "",
              };
            }
            return {
              code: 0,
              stdout: JSON.stringify({
                id: "session:1111",
                label: "operator-work",
                windows: [{ id: "win:keep", label: "editor", blocks: [{ id: "b0" }] }],
              }),
              stderr: "",
            };
          }
          if (argv[4] === "session.destroy" && argv[5].includes("9999")) {
            sessionDestroyed = true;
            return { code: 0, stdout: "{}", stderr: "" };
          }
          return { code: 0, stdout: "{}", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    };

    const { cleanupHostSlot } = await import("../tools/lane-parity/hosts.mjs");
    await cleanupHostSlot({
      driver: fakeDriver,
      muxHost: "linux-host",
      hostSession: {
        hostProjectsRunDir: `/srv/projects/${runPrefix}`,
        hostWorkrexRunRoot: `/home/dev/.workrex-parity-${runPrefix}`,
        shimSnapshot: null,
      },
      slotId: "0w",
      runPrefix,
      mux: "rex",
      tool: "workrex",
      onCleanupStep: (s) => steps.push(s),
    });

    expect(steps).toEqual(["restore-shim", "kill-background", "close-host-sessions", "remove-host-dirs"]);
    expect(windowsEmptied).toBe(true);
    expect(sessionDestroyed).toBe(true);
  });
});

describe("PR #217 round 2 review fixes (9 act-on + 1 consider)", () => {
  test("r3-1: status remote lane on host runs under --mux rex and reports not-possible when driver reportsState(claude) is false", async () => {
    const fx = setupHostFixture();
    const remoteStatusCase = {
      name: "status remote lane on host",
      command: "status",
      setup: [["{tool}", "add", "--background", "--agent", "stub", "--remote", "{host}", "{prefix}-remote"]],
      argv: ["status", "{prefix}-remote"],
      compare: ["exit"],
    };

    const rexRes = await runParity({
      host: "linux-host",
      mux: "rex",
      only: "lane",
      cases: [remoteStatusCase],
      workrexPath: fx.workrexBin,
      laneEntry: { path: fx.laneEntryPath, exists: true },
      rex: createFakeRex(),
      driver: {
        ...fx.driver,
        reportsState: (kind) => kind === "claude" || kind === "codex",
      },
      operatorConfigDir: fx.opConfigDir,
      operatorWorkrexConfigPath: fx.opWxConfigPath,
      execCommand: fx.baseExecCommand,
      execTool: async () => ({ code: 0, stdout: "ok\n", stderr: "" }),
    });
    expect(rexRes.results[0].status).toBe("lane");

    const herdrRes = await runParity({
      host: "linux-host",
      mux: "herdr",
      only: "lane",
      cases: [remoteStatusCase],
      laneEntry: { path: fx.laneEntryPath, exists: true },
      driver: {
        ...fx.driver,
        reportsState: () => false,
      },
      operatorConfigDir: fx.opConfigDir,
      operatorWorkrexConfigPath: fx.opWxConfigPath,
      sourceEnv: { PATH: "/usr/bin:/bin", HOME: fx.root, HERDR_SOCKET_PATH: join(fx.root, "h.sock") },
      execCommand: fx.baseExecCommand,
      execTool: async () => ({ code: 0, stdout: "ok\n", stderr: "" }),
    });
    expect(herdrRes.results[0].status).toBe("not-possible");

    const tmuxLocalRes = await runParity({
      mux: "tmux",
      only: "lane",
      cases: [
        {
          name: "local-stub-status",
          command: "status",
          setup: [["{tool}", "add", "--background", "--agent", "stub", "{prefix}-s"]],
          argv: ["status", "{prefix}-s"],
          compare: ["exit"],
        },
      ],
      laneEntry: { path: fx.laneEntryPath, exists: true },
      driver: createTestDriver({ id: "tmux", reportsState: () => false }),
      sourceEnv: { PATH: "/usr/bin:/bin", HOME: fx.root, TMUX: "/tmp/tmux/default,1,0" },
      execTool: async () => ({ code: 0, stdout: "ok\n", stderr: "" }),
    });
    expect(tmuxLocalRes.results[0].status).toBe("not-possible");
  }, 15_000);

  test("r3-2: failed restoreHostShim or failed stopHostBackgroundProcesses preserves Workrex node root and fails loudly", async () => {
    const runPrefix = "probe-85-r3f2";
    const removedOnShimFail = [];
    const shimFailDriver = {
      async exec(_h, argv) {
        if (argv[0] === "node" && String(argv[2] ?? "").includes("shimPath")) {
          return { code: 1, stdout: "", stderr: "permission denied restoring shim" };
        }
        if (argv[0] === "node" && String(argv[2] ?? "").includes("rmSync")) {
          removedOnShimFail.push(...argv.slice(4));
          return { code: 0, stdout: "", stderr: "" };
        }
        if (argv[0] === "rex" && argv[4] === "session.list") {
          return { code: 0, stdout: JSON.stringify({ sessions: [] }), stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    };
    const hostSession = {
      hostProjectsRunDir: `/srv/projects/${runPrefix}`,
      hostProjectsBase: "/srv/projects",
      hostWorkrexRunRoot: `/home/dev/.workrex-parity-${runPrefix}`,
      operatorNodeRoot: "/home/dev/.workrex-node",
      shimSnapshot: { exists: true, isSymlink: false, contentBase64: "YQ==", mode: 0o755, shimPath: "/home/dev/.local/bin/workrex" },
    };

    await expect(
      cleanupHostSlot({
        driver: shimFailDriver,
        muxHost: "linux-host",
        hostSession,
        slotId: "0w",
        runPrefix,
        mux: "rex",
        tool: "workrex",
      }),
    ).rejects.toThrow(/restore-shim failed/);
    expect(removedOnShimFail).toEqual([`/srv/projects/${runPrefix}/0w`]);

    const removedOnStopFail = [];
    const stopFailDriver = {
      async exec(_h, argv) {
        if (argv[0] === "node" && String(argv[2] ?? "").includes("ps")) {
          return { code: 1, stdout: "", stderr: "remote ps exploded" };
        }
        if (argv[0] === "node" && String(argv[2] ?? "").includes("rmSync")) {
          removedOnStopFail.push(...argv.slice(4));
          return { code: 0, stdout: "", stderr: "" };
        }
        if (argv[0] === "rex" && argv[4] === "session.list") {
          return { code: 0, stdout: JSON.stringify({ sessions: [] }), stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    };
    await expect(
      cleanupHostRun({
        driver: stopFailDriver,
        muxHost: "linux-host",
        hostSession: { ...hostSession, shimSnapshot: null },
        runPrefix,
        mux: "rex",
      }),
    ).rejects.toThrow(/remote process stop failed/);
    expect(removedOnStopFail).toEqual([`/srv/projects/${runPrefix}`]);
  });

  test("r3-3: Rex cleanup never destroys unprefixed sessions or hashed sessions that gained a non-prefixed window", async () => {
    const runPrefix = "probe-85-r3s3";
    const rexCalls = [];
    const sessionsState = new Map([
      [
        "session:user-unprefixed",
        {
          id: "session:user-unprefixed",
          label: "operator-main",
          windows: [{ id: "win:p1", label: `${runPrefix}-lane`, blocks: [{ id: "b1" }] }],
        },
      ],
      [
        "session:hashed-gained-editor",
        {
          id: "session:hashed-gained-editor",
          label: "wrdeadbeef.x12345678-0",
          windows: [
            { id: "win:p2", label: `wm-${runPrefix}-remote`, blocks: [{ id: "b2" }] },
            { id: "win:editor", label: "editor", blocks: [{ id: "b3" }] },
          ],
        },
      ],
      [
        "session:prefixed-owned",
        {
          id: "session:prefixed-owned",
          label: `wr-${runPrefix}-owned`,
          windows: [{ id: "win:p3", label: "agent", blocks: [{ id: "b4" }] }],
        },
      ],
    ]);

    const fakeDriver = {
      async exec(_h, argv) {
        if (argv[0] !== "rex") return { code: 0, stdout: "", stderr: "" };
        rexCalls.push(argv);
        if (argv[4] === "session.list") {
          return {
            code: 0,
            stdout: JSON.stringify({
              sessions: [...sessionsState.values()].map((s) => ({ id: s.id, label: s.label })),
            }),
            stderr: "",
          };
        }
        if (argv[4] === "session.view") {
          const { session_id } = JSON.parse(argv[5]);
          return { code: 0, stdout: JSON.stringify(sessionsState.get(session_id) ?? {}), stderr: "" };
        }
        if (argv[4] === "session.destroy") {
          const { session_id } = JSON.parse(argv[5]);
          sessionsState.delete(session_id);
          return { code: 0, stdout: "{}", stderr: "" };
        }
        if (argv[2] === "window" && argv[3] === "close") {
          const sId = argv[5];
          const wId = argv[6];
          const sess = sessionsState.get(sId);
          if (sess) sess.windows = sess.windows.filter((w) => w.id !== wId);
          return { code: 0, stdout: "", stderr: "" };
        }
        return { code: 0, stdout: "{}", stderr: "" };
      },
    };

    await closePrefixedHostSessions(fakeDriver, "linux-host", runPrefix, "rex", [], {
      exclusiveSessionIds: new Set(["session:hashed-gained-editor", "session:user-unprefixed"]),
    });

    expect(sessionsState.has("session:user-unprefixed")).toBe(true);
    expect(sessionsState.has("session:hashed-gained-editor")).toBe(true);
    expect(sessionsState.get("session:hashed-gained-editor").windows.map((w) => w.label)).toEqual(["editor"]);
    expect(sessionsState.has("session:prefixed-owned")).toBe(false);
    expect(rexCalls.some((c) => c[4] === "session.destroy" && c[5].includes("user-unprefixed"))).toBe(false);
    expect(rexCalls.some((c) => c[4] === "session.destroy" && c[5].includes("hashed-gained-editor"))).toBe(false);
    expect(rexCalls.some((c) => c[4] === "session.destroy" && c[5].includes("prefixed-owned"))).toBe(true);
    expect(rexCalls.some((c) => c[2] === "window" && c[3] === "close" && c[6] === "win:p1")).toBe(true);
    expect(rexCalls.some((c) => c[2] === "window" && c[3] === "close" && c[6] === "win:p2")).toBe(true);
  });

  test("r3-4: shell candidates, multi-ref Herdr close loop, and no nested Herdr tab double-counting", async () => {
    const candidates = extractPrefixedSessionCandidates({
      expandedCase: { argv: ["shell", "lp-sh-a"], setup: [] },
      runPrefix: "lp-sh",
    });
    expect(candidates).toContain("lp-sh-a-shell");
    expect(candidates).toContain("wr-lp-sh-a-shell");

    const liveRefsByLabel = new Map([
      ["wr-lp-sh-dup", ["herdr:1:tab-a", "herdr:1:tab-b", "herdr:1:ws-a"]],
      ["wr-lp-sh-a-shell", ["herdr:1:shell-1"]],
    ]);
    const closed = [];
    const multiDriver = {
      async exec() {
        return { code: 1, stdout: "", stderr: "" };
      },
      async find(_h, name) {
        const list = liveRefsByLabel.get(name);
        return list && list.length > 0 ? list[0] : null;
      },
      async alive(ref) {
        for (const list of liveRefsByLabel.values()) {
          if (list.includes(ref)) return true;
        }
        return false;
      },
      async close(ref) {
        closed.push(ref);
        for (const [k, list] of liveRefsByLabel) {
          liveRefsByLabel.set(k, list.filter((r) => r !== ref));
        }
      },
    };
    await closePrefixedHostSessions(multiDriver, "linux-host", "lp-sh", "herdr", [
      "wr-lp-sh-dup",
      "wr-lp-sh-a-shell",
    ]);
    expect(closed).toEqual(["herdr:1:tab-a", "herdr:1:tab-b", "herdr:1:ws-a", "herdr:1:shell-1"]);

    const nestedHerdrDriver = {
      async exec(_h, argv) {
        if (argv[0] === "herdr" && argv[1] === "api" && argv[2] === "snapshot") {
          return {
            code: 0,
            stdout: JSON.stringify({
              result: {
                snapshot: {
                  workspaces: [
                    { workspace_id: "ws-pref", label: "wr-lp-nest-ws" },
                    { workspace_id: "ws-user", label: "user-ws" },
                  ],
                  tabs: [
                    { tab_id: "t-1", workspace_id: "ws-pref", label: "lp-nest-tab1" },
                    { tab_id: "t-2", workspace_id: "ws-pref", label: "lp-nest-tab2" },
                    { tab_id: "t-3", workspace_id: "ws-user", label: "wr-lp-nest-standalone" },
                  ],
                  panes: [
                    { pane_id: "p-1", tab_id: "t-1", workspace_id: "ws-pref" },
                    { pane_id: "p-2", tab_id: "t-2", workspace_id: "ws-pref" },
                    { pane_id: "p-3", tab_id: "t-3", workspace_id: "ws-user" },
                  ],
                },
              },
            }),
            stderr: "",
          };
        }
        return {
          code: 0,
          stdout: JSON.stringify({ hostRepo: null, worktrees: [], branches: [], files: null }),
          stderr: "",
        };
      },
      async find(_h, name) {
        if (name === "wr-lp-nest-ws") return "herdr:1:ws-pref";
        if (name === "lp-nest-tab1") return "herdr:1:t-1";
        if (name === "lp-nest-tab2") return "herdr:1:t-2";
        if (name === "wr-lp-nest-standalone") return "herdr:1:t-3";
        return null;
      },
      async alive() {
        return true;
      },
    };
    const facts = await collectHostFacts({
      driver: nestedHerdrDriver,
      muxHost: "linux-host",
      hostSession: { hostProjectsRunDir: "/srv/p/lp-nest", hostWorkrexRunRoot: null },
      slotId: "0l",
      tool: "lane",
      repoName: "scratch-repo",
      runPrefix: "lp-nest",
      compare: ["session"],
      mux: "herdr",
      expandedCase: { argv: ["add", "lp-nest-tab1"], setup: [] },
    });
    expect(facts.session).toEqual([
      { kind: "session", label: "wr-lp-nest-ws", windowCount: 2, blockCount: 2 },
      { kind: "window", label: "wr-lp-nest-standalone", windowCount: 1, blockCount: 1 },
    ]);
  });

  test("r3-5: non-Rex host and local cleanup propagate driver.find and driver.alive transport errors", async () => {
    const brokenFindDriver = {
      async exec() {
        return { code: 1, stdout: "", stderr: "" };
      },
      async find() {
        throw new Error("daemon socket disconnected");
      },
      async close() {},
    };
    await expect(
      closePrefixedHostSessions(brokenFindDriver, "linux-host", "lp-err", "herdr", ["lp-err-a"]),
    ).rejects.toThrow(/daemon socket disconnected/);

    const localAdapterFind = createDriverSessionAdapter({
      mux: "herdr",
      driver: brokenFindDriver,
      runPrefix: "lp-err",
    });
    await expect(localAdapterFind.resetSessions(["lp-err-a"])).rejects.toThrow(
      /daemon socket disconnected/,
    );

    const brokenAliveDriver = {
      async exec() {
        return { code: 1, stdout: "", stderr: "" };
      },
      async find(_h, name) {
        return name === "lp-err-a" ? "herdr:1:r1" : null;
      },
      async alive() {
        throw new Error("alive RPC timeout");
      },
      async close() {},
    };
    await expect(
      closePrefixedHostSessions(brokenAliveDriver, "linux-host", "lp-err", "herdr", ["lp-err-a"]),
    ).rejects.toThrow(/alive RPC timeout/);

    const localAdapterAlive = createDriverSessionAdapter({
      mux: "herdr",
      driver: brokenAliveDriver,
      runPrefix: "lp-err",
    });
    await expect(localAdapterAlive.resetSessions(["lp-err-a"])).rejects.toThrow(
      /alive RPC timeout/,
    );
  });

  test("r3-6: host alias named 'host' keeps structural branch location 'host' and 'local' intact", async () => {
    const fx = setupHostFixture({ hostName: "host", hostMuxMappings: { rex: "host" } });
    const res = await runParity({
      host: "host",
      only: "lane",
      cases: [
        {
          name: "branch-loc-host-alias",
          command: "remote",
          setup: [],
          argv: ["remote", "doctor", "{host}"],
          compare: ["exit", "branches"],
        },
      ],
      workrexPath: fx.workrexBin,
      laneEntry: { path: fx.laneEntryPath, exists: true },
      rex: createFakeRex(),
      driver: fx.driver,
      operatorConfigDir: fx.opConfigDir,
      operatorWorkrexConfigPath: fx.opWxConfigPath,
      execCommand: fx.baseExecCommand,
      execTool: async ({ cwd, env }) => {
        const laneCfg = readFileSync(join(env.XDG_CONFIG_HOME, "lane", "config.yaml"), "utf8");
        const m = laneCfg.match(/projects:\s*["']?([^"'\n]+)["']?/);
        const hostSlotDir = m[1].trim();
        const runPrefix = hostSlotDir.split("/").slice(-2, -1)[0];
        mkdirSync(hostSlotDir, { recursive: true });
        runGit(["clone", fx.bareRepo, join(hostSlotDir, "scratch-repo")], hostSlotDir);
        runGit(["checkout", "-b", `${runPrefix}-b1`], join(hostSlotDir, "scratch-repo"));
        expect(cwd).toBeTruthy();
        return { code: 0, stdout: "host ready\n", stderr: "" };
      },
      prefix: "probe-host-",
    });
    expect(res.exitCode).toBe(0);
    const branches = res.results[0].facts.branches;
    expect(branches.some((b) => b.location === "local")).toBe(true);
    expect(branches.some((b) => b.location === "host")).toBe(true);
    expect(branches.some((b) => b.location === "<HOST>")).toBe(false);
    expect(res.results[0].facts.stdout).toBe("<HOST> ready\n");
  }, 15_000);

  test("r3-7: buildToolEnv prepends rescued co-located mux symlink dir and explicit muxBin dir ahead of PATH", () => {
    const root = makeTempDir("lp-r3f7-");
    const colocDir = join(root, "coloc");
    const sysDir = join(root, "sys");
    const customDir = join(root, "custom");
    const muxLinkDir = join(root, "run-mb");
    mkdirSync(colocDir, { recursive: true });
    mkdirSync(sysDir, { recursive: true });
    mkdirSync(customDir, { recursive: true });
    for (const f of [
      join(colocDir, "herdr"),
      join(colocDir, "workrex"),
      join(sysDir, "herdr"),
      join(customDir, "herdr"),
    ]) {
      writeFileSync(f, "#!/bin/sh\n", "utf8");
      chmodSync(f, 0o755);
    }
    const runDirs = {
      config: join(root, "c"),
      state: join(root, "s"),
      cache: join(root, "k"),
      claude: join(root, "cl"),
      codex: join(root, "cx"),
      grok: join(root, "gr"),
      pi: join(root, "pi"),
      tmp: join(root, "t"),
      muxBin: muxLinkDir,
    };

    const rescued = buildToolEnv({
      runDirs,
      mux: "herdr",
      sourceEnv: { PATH: `${colocDir}:${sysDir}`, HOME: root },
    });
    const rescuedEntries = rescued.PATH.split(":");
    expect(rescuedEntries[0]).toBe(muxLinkDir);
    expect(rescuedEntries.indexOf(sysDir)).toBeGreaterThan(0);

    const explicit = buildToolEnv({
      runDirs,
      mux: "herdr",
      muxBin: join(customDir, "herdr"),
      sourceEnv: { PATH: `${sysDir}:${customDir}`, HOME: root },
    });
    const explicitEntries = explicit.PATH.split(":");
    expect(explicitEntries[0]).toBe(muxLinkDir);
    expect(explicitEntries.indexOf(sysDir)).toBeGreaterThan(0);
    expect(explicitEntries.indexOf(customDir)).toBeGreaterThan(explicitEntries.indexOf(sysDir));
    const firstHerdrDir = explicitEntries.find((dir) => existsSync(join(dir, "herdr")));
    expect(firstHerdrDir).toBe(muxLinkDir);
    expect(realpathSync(join(firstHerdrDir, "herdr"))).toBe(realpathSync(join(customDir, "herdr")));
  });

  test("r3-8: caseNeedsAgentState checks waited target against setup-created handles", () => {
    expect(
      caseNeedsAgentState({
        name: "wait-absent-with-other-setup",
        command: "wait",
        setup: [["{tool}", "add", "--background", "{prefix}-other"]],
        argv: ["wait", "{prefix}-absent"],
        compare: ["exit"],
      }),
    ).toBe(false);
    expect(
      caseNeedsAgentState({
        name: "wait-present-in-setup",
        command: "wait",
        setup: [["{tool}", "add", "--background", "{prefix}-target"]],
        argv: ["wait", "{prefix}-target"],
        compare: ["exit"],
      }),
    ).toBe(true);
    expect(
      caseNeedsAgentState({
        name: "wait-any-includes-created",
        command: "wait",
        setup: [["{tool}", "add", "--background", "{prefix}-live"]],
        argv: ["wait", "--any", "{prefix}-absent", "{prefix}-live"],
        compare: ["exit"],
      }),
    ).toBe(true);
    expect(
      caseNeedsAgentState({
        name: "status-remote-created",
        command: "status",
        setup: [["{tool}", "add", "--background", "--agent", "stub", "--remote", "{host}", "{prefix}-remote"]],
        argv: ["status", "{prefix}-remote"],
        compare: ["exit"],
      }),
    ).toBe(true);
  });

  test("r3-9: remote macOS observer script matches spaced roots and failed partial rollback surfaces both errors", async () => {
    const hostsSrc = readFileSync(
      join(import.meta.dir, "..", "tools", "lane-parity", "hosts.mjs"),
      "utf8",
    );
    expect(hostsSrc).toContain('text.includes(key + "=" + root + "/")');

    const fx = setupHostFixture();
    const hostPlan = await loadHostTarget({
      hostName: "linux-host",
      mux: "rex",
      repoRoot: fx.root,
      needsWorkrex: true,
      operatorConfigDir: fx.opConfigDir,
      operatorWorkrexConfigPath: fx.opWxConfigPath,
    });
    const stubFile = join(fx.root, "stub.mjs");
    const pluginFile = join(fx.root, "plugin.mjs");
    writeFileSync(stubFile, "// stub\n");
    writeFileSync(pluginFile, "// plugin\n");

    const bothFailDriver = {
      ...fx.driver,
      async put() {
        throw new Error("put-boom");
      },
      async exec(h, argv, opts) {
        if (argv[0] === "node" && String(argv[2] ?? "").includes("rmSync")) {
          return { code: 1, stdout: "", stderr: "rm-permission-denied" };
        }
        return fx.driver.exec(h, argv, opts);
      },
    };
    await expect(
      prepareHostRun({
        driver: bothFailDriver,
        muxHost: "linux-host",
        hostPlan,
        runPrefix: "lp-r3f9-direct",
        workrexPinName: "workrex-1.2.3",
        needsWorkrex: true,
        localStubPath: stubFile,
        localPluginPath: pluginFile,
      }),
    ).rejects.toThrow(/put-boom.*partial host rollback also failed.*rm-permission-denied/);

    await expect(
      runParity({
        host: "linux-host",
        cases: [{ name: "c1", command: "remote", setup: [], argv: ["remote", "doctor", "{host}"], compare: ["exit"] }],
        workrexPath: fx.workrexBin,
        laneEntry: { path: fx.laneEntryPath, exists: true },
        rex: createFakeRex(),
        driver: bothFailDriver,
        operatorConfigDir: fx.opConfigDir,
        operatorWorkrexConfigPath: fx.opWxConfigPath,
        execCommand: fx.baseExecCommand,
        execTool: async () => ({ code: 0, stdout: "", stderr: "" }),
      }),
    ).rejects.toThrow(/put-boom.*cleanup also failed/);
  }, 15_000);

  test("r3-consider: restoreHostShim preserves concurrent other-run shim when originally absent", async () => {
    const root = makeTempDir("lp-r3c1-");
    const shimPath = join(root, ".local", "bin", "workrex");
    mkdirSync(join(root, ".local", "bin"), { recursive: true });
    writeFileSync(
      shimPath,
      "#!/bin/sh\nexec ~/.workrex-parity-other-run-999/0w/bin/workrex-1.2.3 \"$@\"\n",
      "utf8",
    );
    const driver = createTestDriver({ id: "rex" });
    await restoreHostShim({
      driver,
      muxHost: "linux-host",
      shimSnapshot: {
        exists: false,
        shimPath,
        runPrefix: "this-run-111",
        binDirExisted: false,
        localDirExisted: false,
      },
    });
    expect(existsSync(shimPath)).toBe(true);
    expect(readFileSync(shimPath, "utf8")).toContain("other-run-999");

    writeFileSync(
      shimPath,
      "#!/bin/sh\nexec ~/.workrex-parity-this-run-111/0w/bin/workrex-1.2.3 \"$@\"\n",
      "utf8",
    );
    await restoreHostShim({
      driver,
      muxHost: "linux-host",
      shimSnapshot: {
        exists: false,
        shimPath,
        runPrefix: "this-run-111",
        binDirExisted: false,
        localDirExisted: false,
      },
    });
    expect(existsSync(shimPath)).toBe(false);
    expect(existsSync(join(root, ".local"))).toBe(false);
  });
});

describe("issue #361: remote-doctor-host isolated projects dir and active-mux filtering", () => {
  test("buildHostLaneTable scopes host mux keys to the active mux when mux is provided", () => {
    const operatorHosts = {
      "linux-host": {
        os: "linux",
        projects: "/srv/projects/",
        rex: "linux-host",
        tuios: "linux-tuios",
        herdr: "linux-herdr",
      },
      "macos-host": {
        os: "macos",
        projects: "~/projects",
        rex: "macos-host",
        herdr: "macos-herdr",
      },
    };

    const rexTable = buildHostLaneTable(operatorHosts, "lp-361", "0l", {
      targetHostName: "linux-host",
      mux: "rex",
    });
    expect(rexTable["linux-host"]).toEqual({
      os: "linux",
      projects: "/srv/projects/lp-361/0l",
      rex: "linux-host",
    });
    expect(rexTable["macos-host"]).toEqual({
      os: "macos",
      projects: "~/projects/lp-361/0l",
      rex: "macos-host",
    });

    const herdrTable = buildHostLaneTable(operatorHosts, "lp-361", "0l", {
      targetHostName: "linux-host",
      mux: "herdr",
    });
    expect(herdrTable["linux-host"]).toEqual({
      os: "linux",
      projects: "/srv/projects/lp-361/0l",
      herdr: "linux-herdr",
    });
    expect(herdrTable["linux-host"].rex).toBeUndefined();
    expect(herdrTable["linux-host"].tuios).toBeUndefined();

    const tuiosTable = buildHostLaneTable(operatorHosts, "lp-361", "0l", {
      targetHostName: "linux-host",
      mux: "tuios",
    });
    expect(tuiosTable["linux-host"]).toEqual({
      os: "linux",
      projects: "/srv/projects/lp-361/0l",
      tuios: "linux-tuios",
    });
    expect(tuiosTable["linux-host"].rex).toBeUndefined();
    expect(tuiosTable["linux-host"].herdr).toBeUndefined();

    expect(() =>
      buildHostLaneTable(operatorHosts, "lp-361", "0l", {
        targetHostName: "linux-host",
        mux: "unknown-mux",
      }),
    ).toThrow(ParityRefusalError);
  });

  test("remote-doctor-host creates run-scoped projects dir before lane runs, scopes mux keys to active mux, and cleans up with zero leftovers", async () => {
    const fx = setupHostFixture({
      hostMuxMappings: { rex: "linux-host", tuios: "linux-tuios", herdr: "linux-herdr" },
      includeWorkrexRemote: false,
      includeHostBinary: false,
      shimMode: "absent",
    });

    let inspectedLaneConfig = null;
    let slotProjectsDirExistedDuringRun = false;
    let slotProjectsDirIsDirectory = false;
    let slotProjectsDir = null;

    const res = await runParity({
      host: "linux-host",
      mux: "rex",
      only: "lane",
      prefix: "probe-361",
      cases: [
        {
          name: "remote-doctor-host",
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
      execTool: async ({ env }) => {
        inspectedLaneConfig = parseYaml(
          readFileSync(join(env.XDG_CONFIG_HOME, "lane", "config.yaml"), "utf8"),
        );
        slotProjectsDir = inspectedLaneConfig.hosts["linux-host"].projects;
        slotProjectsDirExistedDuringRun = existsSync(slotProjectsDir);
        slotProjectsDirIsDirectory =
          slotProjectsDirExistedDuringRun && lstatSync(slotProjectsDir).isDirectory();
        return { code: 0, stdout: "ok\n", stderr: "" };
      },
    });

    expect(res.exitCode).toBe(0);
    expect(inspectedLaneConfig.hosts["linux-host"]).toEqual({
      os: "linux",
      projects: join(fx.fakeHostProjects, res.runPrefix, "0l").replace(/\\/g, "/"),
      rex: "linux-host",
    });
    expect(inspectedLaneConfig.hosts["linux-host"].herdr).toBeUndefined();
    expect(inspectedLaneConfig.hosts["linux-host"].tuios).toBeUndefined();
    expect(slotProjectsDirExistedDuringRun).toBe(true);
    expect(slotProjectsDirIsDirectory).toBe(true);
    expect(existsSync(slotProjectsDir)).toBe(false);
    expect(existsSync(join(fx.fakeHostProjects, res.runPrefix))).toBe(false);
  });

  test("prepareHostProjectsSlot enforces U03 run-prefix and slotId path containment refusals", async () => {
    const hostsMod = await import("../tools/lane-parity/hosts.mjs");
    expect(typeof hostsMod.prepareHostProjectsSlot).toBe("function");

    const root = makeTempDir("lp-361-guard-");
    const driver = createTestDriver({ id: "rex" });
    const base = join(root, "projects").replace(/\\/g, "/");
    const runDir = `${base}/lp-361`;
    mkdirSync(runDir, { recursive: true });

    await expect(
      hostsMod.prepareHostProjectsSlot({
        driver,
        muxHost: "linux-host",
        hostSession: { hostProjectsBase: base, hostProjectsRunDir: runDir },
        slotId: "../escape",
        runPrefix: "lp-361",
      }),
    ).rejects.toThrow(ParityRefusalError);

    await expect(
      hostsMod.prepareHostProjectsSlot({
        driver,
        muxHost: "linux-host",
        hostSession: { hostProjectsBase: base, hostProjectsRunDir: base },
        slotId: "0l",
        runPrefix: "lp-361",
      }),
    ).rejects.toThrow(ParityRefusalError);

    await expect(
      hostsMod.prepareHostProjectsSlot({
        driver,
        muxHost: "linux-host",
        hostSession: { hostProjectsBase: base, hostProjectsRunDir: "~/projects/lp-361" },
        slotId: "0l",
        runPrefix: "lp-361",
      }),
    ).rejects.toThrow(ParityRefusalError);

    await expect(
      hostsMod.prepareHostProjectsSlot({
        driver,
        muxHost: "linux-host",
        hostSession: { hostProjectsBase: base, hostProjectsRunDir: `${base}/other-prefix` },
        slotId: "0l",
        runPrefix: "lp-361",
      }),
    ).rejects.toThrow(ParityRefusalError);

    await expect(
      hostsMod.prepareHostProjectsSlot({
        driver,
        muxHost: "linux-host",
        hostSession: { hostProjectsBase: base, hostProjectsRunDir: runDir },
        slotId: "0l",
        runPrefix: "",
      }),
    ).rejects.toThrow(ParityRefusalError);

    const created = await hostsMod.prepareHostProjectsSlot({
      driver,
      muxHost: "linux-host",
      hostSession: { hostProjectsBase: base, hostProjectsRunDir: runDir },
      slotId: "0l",
      runPrefix: "lp-361",
    });
    expect(created).toBe(`${runDir}/0l`);
    expect(existsSync(created)).toBe(true);
    expect(lstatSync(created).isDirectory()).toBe(true);
  });

  test("prepareHostProjectsSlot accepts dotted runPrefix and trailing-space base, and blocks missing base, .. segments, and symlink escapes", async () => {
    const hostsMod = await import("../tools/lane-parity/hosts.mjs");
    const root = makeTempDir("lp-361-r2-");
    const driver = createTestDriver({ id: "rex" });

    const base = join(root, "projects").replace(/\\/g, "/");
    const dottedPrefix = "release..next-12345678";
    const dottedRunDir = `${base}/${dottedPrefix}`;
    mkdirSync(dottedRunDir, { recursive: true });
    const dottedCreated = await hostsMod.prepareHostProjectsSlot({
      driver,
      muxHost: "linux-host",
      hostSession: { hostProjectsBase: base, hostProjectsRunDir: dottedRunDir },
      slotId: "0l",
      runPrefix: dottedPrefix,
    });
    expect(dottedCreated).toBe(`${dottedRunDir}/0l`);
    expect(existsSync(dottedCreated)).toBe(true);

    await expect(
      hostsMod.prepareHostProjectsSlot({
        driver,
        muxHost: "linux-host",
        hostSession: { hostProjectsBase: base, hostProjectsRunDir: `${base}/..` },
        slotId: "0l",
        runPrefix: "..",
      }),
    ).rejects.toThrow(ParityRefusalError);

    const spacedBase = join(root, "projects ").replace(/\\/g, "/");
    const spacedRunDir = `${spacedBase}/lp-361`;
    mkdirSync(spacedRunDir, { recursive: true });
    const spacedCreated = await hostsMod.prepareHostProjectsSlot({
      driver,
      muxHost: "linux-host",
      hostSession: { hostProjectsBase: spacedBase, hostProjectsRunDir: spacedRunDir },
      slotId: "0l",
      runPrefix: "lp-361",
    });
    expect(spacedCreated).toBe(`${spacedRunDir}/0l`);
    expect(existsSync(spacedCreated)).toBe(true);

    await expect(
      hostsMod.prepareHostProjectsSlot({
        driver,
        muxHost: "linux-host",
        hostSession: { hostProjectsRunDir: `${base}/lp-361` },
        slotId: "0l",
        runPrefix: "lp-361",
      }),
    ).rejects.toThrow(ParityRefusalError);

    await expect(
      hostsMod.prepareHostProjectsSlot({
        driver,
        muxHost: "linux-host",
        hostSession: { hostProjectsBase: "   ", hostProjectsRunDir: `${base}/lp-361` },
        slotId: "0l",
        runPrefix: "lp-361",
      }),
    ).rejects.toThrow(ParityRefusalError);

    const escapeDir = join(root, "escape").replace(/\\/g, "/");
    mkdirSync(escapeDir, { recursive: true });
    await expect(
      hostsMod.prepareHostProjectsSlot({
        driver,
        muxHost: "linux-host",
        hostSession: { hostProjectsBase: base, hostProjectsRunDir: `${base}/../escape/lp-361` },
        slotId: "0l",
        runPrefix: "lp-361",
      }),
    ).rejects.toThrow(ParityRefusalError);
    expect(existsSync(join(escapeDir, "lp-361", "0l"))).toBe(false);

    await expect(
      hostsMod.prepareHostProjectsSlot({
        driver,
        muxHost: "linux-host",
        hostSession: { hostProjectsBase: base, hostProjectsRunDir: `${base}/nested/lp-361` },
        slotId: "0l",
        runPrefix: "lp-361",
      }),
    ).rejects.toThrow(ParityRefusalError);

    const symlinkTarget = join(root, "outside-target");
    mkdirSync(symlinkTarget, { recursive: true });
    const symlinkRunDir = `${base}/lp-symlink`;
    symlinkSync(symlinkTarget, symlinkRunDir);
    await expect(
      hostsMod.prepareHostProjectsSlot({
        driver,
        muxHost: "linux-host",
        hostSession: { hostProjectsBase: base, hostProjectsRunDir: symlinkRunDir },
        slotId: "0l",
        runPrefix: "lp-symlink",
      }),
    ).rejects.toThrow(ParityRefusalError);
    expect(existsSync(join(symlinkTarget, "0l"))).toBe(false);
  });

  test("Rex cleanup treats already-gone run-created sessions as closed while failing on leftover run-created sessions", async () => {
    const runPrefix = "lp-369";
    let listPhase = 0;

    // Already-gone temporary, prefixed, and exclusive run-created sessions should succeed.
    await expect(
      closePrefixedHostSessions(
        {
          async exec(_h, argv) {
            if (argv[4] === "session.list") {
              listPhase += 1;
              if (listPhase === 1) {
                return {
                  code: 0,
                  stdout: JSON.stringify({
                    sessions: [
                      { id: "s-tmp-1", label: "lane-tmp-abc12345" },
                      { id: "s-pref-1", label: `wr-${runPrefix}-gone` },
                      { id: "s-excl-1", label: "proj-a1b2c3d4" },
                    ],
                  }),
                  stderr: "",
                };
              }
              return {
                code: 0,
                stdout: JSON.stringify({
                  sessions: [{ id: "s-tmp-2", label: "lane-tmp-def45678" }],
                }),
                stderr: "",
              };
            }
            if (argv[4] === "session.view" || argv[4] === "session.destroy") {
              return { code: 3, stdout: "", stderr: "Error: session not found" };
            }
            return { code: 0, stdout: "{}", stderr: "" };
          },
        },
        "linux-host",
        runPrefix,
        "rex",
        [],
        { exclusiveSessionIds: new Set(["s-excl-1"]) },
      ),
    ).resolves.toBeUndefined();

    // Destroying the only session on a zero-session server can tear down the session
    // carrying driver.exec itself before capture; cleanup must tolerate that when verification confirms it is gone.
    let selfDestroyPhase = 0;
    await expect(
      closePrefixedHostSessions(
        {
          async exec(_h, argv) {
            if (argv[4] === "session.list") {
              selfDestroyPhase += 1;
              if (selfDestroyPhase === 1) {
                return {
                  code: 0,
                  stdout: JSON.stringify({
                    sessions: [{ id: "session:only-1", label: `wr-${runPrefix}-only` }],
                  }),
                  stderr: "",
                };
              }
              return { code: 0, stdout: JSON.stringify({ sessions: [] }), stderr: "" };
            }
            if (argv[4] === "session.destroy") {
              throw new Error(
                'rex capture failed (3): Error: block target "block:b1" not found: session scope: session "session:only-1" not found',
              );
            }
            return { code: 0, stdout: "{}", stderr: "" };
          },
        },
        "linux-host",
        runPrefix,
        "rex",
      ),
    ).resolves.toBeUndefined();

    // A run-created session that actually survives verification must still fail.
    await expect(
      closePrefixedHostSessions(
        {
          async exec(_h, argv) {
            if (argv[4] === "session.list") {
              return {
                code: 0,
                stdout: JSON.stringify({
                  sessions: [{ id: "s-leftover", label: `wr-${runPrefix}-leftover` }],
                }),
                stderr: "",
              };
            }
            if (argv[4] === "session.destroy") {
              return { code: 3, stdout: "", stderr: "Error: session not found" };
            }
            return { code: 0, stdout: "{}", stderr: "" };
          },
        },
        "linux-host",
        runPrefix,
        "rex",
      ),
    ).rejects.toThrow(/surviving prefixed host sessions\/windows: session:wr-lp-369-leftover/);

    // A genuinely leaked live lane-tmp-<8hex> session must fail verification even if session.list includes windows,
    // while a dead carrier temp session resolves.
    await expect(
      closePrefixedHostSessions(
        {
          async exec(_h, argv) {
            if (argv[4] === "session.list") {
              return {
                code: 0,
                stdout: JSON.stringify({
                  sessions: [
                    { id: "s-leaked-tmp", label: "lane-tmp-deadbeef", windows: [] },
                    { id: "s-carrier-tmp", label: "lane-tmp-cafebabe", windows: [] },
                  ],
                }),
                stderr: "",
              };
            }
            if (argv[4] === "session.view") {
              const { session_id } = JSON.parse(argv[5]);
              if (session_id === "s-carrier-tmp") {
                return { code: 3, stdout: "", stderr: "Error: session not found" };
              }
              return { code: 0, stdout: JSON.stringify({ id: session_id, windows: [] }), stderr: "" };
            }
            return { code: 0, stdout: "{}", stderr: "" };
          },
        },
        "linux-host",
        runPrefix,
        "rex",
      ),
    ).rejects.toThrow(/surviving prefixed host sessions\/windows: session:lane-tmp-deadbeef/);

    // Thrown not-found on session.view and gone errors on window close for owned sessions resolve when verification is clean.
    let ownedGonePhase = 0;
    await expect(
      closePrefixedHostSessions(
        {
          async exec(_h, argv) {
            if (argv[4] === "session.list") {
              ownedGonePhase += 1;
              if (ownedGonePhase === 1) {
                return {
                  code: 0,
                  stdout: JSON.stringify({
                    sessions: [
                      { id: "s-excl-throw", label: "proj-11223344" },
                      {
                        id: "s-win-gone",
                        label: "wr55667788.x1a2b-1",
                        windows: [{ id: "w-1", label: `wr-${runPrefix}-w1` }],
                      },
                    ],
                  }),
                  stderr: "",
                };
              }
              return { code: 0, stdout: JSON.stringify({ sessions: [] }), stderr: "" };
            }
            if (argv[4] === "session.view") {
              const { session_id } = JSON.parse(argv[5]);
              if (session_id === "s-excl-throw") {
                throw new Error('rex capture failed (3): Error: session "s-excl-throw" not found');
              }
              return { code: 3, stdout: "", stderr: "Error: session not found" };
            }
            if (argv[2] === "window" && argv[3] === "close") {
              throw new Error('rex capture failed (3): Error: session "s-win-gone" not found');
            }
            return { code: 0, stdout: "{}", stderr: "" };
          },
        },
        "linux-host",
        runPrefix,
        "rex",
        [],
        { exclusiveSessionIds: new Set(["s-excl-throw"]) },
      ),
    ).resolves.toBeUndefined();

    // Non-matching user session label like lane-tmp-release is NOT treated as a run-owned temporary session.
    await expect(
      closePrefixedHostSessions(
        {
          async exec(_h, argv) {
            if (argv[4] === "session.list") {
              return {
                code: 0,
                stdout: JSON.stringify({
                  sessions: [{ id: "s-user-rel", label: "lane-tmp-release" }],
                }),
                stderr: "",
              };
            }
            if (argv[4] === "session.view") {
              return { code: 3, stdout: "", stderr: "Error: session not found" };
            }
            return { code: 0, stdout: "{}", stderr: "" };
          },
        },
        "linux-host",
        runPrefix,
        "rex",
      ),
    ).rejects.toThrow(/session\.view\(s-user-rel\) failed/);

    // A carrier-session capture failure on session.view must NOT be mistaken for disappearance of a leaked lane-tmp session.
    await expect(
      closePrefixedHostSessions(
        {
          async exec(_h, argv) {
            if (argv[4] === "session.list") {
              return {
                code: 0,
                stdout: JSON.stringify({
                  sessions: [{ id: "session:leak", label: "lane-tmp-deadbeef", windows: [] }],
                }),
                stderr: "",
              };
            }
            if (argv[4] === "session.view") {
              throw new Error('rex capture failed (3): session "session:carrier" not found');
            }
            return { code: 0, stdout: "{}", stderr: "" };
          },
        },
        "linux-host",
        runPrefix,
        "rex",
      ),
    ).rejects.toThrow(/session:carrier/);
  });

  test("fails the run if a run-owned branch is left on origin after cleanup", async () => {
    const fx = setupHostFixture({ shimMode: "present" });
    const runPrefix = "probe-395-leftover-";
    const wrappedExecCommand = (cmd, args, opts) => {
      if (cmd === "git" && args.includes("push") && args.includes("--delete")) {
        return { code: 0, stdout: "", stderr: "" };
      }
      return fx.baseExecCommand(cmd, args, opts);
    };

    await expect(
      runParity({
        host: "linux-host",
        prefix: runPrefix,
        cases: [
          {
            name: "leftover-origin-branch",
            command: "rebase",
            setup: [
              ["branch", "{prefix}-base"],
              ["checkout", "{prefix}-base"],
              ["write", "base.txt", "base\n"],
              ["commit", "base commit"],
              ["push", "origin", "{prefix}-base"],
              ["{tool}", "add", "--remote", "{host}", "--background", "{prefix}-remote"],
            ],
            argv: ["rebase", "{prefix}-remote"],
            compare: ["exit"],
          },
        ],
        workrexPath: fx.workrexBin,
        laneEntry: { path: fx.laneEntryPath, exists: true },
        rex: createFakeRex(),
        driver: fx.driver,
        operatorConfigDir: fx.opConfigDir,
        operatorWorkrexConfigPath: fx.opWxConfigPath,
        execCommand: wrappedExecCommand,
        execTool: async () => ({ code: 0, stdout: "ok\n", stderr: "" }),
      }),
    ).rejects.toThrow(/prefixed remote branches survived cleanup/);
  });

  test("push setup step pushes non-force to origin and cleans run-owned branches between slots", async () => {
    const fx = setupHostFixture({ shimMode: "present" });
    const runPrefix = "probe-395-push-";
    let actualBaseBranch = null;
    const pushCalls = [];
    const seenRemoteHeadsByTool = new Map();

    const wrappedExecCommand = (cmd, args, opts) => {
      if (cmd === "git" && args.includes("push")) {
        pushCalls.push(args);
      }
      return fx.baseExecCommand(cmd, args, opts);
    };

    const res = await runParity({
      host: "linux-host",
      prefix: runPrefix,
      cases: [
        {
          name: "push-slot-isolation",
          command: "rebase",
          setup: [
            ["branch", "{prefix}-base"],
            ["checkout", "{prefix}-base"],
            ["write", ".workrex.yaml", "main_branch: {prefix}-base\nbase_branch: {prefix}-base\n"],
            ["commit", "configure run base branch"],
            ["push", "origin", "{prefix}-base"],
            ["{tool}", "add", "--remote", "{host}", "--background", "{prefix}-remote"],
            ["write", "upstream.txt", "remote base update\n"],
            ["commit", "advance run base for remote"],
            ["push", "origin", "{prefix}-base"],
          ],
          argv: ["rebase", "{prefix}-remote"],
          compare: ["exit"],
        },
      ],
      workrexPath: fx.workrexBin,
      laneEntry: { path: fx.laneEntryPath, exists: true },
      rex: createFakeRex(),
      driver: fx.driver,
      operatorConfigDir: fx.opConfigDir,
      operatorWorkrexConfigPath: fx.opWxConfigPath,
      execCommand: wrappedExecCommand,
      execTool: async ({ tool, argv }) => {
        if (argv[0] === "rebase") {
          const baseBranch = argv[1].replace(/-remote$/, "-base");
          actualBaseBranch = baseBranch;
          const sha = runGit(["rev-parse", `refs/heads/${baseBranch}`], fx.bareRepo).trim();
          seenRemoteHeadsByTool.set(tool, sha);
        }
        return { code: 0, stdout: "ok\n", stderr: "" };
      },
    });

    expect(res.exitCode).toBe(0);
    expect(actualBaseBranch).toBeTruthy();
    expect(seenRemoteHeadsByTool.has("workrex")).toBe(true);
    expect(seenRemoteHeadsByTool.has("lane")).toBe(true);

    const setupPushes = pushCalls.filter((args) => !args.includes("--delete"));
    expect(setupPushes.length).toBe(4);
    for (const args of setupPushes) {
      expect(args).not.toContain("-f");
      expect(args).not.toContain("--force");
      expect(args).not.toContain("--force-with-lease");
      expect(args.some((a) => a.startsWith("+"))).toBe(false);
      expect(args).toContain("origin");
      expect(args).toContain(`refs/heads/${actualBaseBranch}:refs/heads/${actualBaseBranch}`);
    }

    const deletePushes = pushCalls.filter((args) => args.includes("--delete"));
    expect(deletePushes.length).toBeGreaterThanOrEqual(2);

    const remainingHeads = runGit(
      ["for-each-ref", "--format=%(refname:short)", "refs/heads"],
      fx.bareRepo,
    )
      .trim()
      .split("\n")
      .sort();
    expect(remainingHeads).toEqual(["main", "other-branch"]);
  });
});
