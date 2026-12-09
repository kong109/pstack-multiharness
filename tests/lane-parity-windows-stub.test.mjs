import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveAgent } from "../plugins/pstack/skills/lane/scripts/lib/agents.mjs";
import { loadConfig } from "../plugins/pstack/skills/lane/scripts/lib/config.mjs";
import { defaultContext } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { parseYaml } from "../plugins/pstack/skills/lane/scripts/lib/yaml.mjs";
import { runParity } from "../tools/lane-parity.mjs";
import { buildToolConfigs } from "../tools/lane-parity/env.mjs";
import { ParityRefusalError, validateAgentConfigs } from "../tools/lane-parity/policy.mjs";

const WIN_NODE_PATH = "C:/Program Files/nodejs/node.exe";
const WIN_NODE_CMD = `'${WIN_NODE_PATH}'`;
const WIN_BACKSLASH_NODE_PATH = "C:\\Program Files\\nodejs\\node.exe";
const WIN_PLAIN_NODE_PATH = "C:/Tools/node.exe";
const WIN_STUB_PATH = "C:/Users/dev/projects/lp-1/_stub/lane-parity/stub-agent.mjs";

const tempDirs = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = "lp-win-stub-") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function expectRefusal(fn, code) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(ParityRefusalError);
  expect(caught?.code).toBe(code);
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

