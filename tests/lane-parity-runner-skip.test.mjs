import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { parseYaml } from "../plugins/pstack/skills/lane/scripts/lib/yaml.mjs";
import { runParity } from "../tools/lane-parity.mjs";

const MACHO_64_LE_HEADER = [0xcf, 0xfa, 0xed, 0xfe, 0x00, 0x00, 0x00, 0x00];
const tempDirs = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = "lp-runner-skip-") {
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
    createCasePane(sessionId) {
      return {
        sessionId,
        windowId: "window:22222222-2222-2222-2222-222222222222",
        blockId: "block:44444444-4444-4444-4444-444444444444",
      };
    },
    collectSessions() {
      return [];
    },
    cleanup() {},
  };
  return { adapter };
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

describe("lane-parity runner .lane-parity-agent isolation (#345)", () => {
  test("collectFilesInTree skips top-level and nested .lane-parity-agent while keeping worktree files and dotfiles", async () => {
    const dir = makeTempDir("lp-skip-tree-");
    const workrexBin = writeFakeNativeBinary(join(dir, "workrex"));
    const laneEntryPath = join(dir, "lane.mjs");
    writeFileSync(laneEntryPath, "// fake lane\n", "utf8");

    const baselinePath = join(dir, "baseline.json");
    const res = await runParity({
      cases: [
        {
          name: "skip-agent-dir",
          command: "add",
          setup: [],
          argv: ["add", "--with-changes", "{prefix}-wc"],
          compare: ["exit", "files"],
        },
      ],
      workrexPath: workrexBin,
      laneEntry: { path: laneEntryPath, exists: true },
      writeBaseline: baselinePath,
      rex: createFakeRex().adapter,
      sourceEnv: { HOME: dir, PATH: process.env.PATH ?? "/usr/bin:/bin" },
      execTool: ({ tool, argv, cwd, env }) => {
        const laneCfg = parseYaml(readFileSync(join(env.XDG_CONFIG_HOME, "lane", "config.yaml"), "utf8"));
        const wtName = argv[argv.length - 1];
        const wtDir = join(laneCfg.worktree_dir, wtName);
        runGit(["worktree", "add", "-b", wtName, wtDir], cwd);
        writeFileSync(join(wtDir, "tracked.txt"), "after\n", "utf8");
        writeFileSync(join(wtDir, ".workrex.yaml"), "files: {}\n", "utf8");
        if (tool === "lane") {
          const topAgentDir = join(wtDir, ".lane-parity-agent", "claude");
          const nestedAgentDir = join(wtDir, "nested", ".lane-parity-agent", "claude");
          mkdirSync(topAgentDir, { recursive: true });
          mkdirSync(nestedAgentDir, { recursive: true });
          writeFileSync(join(topAgentDir, ".claude.json"), '{"projects":{}}\n', "utf8");
          writeFileSync(join(nestedAgentDir, ".claude.json"), '{"projects":{}}\n', "utf8");
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });

    expect(res.exitCode).toBe(0);
    expect(res.results).toHaveLength(1);
    expect(res.results[0].status).toBe("same");
    const baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
    const fileKeys = Object.keys(baseline.cases["skip-agent-dir"].files);
    expect(fileKeys.some((k) => k.endsWith("/tracked.txt"))).toBe(true);
    expect(fileKeys.some((k) => k.endsWith("/.workrex.yaml"))).toBe(true);
    expect(fileKeys.some((k) => k.includes(".lane-parity-agent"))).toBe(false);
  });

  test("local parity repository excludes .lane-parity-agent/ so stub config writes do not dirty git status", async () => {
    const dir = makeTempDir("lp-local-exclude-");
    const laneEntryPath = join(dir, "lane.mjs");
    writeFileSync(laneEntryPath, "// fake lane\n", "utf8");

    let gitStatusOut = null;
    const res = await runParity({
      cases: [
        {
          name: "local-clean-status",
          command: "remove",
          setup: [],
          argv: ["remove", "{prefix}-win"],
          compare: ["exit"],
        },
      ],
      only: "lane",
      laneEntry: { path: laneEntryPath, exists: true },
      rex: createFakeRex().adapter,
      sourceEnv: { HOME: dir, PATH: process.env.PATH ?? "/usr/bin:/bin" },
      execTool: ({ argv, cwd, env }) => {
        const laneCfg = parseYaml(readFileSync(join(env.XDG_CONFIG_HOME, "lane", "config.yaml"), "utf8"));
        const wtName = argv[argv.length - 1];
        const wtDir = join(laneCfg.worktree_dir, wtName);
        runGit(["worktree", "add", "-b", wtName, wtDir], cwd);
        const agentDir = join(wtDir, ".lane-parity-agent", "claude");
        mkdirSync(agentDir, { recursive: true });
        writeFileSync(join(agentDir, ".claude.json"), '{"projects":{}}\n', "utf8");
        gitStatusOut = runGit(["status", "--porcelain"], wtDir);
        return { code: 0, stdout: "", stderr: "" };
      },
    });

    expect(res.exitCode).toBe(0);
    expect(gitStatusOut).toBe("");
  });

  test("remote parity repository excludes .lane-parity-agent/ after setup so remote git status stays clean", async () => {
    const root = makeTempDir("lp-remote-exclude-");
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
      "  win-host:",
      '    os: "windows"',
      `    projects: ${JSON.stringify(fakeHostProjects)}`,
      '    herdr: "win-host"',
    ].join("\n");
    writeFileSync(join(opConfigDir, "config.yaml"), `${laneCfgYaml}\n`, "utf8");
    writeFileSync(join(opWxConfigDir, "config.yaml"), "remotes: {}\n", "utf8");

    const driver = createTestDriver({
      id: "herdr",
      env: { ...process.env, HOME: fakeHostHome },
    });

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

    let remoteWtDir = null;
    let remoteStatusAfterSetup = null;

    const res = await runParity({
      host: "win-host",
      mux: "herdr",
      only: "lane",
      cases: [
        {
          name: "remote-clean-status",
          command: "remove",
          setup: [["{tool}", "add", "--remote", "{host}", "--background", "{prefix}-rem"]],
          argv: ["remove", "{prefix}-rem"],
          compare: ["exit"],
        },
      ],
      laneEntry: { path: laneEntryPath, exists: true },
      driver,
      operatorConfigDir: opConfigDir,
      operatorWorkrexConfigPath: join(opWxConfigDir, "config.yaml"),
      execCommand: baseExecCommand,
      execTool: async ({ argv, env }) => {
        const laneCfg = parseYaml(readFileSync(join(env.XDG_CONFIG_HOME, "lane", "config.yaml"), "utf8"));
        const hostProjectsSlot = laneCfg.hosts["win-host"].projects;
        const remoteRepoDir = join(hostProjectsSlot, "scratch-repo");
        if (argv[0] === "add") {
          mkdirSync(dirname(remoteRepoDir), { recursive: true });
          runGit(["clone", bareRepo, remoteRepoDir], dirname(remoteRepoDir));
          remoteWtDir = join(hostProjectsSlot, "remote-wt");
          runGit(["worktree", "add", "-b", "remote-branch", remoteWtDir], remoteRepoDir);
          const agentDir = join(remoteWtDir, ".lane-parity-agent", "claude");
          mkdirSync(agentDir, { recursive: true });
          writeFileSync(join(agentDir, ".claude.json"), '{"projects":{}}\n', "utf8");
        } else if (argv[0] === "remove") {
          remoteStatusAfterSetup = runGit(["status", "--porcelain"], remoteWtDir);
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });

    expect(res.exitCode).toBe(0);
    expect(remoteStatusAfterSetup).toBe("");
  });

  test("remote parity repository under fallback clone dir r excludes .lane-parity-agent/ after setup", async () => {
    const root = makeTempDir("lp-remote-fallback-r-");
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
      "  win-host:",
      '    os: "windows"',
      `    projects: ${JSON.stringify(fakeHostProjects)}`,
      '    herdr: "win-host"',
    ].join("\n");
    writeFileSync(join(opConfigDir, "config.yaml"), `${laneCfgYaml}\n`, "utf8");
    writeFileSync(join(opWxConfigDir, "config.yaml"), "remotes: {}\n", "utf8");

    const driver = createTestDriver({
      id: "herdr",
      env: { ...process.env, HOME: fakeHostHome },
    });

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

    let remoteWtDir = null;
    let remoteStatusAfterSetup = null;

    const res = await runParity({
      host: "win-host",
      mux: "herdr",
      only: "lane",
      cases: [
        {
          name: "remote-fallback-r-clean-status",
          command: "remove",
          setup: [["{tool}", "add", "--remote", "{host}", "--background", "{prefix}-rem"]],
          argv: ["remove", "{prefix}-rem"],
          compare: ["exit"],
        },
      ],
      laneEntry: { path: laneEntryPath, exists: true },
      driver,
      operatorConfigDir: opConfigDir,
      operatorWorkrexConfigPath: join(opWxConfigDir, "config.yaml"),
      execCommand: baseExecCommand,
      execTool: async ({ argv, env }) => {
        const laneCfg = parseYaml(readFileSync(join(env.XDG_CONFIG_HOME, "lane", "config.yaml"), "utf8"));
        const hostProjectsSlot = laneCfg.hosts["win-host"].projects;
        const remoteRepoDir = join(hostProjectsSlot, "r");
        if (argv[0] === "add") {
          mkdirSync(dirname(remoteRepoDir), { recursive: true });
          runGit(["clone", bareRepo, remoteRepoDir], dirname(remoteRepoDir));
          remoteWtDir = join(hostProjectsSlot, "r__worktrees", "remote-wt");
          mkdirSync(dirname(remoteWtDir), { recursive: true });
          runGit(["worktree", "add", "-b", "remote-branch", remoteWtDir], remoteRepoDir);
          const agentDir = join(remoteWtDir, ".lane-parity-agent", "claude");
          mkdirSync(agentDir, { recursive: true });
          writeFileSync(join(agentDir, ".claude.json"), '{"projects":{}}\n', "utf8");
        } else if (argv[0] === "remove") {
          remoteStatusAfterSetup = runGit(["status", "--porcelain"], remoteWtDir);
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });

    expect(res.exitCode).toBe(0);
    expect(remoteStatusAfterSetup).toBe("");
  });

  test("main-argv remote add with empty setup excludes .lane-parity-agent/ before host facts collection", async () => {
    const root = makeTempDir("lp-remote-main-argv-");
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
      "  win-host:",
      '    os: "windows"',
      `    projects: ${JSON.stringify(fakeHostProjects)}`,
      '    herdr: "win-host"',
    ].join("\n");
    writeFileSync(join(opConfigDir, "config.yaml"), `${laneCfgYaml}\n`, "utf8");
    writeFileSync(join(opWxConfigDir, "config.yaml"), "remotes: {}\n", "utf8");

    const baseDriver = createTestDriver({
      id: "herdr",
      env: { ...process.env, HOME: fakeHostHome },
    });

    let remoteWtDir = null;
    let remoteStatusAtHostFacts = null;
    const driver = {
      ...baseDriver,
      async exec(host, argv, opts) {
        if (
          remoteWtDir &&
          remoteStatusAtHostFacts === null &&
          argv[0] === "node" &&
          argv[1] === "-e" &&
          typeof argv[2] === "string" &&
          argv[2].includes("wantsFiles")
        ) {
          remoteStatusAtHostFacts = runGit(["status", "--porcelain"], remoteWtDir);
        }
        return baseDriver.exec(host, argv, opts);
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

    const res = await runParity({
      host: "win-host",
      mux: "herdr",
      only: "lane",
      cases: [
        {
          name: "add-remote-main-argv",
          command: "add",
          setup: [],
          argv: ["add", "--remote", "{host}", "{prefix}-rem"],
          compare: ["exit", "worktrees", "branches"],
        },
      ],
      laneEntry: { path: laneEntryPath, exists: true },
      driver,
      operatorConfigDir: opConfigDir,
      operatorWorkrexConfigPath: join(opWxConfigDir, "config.yaml"),
      execCommand: baseExecCommand,
      execTool: async ({ argv, env }) => {
        const laneCfg = parseYaml(readFileSync(join(env.XDG_CONFIG_HOME, "lane", "config.yaml"), "utf8"));
        const hostProjectsSlot = laneCfg.hosts["win-host"].projects;
        const remoteRepoDir = join(hostProjectsSlot, "r");
        const wtName = argv[argv.length - 1];
        mkdirSync(dirname(remoteRepoDir), { recursive: true });
        runGit(["clone", bareRepo, remoteRepoDir], dirname(remoteRepoDir));
        remoteWtDir = join(hostProjectsSlot, "r__worktrees", wtName);
        mkdirSync(dirname(remoteWtDir), { recursive: true });
        runGit(["worktree", "add", "-b", wtName, remoteWtDir], remoteRepoDir);
        const agentDir = join(remoteWtDir, ".lane-parity-agent", "claude");
        mkdirSync(agentDir, { recursive: true });
        writeFileSync(join(agentDir, ".claude.json"), '{"projects":{}}\n', "utf8");
        return { code: 0, stdout: "", stderr: "" };
      },
    });

    expect(res.exitCode).toBe(0);
    expect(remoteStatusAtHostFacts).toBe("");
  });

  test("collectFilesSnapshot skips .lane-parity-agent directly under worktree_dir root", async () => {
    const dir = makeTempDir("lp-skip-wtroot-");
    const workrexBin = writeFakeNativeBinary(join(dir, "workrex"));
    const laneEntryPath = join(dir, "lane.mjs");
    writeFileSync(laneEntryPath, "// fake lane\n", "utf8");

    const res = await runParity({
      cases: [
        {
          name: "skip-worktree-root-agent-dir",
          command: "add",
          setup: [],
          argv: ["add", "--with-changes", "{prefix}-wtr"],
          compare: ["exit", "files"],
        },
      ],
      workrexPath: workrexBin,
      laneEntry: { path: laneEntryPath, exists: true },
      rex: createFakeRex().adapter,
      sourceEnv: { HOME: dir, PATH: process.env.PATH ?? "/usr/bin:/bin" },
      execTool: ({ tool, argv, cwd, env }) => {
        const laneCfg = parseYaml(readFileSync(join(env.XDG_CONFIG_HOME, "lane", "config.yaml"), "utf8"));
        const wtName = argv[argv.length - 1];
        const wtDir = join(laneCfg.worktree_dir, wtName);
        runGit(["worktree", "add", "-b", wtName, wtDir], cwd);
        if (tool === "lane") {
          const rootAgentDir = join(laneCfg.worktree_dir, ".lane-parity-agent", "claude");
          mkdirSync(rootAgentDir, { recursive: true });
          writeFileSync(join(rootAgentDir, ".claude.json"), '{"projects":{}}\n', "utf8");
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });

    expect(res.exitCode).toBe(0);
    expect(res.results[0].status).toBe("same");
  });
});
