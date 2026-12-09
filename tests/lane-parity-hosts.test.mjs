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
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { parseYaml } from "../plugins/pstack/skills/lane/scripts/lib/yaml.mjs";
import { parseCliArgs, runParity } from "../tools/lane-parity.mjs";
import { expandCase } from "../tools/lane-parity/cases.mjs";
import { ParityLeakError, detectLeakage, formatCaseLine } from "../tools/lane-parity/compare.mjs";
import { assertLaunchGuard, buildToolConfigs, buildToolEnv } from "../tools/lane-parity/env.mjs";
import {
  assertWorkrexHostNodeRoot,
  buildHostLaneTable,
  collectHostFacts,
  loadHostTarget,
  resolveScratchRepoUrl,
  resolveWorkrexPinName,
} from "../tools/lane-parity/hosts.mjs";
import {
  caseNeedsAgentState,
  createDriverSessionAdapter,
  injectMuxFlag,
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
      execTool: async ({ tool }) => {
        if (tool === "workrex") {
          mkdirSync(join(fx.fakeHostHome, ".local", "bin"), { recursive: true });
          writeFileSync(fx.shimPath, "#!/bin/sh\necho 'created'\n", "utf8");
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
      "--mux",
      "herdr",
      "host-a",
    ]);
    expect(injectMuxFlag(["remote", "gc", "--dry-run", "host-a"], "herdr")).toEqual([
      "remote",
      "gc",
      "--mux",
      "herdr",
      "--dry-run",
      "host-a",
    ]);
    expect(injectMuxFlag(["remote", "pull", "lp-1"], "herdr")).toEqual([
      "remote",
      "pull",
      "--mux",
      "herdr",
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
      JSON.stringify({ version: 1, cases: { "setup-mux-case": { exit: 0, stdout: "ok\n" } } }),
      "utf8",
    );

    expect(
      caseNeedsAgentState({
        name: "send-state-done",
        command: "send",
        setup: [],
        argv: ["send", "{prefix}-a", "done"],
        compare: ["exit"],
      }),
    ).toBe(true);
    expect(
      caseNeedsAgentState({
        name: "send-state-cmd",
        command: "send",
        setup: [],
        argv: ["send", "{prefix}-a", "state working"],
        compare: ["exit"],
      }),
    ).toBe(true);
    expect(
      caseNeedsAgentState({
        name: "send-plain-text",
        command: "send",
        setup: [],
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
    const fakeDriver = {
      async exec(_host, argv) {
        if (argv[0] === "rex") {
          rexCalls.push(argv);
          if (argv[4] === "session.list") {
            return {
              code: 0,
              stdout: JSON.stringify({
                sessions: [
                  { id: "session:11111111-1111-1111-1111-111111111111", label: "operator-work" },
                  {
                    id: "session:22222222-2222-2222-2222-222222222222",
                    label: `wr-${runPrefix}-feat`,
                    windows: [{ id: "window:aaa", label: "main", blocks: [{ id: "block:1" }] }],
                  },
                ],
              }),
              stderr: "",
            };
          }
          if (argv[4] === "session.view") {
            return {
              code: 0,
              stdout: JSON.stringify({
                id: "session:11111111-1111-1111-1111-111111111111",
                label: "operator-work",
                windows: [
                  { id: "window:keep", label: "editor", blocks: [{ id: "b1" }] },
                  { id: "window:drop", label: `wr-${runPrefix}-win`, blocks: [{ id: "b2" }] },
                ],
              }),
              stderr: "",
            };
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
      { kind: "session", label: `wr-${runPrefix}-feat`, windowCount: 1, blockCount: 1 },
      { kind: "window", label: `wr-${runPrefix}-win`, windowCount: 1, blockCount: 1 },
    ]);

    const { cleanupHostSlot } = await import("../tools/lane-parity/hosts.mjs");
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
    const fakeDriver = {
      async exec(_host, argv) {
        if (argv[0] === "rex") {
          rexCalls.push(argv);
          if (argv[4] === "session.list") {
            return {
              code: 0,
              stdout: JSON.stringify({
                sessions: [
                  { id: "session:11111111-1111-1111-1111-111111111111", label: "operator-work" },
                  { id: "session:33333333-3333-3333-3333-333333333333", label: "wrdeadbeef.x1234-0" },
                ],
              }),
              stderr: "",
            };
          }
          if (argv[4] === "session.view") {
            if (argv[5].includes("33333333")) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  id: "session:33333333-3333-3333-3333-333333333333",
                  label: "wrdeadbeef.x1234-0",
                  windows: [{ id: "window:only", label: `wm-${runPrefix}-remote`, blocks: [{ id: "b1" }] }],
                }),
                stderr: "",
              };
            }
            return {
              code: 0,
              stdout: JSON.stringify({
                id: "session:11111111-1111-1111-1111-111111111111",
                label: "operator-work",
                windows: [{ id: "window:keep", label: "editor", blocks: [{ id: "b0" }] }],
              }),
              stderr: "",
            };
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
      hostSession: { hostProjectsRunDir: "/srv/projects/probe-85-hash01", hostWorkrexRunRoot: null },
      slotId: "0w",
      runPrefix,
      mux: "rex",
    });

    expect(rexCalls.some((c) => c[4] === "session.destroy" && c[5].includes("33333333"))).toBe(true);
    expect(rexCalls.some((c) => c[2] === "window" && c[3] === "close")).toBe(false);
    expect(rexCalls.some((c) => c[4] === "session.destroy" && c[5].includes("11111111"))).toBe(false);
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