describe("validateAgentConfigs Windows direct stub profile form", () => {
  test("accepts valid Windows direct form for all four agent types", () => {
    expect(() =>
      validateAgentConfigs(
        {
          claude: {
            type: "claude",
            command: WIN_NODE_CMD,
            args: [WIN_STUB_PATH, "--agent", "claude", "--"],
            env: { CLAUDE_CONFIG_DIR: ".lane-parity-agent/claude" },
          },
          codex: {
            type: "codex",
            command: WIN_NODE_CMD,
            args: [WIN_STUB_PATH, "--agent", "codex", "--no-daemon", "--"],
            env: { CODEX_HOME: ".lane-parity-agent/codex" },
          },
          grok: {
            type: "grok",
            command: WIN_NODE_CMD,
            args: [WIN_STUB_PATH, "--agent", "grok", "--"],
            env: { GROK_HOME: ".lane-parity-agent/grok" },
          },
          muse: {
            type: "muse",
            command: WIN_NODE_CMD,
            args: [WIN_STUB_PATH, "--agent", "muse", "--"],
            env: { XDG_CONFIG_HOME: ".lane-parity-agent/muse" },
          },
        },
        { stubPath: WIN_STUB_PATH, nodePath: WIN_NODE_PATH, target: "windows" },
      ),
    ).not.toThrow();

    expect(() =>
      validateAgentConfigs(
        {
          claude: {
            type: "claude",
            command: WIN_PLAIN_NODE_PATH,
            args: [WIN_STUB_PATH, "--agent", "claude", "--"],
            env: { CLAUDE_CONFIG_DIR: ".lane-parity-agent/claude" },
          },
        },
        { stubPath: WIN_STUB_PATH, nodePath: WIN_PLAIN_NODE_PATH, target: "windows" },
      ),
    ).not.toThrow();

    expect(() =>
      validateAgentConfigs(
        {
          claude: {
            type: "claude",
            command: `'${WIN_BACKSLASH_NODE_PATH}'`,
            args: [WIN_STUB_PATH, "--agent", "claude", "--"],
            env: { CLAUDE_CONFIG_DIR: ".lane-parity-agent/claude" },
          },
        },
        { stubPath: WIN_STUB_PATH, nodePath: WIN_BACKSLASH_NODE_PATH, target: "windows" },
      ),
    ).not.toThrow();
  });

  test("refusal table for Windows direct stub form", () => {
    const cases = [
      {
        label: "unquoted nodePath with spaces under target windows",
        target: "windows",
        agents: {
          claude: {
            type: "claude",
            command: WIN_NODE_PATH,
            args: [WIN_STUB_PATH, "--agent", "claude", "--"],
            env: { CLAUDE_CONFIG_DIR: ".lane-parity-agent/claude" },
          },
        },
        code: "non-stub-agent",
      },
      {
        label: "unquoted nodePath with backslashes under target windows",
        target: "windows",
        nodePath: WIN_BACKSLASH_NODE_PATH,
        agents: {
          claude: {
            type: "claude",
            command: WIN_BACKSLASH_NODE_PATH,
            args: [WIN_STUB_PATH, "--agent", "claude", "--"],
            env: { CLAUDE_CONFIG_DIR: ".lane-parity-agent/claude" },
          },
        },
        code: "non-stub-agent",
      },
      {
        label: "codex missing --no-daemon under target windows",
        target: "windows",
        agents: {
          codex: {
            type: "codex",
            command: WIN_NODE_CMD,
            args: [WIN_STUB_PATH, "--agent", "codex", "--"],
            env: { CODEX_HOME: ".lane-parity-agent/codex" },
          },
        },
        code: "non-stub-agent",
      },
      {
        label: "unexpected top-level key on Windows entry",
        target: "windows",
        agents: {
          claude: {
            type: "claude",
            command: WIN_NODE_CMD,
            args: [WIN_STUB_PATH, "--agent", "claude", "--"],
            env: { CLAUDE_CONFIG_DIR: ".lane-parity-agent/claude" },
            prompt: ["{prompt}"],
          },
        },
        code: "invalid-agent-configs",
      },
      {
        label: "unsupported agent kind (agy)",
        target: "windows",
        agents: {
          agy: {
            type: "agy",
            command: WIN_NODE_CMD,
            args: [WIN_STUB_PATH, "--agent", "agy", "--"],
            env: { AGY_HOME: ".lane-parity-agent/agy" },
          },
        },
        code: "unsupported-agent-kind",
      },
      {
        label: "non-stub command (/usr/bin/claude)",
        target: "windows",
        agents: {
          claude: {
            type: "claude",
            command: "/usr/bin/claude",
            args: [WIN_STUB_PATH, "--agent", "claude", "--"],
            env: { CLAUDE_CONFIG_DIR: ".lane-parity-agent/claude" },
          },
        },
        code: "non-stub-agent",
      },
      {
        label: "non-stub command (bare node)",
        target: "windows",
        agents: {
          claude: {
            type: "claude",
            command: "node",
            args: [WIN_STUB_PATH, "--agent", "claude", "--"],
            env: { CLAUDE_CONFIG_DIR: ".lane-parity-agent/claude" },
          },
        },
        code: "non-stub-agent",
      },
      {
        label: "POSIX exec env form rejected under target windows",
        target: "windows",
        agents: {
          claude: {
            type: "claude",
            command: "exec",
            args: [
              "env",
              "CLAUDE_CONFIG_DIR=.lane-parity-agent/claude",
              WIN_NODE_PATH,
              WIN_STUB_PATH,
              "--agent",
              "claude",
              "--",
            ],
            env: {},
          },
        },
        code: "non-stub-agent",
      },
      {
        label: "Windows direct form rejected under default target posix",
        target: undefined,
        agents: {
          claude: {
            type: "claude",
            command: WIN_NODE_CMD,
            args: [WIN_STUB_PATH, "--agent", "claude", "--"],
            env: { CLAUDE_CONFIG_DIR: ".lane-parity-agent/claude" },
          },
        },
        code: "non-stub-agent",
      },
      {
        label: "Windows direct form rejected under explicit target posix",
        target: "posix",
        agents: {
          claude: {
            type: "claude",
            command: WIN_NODE_CMD,
            args: [WIN_STUB_PATH, "--agent", "claude", "--"],
            env: { CLAUDE_CONFIG_DIR: ".lane-parity-agent/claude" },
          },
        },
        code: "non-stub-agent",
      },
      {
        label: "wrong first arg (not stubPath)",
        target: "windows",
        agents: {
          claude: {
            type: "claude",
            command: WIN_NODE_CMD,
            args: ["C:/Users/dev/other.mjs", "--agent", "claude", "--"],
            env: { CLAUDE_CONFIG_DIR: ".lane-parity-agent/claude" },
          },
        },
        code: "non-stub-agent",
      },
      {
        label: "missing trailing -- barrier",
        target: "windows",
        agents: {
          claude: {
            type: "claude",
            command: WIN_NODE_CMD,
            args: [WIN_STUB_PATH, "--agent", "claude"],
            env: { CLAUDE_CONFIG_DIR: ".lane-parity-agent/claude" },
          },
        },
        code: "non-stub-agent",
      },
      {
        label: "disallowed stub args (--mode exit --exit 0)",
        target: "windows",
        agents: {
          claude: {
            type: "claude",
            command: WIN_NODE_CMD,
            args: [WIN_STUB_PATH, "--mode", "exit", "--exit", "0", "--"],
            env: { CLAUDE_CONFIG_DIR: ".lane-parity-agent/claude" },
          },
        },
        code: "non-stub-agent",
      },
      {
        label: "missing env",
        target: "windows",
        agents: {
          claude: {
            type: "claude",
            command: WIN_NODE_CMD,
            args: [WIN_STUB_PATH, "--agent", "claude", "--"],
          },
        },
        code: "unsafe-agent-dir",
      },
      {
        label: "empty env",
        target: "windows",
        agents: {
          claude: {
            type: "claude",
            command: WIN_NODE_CMD,
            args: [WIN_STUB_PATH, "--agent", "claude", "--"],
            env: {},
          },
        },
        code: "unsafe-agent-dir",
      },
      {
        label: "extra key in env (PATH)",
        target: "windows",
        agents: {
          claude: {
            type: "claude",
            command: WIN_NODE_CMD,
            args: [WIN_STUB_PATH, "--agent", "claude", "--"],
            env: {
              CLAUDE_CONFIG_DIR: ".lane-parity-agent/claude",
              PATH: "C:/Windows/System32",
            },
          },
        },
        code: "unsafe-agent-dir",
      },
      {
        label: "extra key in env (EXTRA)",
        target: "windows",
        agents: {
          claude: {
            type: "claude",
            command: WIN_NODE_CMD,
            args: [WIN_STUB_PATH, "--agent", "claude", "--"],
            env: {
              CLAUDE_CONFIG_DIR: ".lane-parity-agent/claude",
              EXTRA: "1",
            },
          },
        },
        code: "unsafe-agent-dir",
      },
      {
        label: "wrong closed-list env key for type",
        target: "windows",
        agents: {
          claude: {
            type: "claude",
            command: WIN_NODE_CMD,
            args: [WIN_STUB_PATH, "--agent", "claude", "--"],
            env: { CODEX_HOME: ".lane-parity-agent/claude" },
          },
        },
        code: "unsafe-agent-dir",
      },
      {
        label: "absolute POSIX path in env",
        target: "windows",
        agents: {
          claude: {
            type: "claude",
            command: WIN_NODE_CMD,
            args: [WIN_STUB_PATH, "--agent", "claude", "--"],
            env: { CLAUDE_CONFIG_DIR: "/home/tester/.claude" },
          },
        },
        code: "unsafe-agent-dir",
      },
      {
        label: "absolute Windows forward-slash path in env",
        target: "windows",
        agents: {
          claude: {
            type: "claude",
            command: WIN_NODE_CMD,
            args: [WIN_STUB_PATH, "--agent", "claude", "--"],
            env: { CLAUDE_CONFIG_DIR: "C:/Users/dev/.claude" },
          },
        },
        code: "unsafe-agent-dir",
      },
      {
        label: "absolute Windows backslash path in env",
        target: "windows",
        agents: {
          claude: {
            type: "claude",
            command: WIN_NODE_CMD,
            args: [WIN_STUB_PATH, "--agent", "claude", "--"],
            env: { CLAUDE_CONFIG_DIR: "C:\\Users\\dev\\.claude" },
          },
        },
        code: "unsafe-agent-dir",
      },
      {
        label: "parent traversal (../escape)",
        target: "windows",
        agents: {
          claude: {
            type: "claude",
            command: WIN_NODE_CMD,
            args: [WIN_STUB_PATH, "--agent", "claude", "--"],
            env: { CLAUDE_CONFIG_DIR: "../escape" },
          },
        },
        code: "unsafe-agent-dir",
      },
      {
        label: "parent traversal under prefix (.lane-parity-agent/../escape)",
        target: "windows",
        agents: {
          claude: {
            type: "claude",
            command: WIN_NODE_CMD,
            args: [WIN_STUB_PATH, "--agent", "claude", "--"],
            env: { CLAUDE_CONFIG_DIR: ".lane-parity-agent/../escape" },
          },
        },
        code: "unsafe-agent-dir",
      },
      {
        label: "path outside .lane-parity-agent/ (other/claude)",
        target: "windows",
        agents: {
          claude: {
            type: "claude",
            command: WIN_NODE_CMD,
            args: [WIN_STUB_PATH, "--agent", "claude", "--"],
            env: { CLAUDE_CONFIG_DIR: "other/claude" },
          },
        },
        code: "unsafe-agent-dir",
      },
      {
        label: "path outside .lane-parity-agent/ (.other/claude)",
        target: "windows",
        agents: {
          claude: {
            type: "claude",
            command: WIN_NODE_CMD,
            args: [WIN_STUB_PATH, "--agent", "claude", "--"],
            env: { CLAUDE_CONFIG_DIR: ".other/claude" },
          },
        },
        code: "unsafe-agent-dir",
      },
      {
        label: "backslash in dir value",
        target: "windows",
        agents: {
          claude: {
            type: "claude",
            command: WIN_NODE_CMD,
            args: [WIN_STUB_PATH, "--agent", "claude", "--"],
            env: { CLAUDE_CONFIG_DIR: ".lane-parity-agent\\claude" },
          },
        },
        code: "unsafe-agent-dir",
      },
      {
        label: "unknown target value (linux)",
        target: "linux",
        agents: {
          claude: {
            type: "claude",
            command: WIN_NODE_CMD,
            args: [WIN_STUB_PATH, "--agent", "claude", "--"],
            env: { CLAUDE_CONFIG_DIR: ".lane-parity-agent/claude" },
          },
        },
        code: "invalid-agent-configs",
      },
    ];

    for (const tc of cases) {
      const tcNodePath = tc.nodePath ?? WIN_NODE_PATH;
      const opts =
        tc.target === undefined
          ? { stubPath: WIN_STUB_PATH, nodePath: tcNodePath }
          : { stubPath: WIN_STUB_PATH, nodePath: tcNodePath, target: tc.target };
      expectRefusal(() => validateAgentConfigs(tc.agents, opts), tc.code);
    }
  });
});

describe("buildToolConfigs Windows vs POSIX stub agent profiles", () => {
  test("laneTarget windows writes direct Windows form in lane/config.yaml while workrex/config.yaml keeps POSIX form", () => {
    const dir = makeTempDir("lp-win-cfg-");
    const built = buildToolConfigs({
      xdgConfigHome: dir,
      stubPath: WIN_STUB_PATH,
      nodePath: WIN_NODE_PATH,
      worktreeDir: join(dir, "w"),
      laneTarget: "windows",
    });

    const laneParsed = parseYaml(readFileSync(built.laneConfig, "utf8"));
    const workrexParsed = parseYaml(readFileSync(built.workrexConfig, "utf8"));

    const expectedLaneEnv = {
      claude: { CLAUDE_CONFIG_DIR: ".lane-parity-agent/claude" },
      codex: { CODEX_HOME: ".lane-parity-agent/codex" },
      grok: { GROK_HOME: ".lane-parity-agent/grok" },
      muse: { XDG_CONFIG_HOME: ".lane-parity-agent/muse" },
      stub: { CLAUDE_CONFIG_DIR: ".lane-parity-agent/stub" },
    };

    for (const [name, envObj] of Object.entries(expectedLaneEnv)) {
      const laneEntry = laneParsed.agents[name];
      expect(laneEntry.command).toBe(WIN_NODE_CMD);
      expect(laneEntry.args[0]).toBe(WIN_STUB_PATH);
      expect(laneEntry.args[laneEntry.args.length - 1]).toBe("--");
      expect(laneEntry.args).not.toContain("exec");
      expect(laneEntry.args).not.toContain("env");
      expect(laneEntry.env).toEqual(envObj);
      if (name === "codex") {
        expect(laneEntry.args).toContain("--no-daemon");
      }

      const workrexEntry = workrexParsed.agents[name];
      expect(workrexEntry.command).toBe("exec");
      expect(workrexEntry.args[0]).toBe("env");
      expect(workrexEntry.args[2]).toBe(WIN_NODE_PATH);
      expect(workrexEntry.args[3]).toBe(WIN_STUB_PATH);
      expect(workrexEntry.args[workrexEntry.args.length - 1]).toBe("--");
      expect(workrexEntry.env).toBeUndefined();
    }

    expect(built.laneAgents.claude.command).toBe(WIN_NODE_CMD);
    expect(built.agents.claude.command).toBe("exec");
  });

  test("loadConfig + resolveAgent preserves nodePath and stubPath verbatim across spaced, backslash, and plain Windows paths", async () => {
    const nodePaths = [WIN_NODE_PATH, WIN_BACKSLASH_NODE_PATH, WIN_PLAIN_NODE_PATH];
    const expectedEnvByAgent = {
      claude: { CLAUDE_CONFIG_DIR: ".lane-parity-agent/claude" },
      codex: { CODEX_HOME: ".lane-parity-agent/codex" },
      grok: { GROK_HOME: ".lane-parity-agent/grok" },
      muse: { XDG_CONFIG_HOME: ".lane-parity-agent/muse" },
      stub: { CLAUDE_CONFIG_DIR: ".lane-parity-agent/stub" },
    };

    for (const nodePath of nodePaths) {
      const dir = makeTempDir("lp-win-resolve-");
      const repoDir = join(dir, "repo");
      mkdirSync(repoDir, { recursive: true });
      buildToolConfigs({
        xdgConfigHome: dir,
        stubPath: WIN_STUB_PATH,
        nodePath,
        worktreeDir: join(dir, "w"),
        laneTarget: "windows",
      });

      const ctx = defaultContext({ cwd: repoDir, env: {}, home: dir });
      const loaded = await loadConfig(ctx.local, { configDir: join(dir, "lane"), cwd: repoDir });

      for (const [name, expectedEnv] of Object.entries(expectedEnvByAgent)) {
        const launch = resolveAgent(loaded.agents, name);
        expect(launch.argv[0]).toBe(nodePath);
        expect(launch.argv[1]).toBe(WIN_STUB_PATH);
        expect(launch.argv[launch.argv.length - 1]).toBe("--");
        expect(launch.env).toEqual(expectedEnv);
        if (name === "codex") {
          expect(launch.argv).toContain("--no-daemon");
        }
      }
    }
  });

  test("laneTarget posix and default keep POSIX exec env form in both configs", () => {
    for (const laneTarget of [undefined, "posix"]) {
      const dir = makeTempDir("lp-posix-cfg-");
      const opts = {
        xdgConfigHome: dir,
        stubPath: "/opt/parity/stub-agent.mjs",
        nodePath: "/usr/local/bin/node",
        worktreeDir: join(dir, "w"),
        ...(laneTarget !== undefined ? { laneTarget } : {}),
      };
      const built = buildToolConfigs(opts);
      const laneParsed = parseYaml(readFileSync(built.laneConfig, "utf8"));
      const workrexParsed = parseYaml(readFileSync(built.workrexConfig, "utf8"));

      for (const parsed of [laneParsed, workrexParsed]) {
        expect(parsed.agents.claude.command).toBe("exec");
        expect(parsed.agents.claude.args[0]).toBe("env");
        expect(parsed.agents.claude.env).toBeUndefined();
        expect(parsed.agents.codex.args).toContain("--no-daemon");
      }
    }
  });

  test("invalid laneTarget is refused with invalid-agent-configs", () => {
    const dir = makeTempDir("lp-bad-target-");
    expectRefusal(
      () =>
        buildToolConfigs({
          xdgConfigHome: dir,
          stubPath: WIN_STUB_PATH,
          nodePath: WIN_NODE_PATH,
          worktreeDir: join(dir, "w"),
          laneTarget: "linux",
        }),
      "invalid-agent-configs",
    );
  });
});

describe("runParity emits Windows direct stub profile for Windows host target", () => {
  test("lane/config.yaml uses direct Windows form while workrex/config.yaml keeps POSIX form", async () => {
    const root = makeTempDir("lp-win-run-");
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

    const opWxConfigPath = join(opWxConfigDir, "config.yaml");
    writeFileSync(opWxConfigPath, "remotes: {}\n", "utf8");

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

    let capturedLaneConfig = null;
    let capturedWorkrexConfig = null;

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
      laneEntry: { path: laneEntryPath, exists: true },
      driver,
      operatorConfigDir: opConfigDir,
      operatorWorkrexConfigPath: opWxConfigPath,
      execCommand: baseExecCommand,
      execTool: async ({ env }) => {
        capturedLaneConfig = parseYaml(
          readFileSync(join(env.XDG_CONFIG_HOME, "lane", "config.yaml"), "utf8"),
        );
        capturedWorkrexConfig = parseYaml(
          readFileSync(join(env.XDG_CONFIG_HOME, "workrex", "config.yaml"), "utf8"),
        );
        return { code: 0, stdout: "ok\n", stderr: "" };
      },
    });

    expect(res.exitCode).toBe(0);
    expect(capturedLaneConfig).not.toBeNull();
    expect(capturedWorkrexConfig).not.toBeNull();

    expect(capturedLaneConfig.agents.claude.command).not.toBe("exec");
    expect(capturedLaneConfig.agents.claude.args[0]).toContain("stub-agent.mjs");
    expect(capturedLaneConfig.agents.claude.args[capturedLaneConfig.agents.claude.args.length - 1]).toBe("--");
    expect(capturedLaneConfig.agents.claude.env).toEqual({
      CLAUDE_CONFIG_DIR: ".lane-parity-agent/claude",
    });
    expect(capturedLaneConfig.agents.codex.args).toContain("--no-daemon");
    expect(capturedLaneConfig.agents.codex.env).toEqual({
      CODEX_HOME: ".lane-parity-agent/codex",
    });

    expect(capturedWorkrexConfig.agents.claude.command).toBe("exec");
    expect(capturedWorkrexConfig.agents.claude.args[0]).toBe("env");
    expect(capturedWorkrexConfig.agents.claude.env).toBeUndefined();
  });
});
