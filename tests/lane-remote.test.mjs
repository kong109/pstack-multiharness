import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

setDefaultTimeout(30_000);

import { main } from "../plugins/pstack/skills/lane/scripts/lib/cli.mjs";
import { planGc } from "../plugins/pstack/skills/lane/scripts/lib/commands/remote.mjs";
import { defaultContext } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { normalizeGitPath } from "../plugins/pstack/skills/lane/scripts/lib/git.mjs";
import {
  findLane,
  forgetPointer,
  listPointers,
  projectOf,
  readLane,
  writeLane,
  writePointer,
} from "../plugins/pstack/skills/lane/scripts/lib/lanes.mjs";

/** @type {string[]} */
const tempDirs = [];

async function makeTempDir(prefix = "lane-remote-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function captureStreams() {
  let out = "";
  let err = "";
  return {
    stdout: {
      write(text) {
        out += String(text);
      },
    },
    stderr: {
      write(text) {
        err += String(text);
      },
    },
    out: () => out,
    err: () => err,
  };
}

/**
 * @param {string} cwd
 * @param {string[]} args
 */
function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_TERMINAL_PROMPT: "0",
    },
  }).trim();
}

/**
 * @param {string} root
 */
async function setupGitTopology(root) {
  const originDir = join(root, "origin.git");
  const localRepo = join(root, "local-repo");
  const hostProjects = join(root, "host-projects");
  const hostRepo = join(hostProjects, "demo-repo");

  await mkdir(originDir, { recursive: true });
  await mkdir(hostProjects, { recursive: true });

  git(originDir, ["init", "--bare", "-b", "main"]);
  git(root, ["clone", originDir, localRepo]);
  git(localRepo, ["config", "user.name", "Test User"]);
  git(localRepo, ["config", "user.email", "test@example.com"]);
  await writeFile(join(localRepo, "README.md"), "hello\n", "utf8");
  git(localRepo, ["add", "README.md"]);
  git(localRepo, ["commit", "-m", "initial"]);
  git(localRepo, ["push", "-u", "origin", "main"]);

  git(root, ["clone", originDir, hostRepo]);
  git(hostRepo, ["config", "user.name", "Test User"]);
  git(hostRepo, ["config", "user.email", "test@example.com"]);

  return { originDir, localRepo, hostProjects, hostRepo };
}

/**
 * @param {string} home
 * @param {string} yaml
 */
async function writeUserConfig(home, yaml) {
  const cfgDir = join(home, ".config", "lane");
  await mkdir(cfgDir, { recursive: true });
  const cfgPath = join(cfgDir, "config.yaml");
  await writeFile(cfgPath, yaml, "utf8");
  return cfgPath;
}

/**
 * @param {{
 *   cwd: string,
 *   home: string,
 *   env?: Record<string, string>,
 *   drivers?: Record<string, ReturnType<typeof createTestDriver>>,
 *   overrides?: Partial<import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Context>,
 * }} opts
 */
function makeContext(opts) {
  const streams = captureStreams();
  const defaultDriver = createTestDriver({ id: "rex" });
  const drivers = opts.drivers ?? { rex: defaultDriver };
  const env = {
    PATH: process.env.PATH ?? "",
    REX_BLOCK: "block-1",
    ...(opts.env ?? {}),
  };
  const ctx = defaultContext({
    cwd: opts.cwd,
    home: opts.home,
    env,
    stdout: streams.stdout,
    stderr: streams.stderr,
    driverFor: async (mux) => {
      if (drivers[mux]) return drivers[mux];
      return createTestDriver({ id: mux, available: false });
    },
    ...(opts.overrides ?? {}),
  });
  return { ctx, streams, driver: drivers.rex ?? defaultDriver, drivers };
}

describe("lane remote (bare)", () => {
  test("prints helpful message when no hosts are configured", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const { ctx, streams } = makeContext({ cwd: root, home });

    const code = await main(["remote"], ctx);
    expect(code).toBe(0);
    expect(streams.out()).toBe(
      `No hosts configured. Add one under \`hosts:\` in your global config (${join(home, ".config", "lane", "config.yaml")}).\n`,
    );
    expect(streams.err()).toBe("");
  });

  test("lists configured hosts with default marker and per-mux reachability even if one driver throws", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    await writeUserConfig(
      home,
      [
        "placement: beta",
        "hosts:",
        "  alpha:",
        "    os: linux",
        "    projects: /srv/projects",
        "    rex: alpha.rex",
        "    tuios: alpha.tuios",
        "  beta:",
        "    os: macos",
        "    projects: /path/to/projects",
        "    rex: beta.rex",
        "    herdr: beta.herdr",
      ].join("\n"),
    );

    const rexDriver = createTestDriver({
      id: "rex",
      available: (host) => host === "beta.rex",
    });
    const tuiosDriver = createTestDriver({ id: "tuios" });
    tuiosDriver.available = async () => {
      throw new Error("tuios daemon crashed");
    };
    const herdrDriver = createTestDriver({ id: "herdr", available: true });

    const { ctx, streams } = makeContext({
      cwd: root,
      home,
      drivers: { rex: rexDriver, tuios: tuiosDriver, herdr: herdrDriver },
    });

    const code = await main(["remote"], ctx);
    expect(code).toBe(0);
    expect(streams.err()).toBe("");
    const lines = streams.out().trimEnd().split("\n");
    expect(lines[0]).toMatch(/^NAME\s+HOST\s+STATUS$/);
    expect(lines[1]).toContain("alpha");
    expect(lines[1]).toContain("alpha.rex");
    expect(lines[1]).toContain("unreachable (rex, tuios)");
    expect(lines[2]).toContain("beta (default)");
    expect(lines[2]).toContain("beta.rex");
    expect(lines[2]).toContain("ready (rex, herdr)");
  });
});

describe("lane remote list", () => {
  test("lists default target first, local as '-', and remaining hosts sorted", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    await writeUserConfig(
      home,
      [
        "placement: zeta",
        "hosts:",
        "  zeta:",
        "    os: linux",
        "    projects: /srv/projects",
        "    rex: zeta.rex",
        "  alpha:",
        "    os: linux",
        "    projects: /srv/projects",
        "    tuios: alpha.tuios",
      ].join("\n"),
    );

    const { ctx, streams } = makeContext({ cwd: root, home });
    const code = await main(["remote", "list"], ctx);
    expect(code).toBe(0);
    const lines = streams.out().trimEnd().split("\n");
    expect(lines[0]).toMatch(/^NAME\s+HOST$/);
    expect(lines[1]).toMatch(/^zeta \(default\)\s+zeta\.rex$/);
    expect(lines[2]).toMatch(/^local\s+-$/);
    expect(lines[3]).toMatch(/^alpha\s+alpha\.tuios$/);
  });

  test("outputs exact JSON schema and marks no default when placement is invalid", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    await writeUserConfig(
      home,
      [
        "placement: missing-host",
        "hosts:",
        "  box:",
        "    os: linux",
        "    projects: /srv/projects",
        "    rex: box.rex",
      ].join("\n"),
    );

    const { ctx, streams } = makeContext({ cwd: root, home });
    const code = await main(["remote", "list", "--json"], ctx);
    expect(code).toBe(0);
    const parsed = JSON.parse(streams.out());
    expect(parsed).toEqual([
      { name: "local", host: null, is_local: true, is_default: false },
      { name: "box", host: "box.rex", is_local: false, is_default: false },
    ]);
  });
});

describe("lane remote logs", () => {
  test("works without loading config even when config.yaml is broken", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    await writeUserConfig(home, "hosts: [invalid: yaml: {{{");

    const { ctx, streams } = makeContext({ cwd: root, home });
    const code = await main(["remote", "logs", "box"], ctx);
    expect(code).toBe(0);
    expect(streams.out()).toBe("No remote operation logs for 'box'\n");
  });

  test("lists sorted .log paths and prints a specific request log", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const logDir = join(home, ".local", "state", "lane", "remotes", "box", "operation-logs");
    await mkdir(logDir, { recursive: true });
    await writeFile(join(logDir, "req-2.log"), "second log\n", "utf8");
    await writeFile(join(logDir, "req-1.log"), "first log\nline 2\n", "utf8");
    await writeFile(join(logDir, "ignore.txt"), "not a log\n", "utf8");

    const listRun = makeContext({ cwd: root, home });
    expect(await main(["remote", "logs", "box"], listRun.ctx)).toBe(0);
    expect(listRun.streams.out()).toBe(
      `${join(logDir, "req-1.log")}\n${join(logDir, "req-2.log")}\n`,
    );

    const showRun = makeContext({ cwd: root, home });
    expect(await main(["remote", "logs", "box", "req-1"], showRun.ctx)).toBe(0);
    expect(showRun.streams.out()).toBe("first log\nline 2\n");
  });

  test("rejects path traversal and missing request logs with exit 1", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");

    for (const argv of [
      ["remote", "logs", "../escape"],
      ["remote", "logs", "box", "../secret"],
      ["remote", "logs", "box", "missing-req"],
    ]) {
      const { ctx, streams } = makeContext({ cwd: root, home });
      const code = await main(argv, ctx);
      expect(code).toBe(1);
      expect(streams.err().length).toBeGreaterThan(0);
    }
  });
});

describe("lane remote doctor", () => {
  test("reports ready host with checkmarks and exits 0", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const projectsDir = join(root, "projects");
    await mkdir(projectsDir, { recursive: true });
    await writeUserConfig(
      home,
      [
        "agent: node",
        "hosts:",
        "  box:",
        "    os: linux",
        `    projects: ${projectsDir}`,
        "    rex: box.rex",
      ].join("\n"),
    );

    const rexDriver = createTestDriver({ id: "rex", available: true });
    const { ctx, streams } = makeContext({
      cwd: root,
      home,
      drivers: { rex: rexDriver },
    });

    const code = await main(["remote", "doctor", "box"], ctx);
    expect(code).toBe(0);
    expect(streams.out()).toContain(`Remote box (linux, projects: ${projectsDir})`);
    expect(streams.out()).toContain("✓ rex");
    expect(streams.out()).toContain("✓ git");
    expect(streams.out()).toContain("✓ projects");
    expect(streams.out()).toContain("- tuios");
  });

  test("fails with exit 1 when multiplexer is unreachable or projects dir is missing", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const missingDir = join(root, "does-not-exist");
    await writeUserConfig(
      home,
      [
        "hosts:",
        "  down:",
        "    os: linux",
        `    projects: ${root}`,
        "    rex: down.rex",
        "  nodir:",
        "    os: linux",
        `    projects: ${missingDir}`,
        "    rex: nodir.rex",
      ].join("\n"),
    );

    const rexDriver = createTestDriver({
      id: "rex",
      available: (host) => host === "nodir.rex",
    });

    const downRun = makeContext({ cwd: root, home, drivers: { rex: rexDriver } });
    expect(await main(["remote", "doctor", "down"], downRun.ctx)).toBe(1);
    expect(downRun.streams.out()).toContain("✗ rex");
    expect(downRun.streams.err()).toContain("remote 'down' is not ready");

    const nodirRun = makeContext({ cwd: root, home, drivers: { rex: rexDriver } });
    expect(await main(["remote", "doctor", "nodir"], nodirRun.ctx)).toBe(1);
    expect(nodirRun.streams.out()).toContain("✗ projects");
    expect(nodirRun.streams.err()).toContain("remote 'nodir' is not ready");
  });

  test("checks all hosts when name is omitted, prints empty message when none configured, and rejects local/unknown", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");

    const emptyRun = makeContext({ cwd: root, home });
    expect(await main(["remote", "doctor"], emptyRun.ctx)).toBe(0);
    expect(emptyRun.streams.out()).toContain("No hosts configured.");

    const projectsDir = join(root, "projects");
    await mkdir(projectsDir, { recursive: true });
    await writeUserConfig(
      home,
      [
        "hosts:",
        "  a:",
        "    os: linux",
        `    projects: ${projectsDir}`,
        "    rex: a.rex",
        "  b:",
        "    os: linux",
        `    projects: ${projectsDir}`,
        "    rex: b.rex",
      ].join("\n"),
    );

    const allRun = makeContext({ cwd: root, home });
    expect(await main(["remote", "doctor"], allRun.ctx)).toBe(0);
    expect(allRun.streams.out()).toContain("Remote a");
    expect(allRun.streams.out()).toContain("Remote b");

    const localRun = makeContext({ cwd: root, home });
    expect(await main(["remote", "doctor", "local"], localRun.ctx)).toBe(1);
    expect(localRun.streams.err()).toContain("not a remote host");

    const unknownRun = makeContext({ cwd: root, home });
    expect(await main(["remote", "doctor", "nope"], unknownRun.ctx)).toBe(1);
    expect(unknownRun.streams.err()).toContain("nope");
  });
});

describe("lane remote login", () => {
  test("interactive login forwards extra args, NO_BROWSER=true, output, and exit code", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    await writeUserConfig(
      home,
      ["hosts:", "  box:", "    os: linux", `    projects: ${root}`, "    rex: box.rex"].join("\n"),
    );

    /** @type {Array<{ host: string | null, argv: string[], env: Record<string, string> | undefined }>} */
    const execCalls = [];
    const rexDriver = createTestDriver({ id: "rex", available: true });
    rexDriver.exec = async (host, argv, opts) => {
      execCalls.push({ host, argv, env: opts?.env });
      return { code: 7, stdout: "login-out\n", stderr: "login-err\n" };
    };

    const { ctx, streams } = makeContext({ cwd: root, home, drivers: { rex: rexDriver } });
    const code = await main(["remote", "login", "box", "claude", "--", "--device-code"], ctx);
    expect(code).toBe(7);
    expect(streams.out()).toBe("login-out\n");
    expect(streams.err()).toBe("login-err\n");
    expect(execCalls).toEqual([
      {
        host: "box.rex",
        argv: ["claude", "auth", "login", "--device-code"],
        env: { NO_BROWSER: "true" },
      },
    ]);
  });

  test("--setup-token runs claude setup-token and is rejected for non-claude agents", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    await writeUserConfig(
      home,
      ["hosts:", "  box:", "    os: linux", `    projects: ${root}`, "    rex: box.rex"].join("\n"),
    );

    /** @type {string[][]} */
    const argvs = [];
    const rexDriver = createTestDriver({ id: "rex", available: true });
    rexDriver.exec = async (_host, argv) => {
      argvs.push(argv);
      return { code: 0, stdout: "token-ok\n", stderr: "" };
    };

    const claudeRun = makeContext({ cwd: root, home, drivers: { rex: rexDriver } });
    expect(await main(["remote", "login", "box", "claude", "--setup-token"], claudeRun.ctx)).toBe(0);
    expect(argvs).toEqual([["claude", "setup-token"]]);

    const codexRun = makeContext({ cwd: root, home, drivers: { rex: rexDriver } });
    expect(await main(["remote", "login", "box", "codex", "--setup-token"], codexRun.ctx)).toBe(1);
    expect(codexRun.streams.err()).toContain("--setup-token is for claude");
  });

  test("--import copies local credentials via io.put and rejects omp and missing credentials", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const remoteHome = join(root, "remote-home");
    const customClaudeDir = join(root, "custom-claude");
    await mkdir(remoteHome, { recursive: true });
    await mkdir(customClaudeDir, { recursive: true });
    await writeFile(join(customClaudeDir, ".credentials.json"), '{"token":"abc"}\n', "utf8");
    await writeUserConfig(
      home,
      ["hosts:", "  box:", "    os: linux", `    projects: ${root}`, "    rex: box.rex"].join("\n"),
    );

    const rexDriver = createTestDriver({
      id: "rex",
      available: true,
    });
    const origExec = rexDriver.exec;
    rexDriver.exec = async (host, argv, opts) => {
      if (argv[0] === "node" && argv[1] === "-e" && argv[2]?.includes("homedir")) {
        return { code: 0, stdout: remoteHome, stderr: "" };
      }
      return origExec(host, argv, opts);
    };

    const importRun = makeContext({
      cwd: root,
      home,
      env: { CLAUDE_CONFIG_DIR: customClaudeDir },
      drivers: { rex: rexDriver },
    });
    expect(await main(["remote", "login", "box", "claude", "--import"], importRun.ctx)).toBe(0);
    const destPath = join(remoteHome, ".claude", ".credentials.json");
    expect(importRun.streams.out()).toBe(`✓ Wrote ${destPath} on 'box'\n`);
    expect(await readFile(destPath, "utf8")).toBe('{"token":"abc"}\n');

    const ompRun = makeContext({ cwd: root, home, drivers: { rex: rexDriver } });
    expect(await main(["remote", "login", "box", "omp", "--import"], ompRun.ctx)).toBe(1);
    expect(ompRun.streams.err()).toContain("agent.db");

    const missingRun = makeContext({ cwd: root, home, drivers: { rex: rexDriver } });
    expect(await main(["remote", "login", "box", "codex", "--import"], missingRun.ctx)).toBe(1);
    expect(missingRun.streams.err()).toContain("no codex credentials");
  });

  test("rejects unknown agent and conflicting flags", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    await writeUserConfig(
      home,
      ["hosts:", "  box:", "    os: linux", `    projects: ${root}`, "    rex: box.rex"].join("\n"),
    );

    const unknownRun = makeContext({ cwd: root, home });
    expect(await main(["remote", "login", "box", "bogus"], unknownRun.ctx)).toBe(1);
    expect(unknownRun.streams.err()).toContain("unknown agent 'bogus'");

    const conflict1 = makeContext({ cwd: root, home });
    expect(
      await main(["remote", "login", "box", "claude", "--import", "--setup-token"], conflict1.ctx),
    ).toBe(2);

    const conflict2 = makeContext({ cwd: root, home });
    expect(
      await main(["remote", "login", "box", "claude", "--import", "--", "--foo"], conflict2.ctx),
    ).toBe(2);
  });
});

describe("lane remote pull", () => {
  async function createRemoteLane(ctx, hostRepo, hostWorktree, handle, branch, extra = {}) {
    git(hostRepo, ["worktree", "add", "-b", branch, hostWorktree, "main"]);
    await writeFile(join(hostWorktree, `${handle}.txt`), `work from ${handle}\n`, "utf8");
    git(hostWorktree, ["add", `${handle}.txt`]);
    git(hostWorktree, ["commit", "-m", `commit on ${handle}`]);

    const project = await projectOf(ctx.local, ctx.cwd);
    const hostIo = await ctx.ioFor("box", "rex");
    const lane = {
      handle,
      project,
      host: "box",
      mux: "rex",
      worktree: hostWorktree,
      branch,
      base: "main",
      agent: "claude",
      session: null,
      launch: null,
      epoch: "remote-epoch-1",
      extraWindows: [],
      mode: "session",
      target: `target-${handle}`,
      parentSession: "parent-1",
      headless: false,
      homecoming: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      ...extra,
    };
    await writeLane(hostIo, lane);
    await writePointer(ctx, lane);
    return lane;
  }

  test("pulls remote lane end-to-end, runs post_create hook, writes local lane+pointer, and removes remote lane", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const { localRepo, hostProjects, hostRepo } = await setupGitTopology(root);
    const localWorktreeDir = join(root, "local-wt");
    const hookMarker = join(root, "hook-ran.txt");

    await writeUserConfig(
      home,
      [
        `worktree_dir: ${localWorktreeDir}`,
        "hosts:",
        "  box:",
        "    os: linux",
        `    projects: ${hostProjects}`,
        "    rex: box.rex",
      ].join("\n"),
    );
    await writeFile(
      join(localRepo, ".lane.yaml"),
      `post_create:\n  - "echo ran > ${hookMarker}"\n`,
      "utf8",
    );

    const rexDriver = createTestDriver({ id: "rex", available: true, epoch: "local-epoch-42" });
    const { ctx, streams } = makeContext({ cwd: localRepo, home, drivers: { rex: rexDriver } });

    const remoteWt = join(root, "remote-wt", "feat-pull");
    await createRemoteLane(ctx, hostRepo, remoteWt, "feat-pull", "feat-pull");

    const code = await main(["remote", "pull", "feat-pull"], ctx);
    expect(code).toBe(0);

    const expectedLocalWt = join(localWorktreeDir, "feat-pull");
    expect(streams.out()).toContain("✓ Brought 'feat-pull' home from 'box'");
    expect(streams.out()).toContain(`Worktree: ${expectedLocalWt}`);
    expect(streams.out()).toContain("✓ Removed the remote lane from 'box'");

    expect(existsSync(expectedLocalWt)).toBe(true);
    expect(existsSync(hookMarker)).toBe(true);
    expect(existsSync(remoteWt)).toBe(false);

    const localLane = await readLane(ctx.local, expectedLocalWt);
    expect(localLane).not.toBeNull();
    expect(localLane?.host).toBe("local");
    expect(localLane?.mux).toBe("rex");
    expect(localLane?.epoch).toBe("local-epoch-42");
    expect(localLane?.session).toBeTruthy();
    expect(localLane?.mode).toBe("session");
    expect(localLane?.target).toBe("target-feat-pull");
    expect(localLane?.parentSession).toBe("parent-1");
    expect(localLane?.homecoming).toBeNull();

    const pointers = await listPointers(ctx);
    expect(pointers.some((p) => p.handle === "feat-pull" && p.host === "local")).toBe(true);
    expect(pointers.some((p) => p.handle === "feat-pull" && p.host === "box")).toBe(false);
  });

  test("respects --no-hooks and continues with warning when startSession fails", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const { localRepo, hostProjects, hostRepo } = await setupGitTopology(root);
    const localWorktreeDir = join(root, "local-wt");
    const hookMarker = join(root, "hook-should-not-run.txt");

    await writeUserConfig(
      home,
      [
        `worktree_dir: ${localWorktreeDir}`,
        "hosts:",
        "  box:",
        "    os: linux",
        `    projects: ${hostProjects}`,
        "    rex: box.rex",
      ].join("\n"),
    );
    await writeFile(
      join(localRepo, ".lane.yaml"),
      `post_create:\n  - "echo ran > ${hookMarker}"\n`,
      "utf8",
    );

    const rexDriver = createTestDriver({ id: "rex", available: true });
    rexDriver.open = async () => {
      throw new Error("mux open boom");
    };
    const { ctx, streams } = makeContext({ cwd: localRepo, home, drivers: { rex: rexDriver } });

    const remoteWt = join(root, "remote-wt", "feat-nohooks");
    await createRemoteLane(ctx, hostRepo, remoteWt, "feat-nohooks", "feat-nohooks");

    const code = await main(["remote", "pull", "--no-hooks", "feat-nohooks"], ctx);
    expect(code).toBe(0);
    expect(existsSync(hookMarker)).toBe(false);
    expect(streams.err()).toContain("could not open a window for 'feat-nohooks': mux open boom");

    const expectedLocalWt = join(localWorktreeDir, "feat-nohooks");
    const localLane = await readLane(ctx.local, expectedLocalWt);
    expect(localLane?.session).toBeNull();
    expect(localLane?.launch).toBeNull();
    expect(existsSync(remoteWt)).toBe(false);
  });

  test("resumes pending pulled remote cleanup without duplicating local worktree", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const { localRepo, hostProjects, hostRepo } = await setupGitTopology(root);
    const localWorktreeDir = join(root, "local-wt");

    await writeUserConfig(
      home,
      [
        `worktree_dir: ${localWorktreeDir}`,
        "hosts:",
        "  box:",
        "    os: linux",
        `    projects: ${hostProjects}`,
        "    rex: box.rex",
      ].join("\n"),
    );

    const rexDriver = createTestDriver({ id: "rex", available: true });
    const { ctx, streams } = makeContext({ cwd: localRepo, home, drivers: { rex: rexDriver } });

    const remoteWt = join(root, "remote-wt", "feat-resume");
    const localWt = join(localWorktreeDir, "feat-resume");
    git(localRepo, ["worktree", "add", "-b", "feat-resume", localWt, "main"]);

    const project = await projectOf(ctx.local, localRepo);
    const localLane = {
      handle: "feat-resume",
      project,
      host: "local",
      mux: "rex",
      worktree: localWt,
      branch: "feat-resume",
      base: "main",
      agent: "claude",
      session: null,
      launch: null,
      epoch: "local-epoch",
      extraWindows: [],
      mode: "session",
      target: "feat-resume",
      parentSession: null,
      headless: false,
      homecoming: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    await writeLane(ctx.local, localLane);
    await writePointer(ctx, localLane);

    const remoteLane = await createRemoteLane(ctx, hostRepo, remoteWt, "feat-resume", "feat-resume");
    const hostIo = await ctx.ioFor("box", "rex");
    await writeLane(hostIo, {
      ...remoteLane,
      homecoming: {
        stage: "pulled",
        head: git(remoteWt, ["rev-parse", "HEAD"]),
        local: localWt,
        createdBranch: false,
        createdOnOrigin: false,
      },
    });

    const code = await main(["remote", "pull", "feat-resume"], ctx);
    expect(code).toBe(0);
    expect(streams.out()).toContain("✓ Removed the remote lane from 'box'");
    expect(existsSync(remoteWt)).toBe(false);
    expect(existsSync(localWt)).toBe(true);
  });

  test("refuses merged, active conflicted, local, and missing lanes with right exit codes", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const { localRepo, hostProjects, hostRepo } = await setupGitTopology(root);
    const localWorktreeDir = join(root, "local-wt");

    await writeUserConfig(
      home,
      [
        `worktree_dir: ${localWorktreeDir}`,
        "hosts:",
        "  box:",
        "    os: linux",
        `    projects: ${hostProjects}`,
        "    rex: box.rex",
      ].join("\n"),
    );

    const { ctx } = makeContext({ cwd: localRepo, home });

    const missingRun = makeContext({ cwd: localRepo, home });
    expect(await main(["remote", "pull", "does-not-exist"], missingRun.ctx)).toBe(5);

    const localOnlyWt = join(localWorktreeDir, "local-only");
    git(localRepo, ["worktree", "add", "-b", "local-only", localOnlyWt, "main"]);
    const project = await projectOf(ctx.local, localRepo);
    await writeLane(ctx.local, {
      handle: "local-only",
      project,
      host: "local",
      mux: "rex",
      worktree: localOnlyWt,
      branch: "local-only",
      base: "main",
      agent: null,
      session: null,
      launch: null,
      epoch: null,
      extraWindows: [],
      mode: "session",
      target: null,
      parentSession: null,
      headless: false,
      homecoming: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const localRun = makeContext({ cwd: localRepo, home });
    expect(await main(["remote", "pull", "local-only"], localRun.ctx)).toBe(1);
    expect(localRun.streams.err()).toContain("already a local lane");

    const mergedWt = join(root, "remote-wt", "merged-lane");
    await createRemoteLane(ctx, hostRepo, mergedWt, "merged-lane", "merged-lane", {
      homecoming: {
        stage: "merged",
        head: "deadbeef",
        local: join(localWorktreeDir, "merged-lane"),
        createdBranch: false,
        createdOnOrigin: false,
      },
    });
    const mergedRun = makeContext({ cwd: localRepo, home });
    expect(await main(["remote", "pull", "merged-lane"], mergedRun.ctx)).toBe(1);
    expect(mergedRun.streams.err()).toContain("already merged");

    const conflictedLocal = join(localWorktreeDir, "conflicted-lane");
    git(localRepo, ["worktree", "add", "-b", "conflicted-lane", conflictedLocal, "main"]);
    const conflictedWt = join(root, "remote-wt", "conflicted-lane");
    await createRemoteLane(ctx, hostRepo, conflictedWt, "conflicted-lane", "conflicted-lane", {
      homecoming: {
        stage: "conflicted",
        head: "deadbeef",
        local: conflictedLocal,
        createdBranch: false,
        createdOnOrigin: false,
      },
    });
    const conflictedRun = makeContext({ cwd: localRepo, home });
    expect(await main(["remote", "pull", "conflicted-lane"], conflictedRun.ctx)).toBe(1);
    expect(conflictedRun.streams.err()).toContain("merge in progress");
  });
});

function fakeTtyStdin(answer) {
  const emitter = new EventEmitter();
  /** @type {any} */ (emitter).isTTY = true;
  /** @type {any} */ (emitter).resume = () => {
    queueMicrotask(() => {
      emitter.emit("data", answer);
    });
  };
  /** @type {any} */ (emitter).pause = () => {};
  return emitter;
}

describe("lane remote gc", () => {
  test("dry-run, non-TTY refusal, TTY confirmation keeping dirty and unmerged orphans, gc --force, and safety boundaries", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const { localRepo, hostProjects, hostRepo } = await setupGitTopology(root);

    await writeUserConfig(
      home,
      ["hosts:", "  box:", "    os: linux", `    projects: ${hostProjects}`, "    rex: box.rex"].join("\n"),
    );

    const conflictRun = makeContext({ cwd: localRepo, home });
    expect(await main(["remote", "gc", "--dry-run", "--force", "box"], conflictRun.ctx)).toBe(2);

    const { ctx } = makeContext({ cwd: localRepo, home });
    const hostIo = await ctx.ioFor("box", "rex");
    const project = await projectOf(ctx.local, localRepo);

    /**
     * @param {string} handle
     * @param {string} hostField
     * @param {string} [customWt]
     */
    async function addHostWorktree(handle, hostField, customWt) {
      const wt = customWt ?? join(root, "remote-wt", handle);
      git(hostRepo, ["worktree", "add", "-b", handle, wt, "main"]);
      const lane = {
        handle,
        project,
        host: hostField,
        mux: "rex",
        worktree: wt,
        branch: handle,
        base: "main",
        agent: null,
        session: null,
        launch: null,
        epoch: null,
        extraWindows: [],
        mode: "session",
        target: null,
        parentSession: null,
        headless: false,
        homecoming: null,
        createdAt: "2026-01-01T00:00:00.000Z",
      };
      await writeLane(hostIo, lane);
      return { wt, lane };
    }

    const active = await addHostWorktree("active-lane", "box");
    await writePointer(ctx, active.lane);

    const handmadeWt = join(root, "remote-wt", "handmade");
    git(hostRepo, ["worktree", "add", "-b", "handmade", handmadeWt, "main"]);

    const foreign = await addHostWorktree("foreign-lane", "other-box");

    const cleanOrphan = await addHostWorktree(
      "clean-orphan",
      "box",
      join(hostProjects, "linked-orphan"),
    );

    const dirtyOrphan = await addHostWorktree("dirty-orphan", "box");
    await writeFile(join(dirtyOrphan.wt, "uncommitted.txt"), "dirty\n", "utf8");

    const unmergedOrphan = await addHostWorktree("unmerged-orphan", "box");
    await writeFile(join(unmergedOrphan.wt, "commit.txt"), "unmerged\n", "utf8");
    git(unmergedOrphan.wt, ["add", "commit.txt"]);
    git(unmergedOrphan.wt, ["commit", "-m", "host-only work"]);

    await forgetPointer(ctx, {
      handle: "stale-forgotten",
      project,
      host: "box",
      mux: "rex",
      worktree: join(root, "remote-wt", "gone-tree"),
    });

    const stillPresentDir = join(root, "still-present-tree");
    await mkdir(stillPresentDir, { recursive: true });
    await forgetPointer(ctx, {
      handle: "living-forgotten",
      project,
      host: "box",
      mux: "rex",
      worktree: stillPresentDir,
    });

    const dryRun = makeContext({ cwd: localRepo, home });
    expect(await main(["remote", "gc", "--dry-run", "box"], dryRun.ctx)).toBe(0);
    const dryOut = dryRun.streams.out();
    expect(dryOut).toContain("Unused on 'box':");
    expect(dryOut.match(/lane 'clean-orphan'/g)?.length).toBe(1);
    expect(dryOut).toContain("lane 'dirty-orphan'");
    expect(dryOut).toContain("(kept without --force:");
    expect(dryOut).toContain("lane 'unmerged-orphan'");
    expect(dryOut).toContain("forgotten pointer 'stale-forgotten'");
    expect(dryOut).not.toContain("living-forgotten");
    expect(dryOut).not.toContain("active-lane");
    expect(dryOut).not.toContain("handmade");
    expect(dryOut).not.toContain("foreign-lane");
    expect(existsSync(cleanOrphan.wt)).toBe(true);

    const nonTtyRun = makeContext({ cwd: localRepo, home });
    expect(await main(["remote", "gc", "box"], nonTtyRun.ctx)).toBe(1);
    expect(nonTtyRun.streams.err()).toContain("Nothing removed: pass --force");
    expect(existsSync(cleanOrphan.wt)).toBe(true);

    const ttyRun = makeContext({ cwd: localRepo, home });
    /** @type {any} */ (ttyRun.ctx).stdin = fakeTtyStdin("y\n");
    expect(await main(["remote", "gc", "box"], ttyRun.ctx)).toBe(0);
    expect(ttyRun.streams.out()).toContain("✓ Removed 2 item(s) from 'box'");
    expect(existsSync(cleanOrphan.wt)).toBe(false);
    expect(existsSync(dirtyOrphan.wt)).toBe(true);
    expect(existsSync(unmergedOrphan.wt)).toBe(true);
    expect(existsSync(active.wt)).toBe(true);
    expect(existsSync(handmadeWt)).toBe(true);
    expect(existsSync(foreign.wt)).toBe(true);
    expect((await listPointers(ctx)).some((p) => p.handle === "stale-forgotten")).toBe(false);
    expect((await listPointers(ctx)).some((p) => p.handle === "living-forgotten")).toBe(true);

    const forceRun = makeContext({ cwd: localRepo, home });
    expect(await main(["remote", "gc", "--force", "box"], forceRun.ctx)).toBe(0);
    expect(forceRun.streams.out()).toContain("✓ Removed 2 item(s) from 'box'");
    expect(existsSync(dirtyOrphan.wt)).toBe(false);
    expect(existsSync(unmergedOrphan.wt)).toBe(false);
    expect(existsSync(active.wt)).toBe(true);
    expect(existsSync(handmadeWt)).toBe(true);
    expect(existsSync(foreign.wt)).toBe(true);

    const cleanRun = makeContext({ cwd: localRepo, home });
    expect(await main(["remote", "gc", "box"], cleanRun.ctx)).toBe(0);
    expect(cleanRun.streams.out()).toBe("Nothing to clean up on 'box'.\n");
  });

  test("works from a plain shell and from tmux by falling back to configured remote mux", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const { localRepo, hostProjects } = await setupGitTopology(root);
    await writeUserConfig(
      home,
      ["hosts:", "  box:", "    os: linux", `    projects: ${hostProjects}`, "    rex: box.rex"].join("\n"),
    );

    const plainRun = makeContext({ cwd: localRepo, home, env: { REX_BLOCK: "" } });
    expect(await main(["remote", "gc", "--dry-run", "box"], plainRun.ctx)).toBe(0);
    expect(plainRun.streams.out()).toContain("Nothing to clean up on 'box'.");

    const tmuxRun = makeContext({
      cwd: localRepo,
      home,
      env: { REX_BLOCK: "", TMUX: "/tmp/tmux-1000/default,1,0", TMUX_PANE: "%1" },
    });
    expect(await main(["remote", "gc", "--dry-run", "box"], tmuxRun.ctx)).toBe(0);
    expect(tmuxRun.streams.out()).toContain("Nothing to clean up on 'box'.");
  });
});

describe("round 2 regression coverage", () => {
  test("remote login works from plain shell and tmux, uses XDG_DATA_HOME for opencode, and configures gemini settings.json", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const remoteHome = join(root, "remote-home");
    const xdgData = join(root, "xdg-data");
    await mkdir(join(xdgData, "opencode"), { recursive: true });
    await writeFile(join(xdgData, "opencode", "auth.json"), '{"key":"oc"}\n', "utf8");
    await mkdir(join(home, ".gemini"), { recursive: true });
    await writeFile(join(home, ".gemini", "oauth_creds.json"), '{"token":"g"}\n', "utf8");
    await mkdir(remoteHome, { recursive: true });

    await writeUserConfig(
      home,
      ["hosts:", "  box:", "    os: linux", `    projects: ${join(root, "projects")}`, "    rex: box.rex"].join("\n"),
    );

    const driver = createTestDriver({ id: "rex" });
    const origExec = driver.exec.bind(driver);
    driver.exec = async (host, argv, opts) => {
      if (argv[0] === "node" && argv[1] === "-e" && argv[2]?.includes("os').homedir()")) {
        return { code: 0, stdout: remoteHome, stderr: "" };
      }
      if (argv[0] === "node" && argv[1] === "-e" && argv[2]?.includes("XDG_DATA_HOME")) {
        return { code: 0, stdout: join(remoteHome, ".local", "share", "opencode"), stderr: "" };
      }
      return origExec(host, argv, opts);
    };

    const opencodeRun = makeContext({
      cwd: root,
      home,
      env: { REX_BLOCK: "", XDG_DATA_HOME: xdgData },
      drivers: { rex: driver },
    });
    expect(await main(["remote", "login", "--import", "box", "opencode"], opencodeRun.ctx)).toBe(0);
    expect(await readFile(join(remoteHome, ".local", "share", "opencode", "auth.json"), "utf8")).toBe(
      '{"key":"oc"}\n',
    );

    const geminiRun = makeContext({
      cwd: root,
      home,
      env: { REX_BLOCK: "", TMUX: "/tmp/tmux-1000/default,1,0", TMUX_PANE: "%1" },
      drivers: { rex: driver },
    });
    expect(await main(["remote", "login", "--import", "box", "gemini"], geminiRun.ctx)).toBe(0);
    const settings = JSON.parse(await readFile(join(remoteHome, ".gemini", "settings.json"), "utf8"));
    expect(settings.security.auth.selectedType).toBe("oauth-personal");

    await writeFile(
      join(remoteHome, ".gemini", "settings.json"),
      JSON.stringify({ security: { auth: { selectedType: "api-key" } } }),
      "utf8",
    );
    const geminiWarnRun = makeContext({
      cwd: root,
      home,
      env: { REX_BLOCK: "" },
      drivers: { rex: driver },
    });
    expect(await main(["remote", "login", "--import", "box", "gemini"], geminiWarnRun.ctx)).toBe(0);
    expect(geminiWarnRun.streams.err()).toContain("already sets security.auth.selectedType");
    const preserved = JSON.parse(await readFile(join(remoteHome, ".gemini", "settings.json"), "utf8"));
    expect(preserved.security.auth.selectedType).toBe("api-key");
  });

  test("remote doctor checks prerequisites through each reachable multiplexer", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const projectsDir = join(root, "projects");
    await mkdir(projectsDir, { recursive: true });
    await writeUserConfig(
      home,
      [
        "hosts:",
        "  box:",
        "    os: linux",
        `    projects: ${projectsDir}`,
        "    rex: box.rex",
        "    tuios: box.tuios",
      ].join("\n"),
    );

    const rexDriver = createTestDriver({ id: "rex" });
    const tuiosDriver = createTestDriver({ id: "tuios" });
    const origTuiosExec = tuiosDriver.exec.bind(tuiosDriver);
    tuiosDriver.exec = async (host, argv, opts) => {
      if (argv[0] === "git" && argv[1] === "--version") {
        return { code: 127, stdout: "", stderr: "git: command not found" };
      }
      return origTuiosExec(host, argv, opts);
    };

    const run = makeContext({
      cwd: root,
      home,
      drivers: { rex: rexDriver, tuios: tuiosDriver },
    });
    expect(await main(["remote", "doctor", "box"], run.ctx)).toBe(1);
    expect(run.streams.out()).toContain("git (rex)");
    expect(run.streams.out()).toContain("✗ git (tuios)");
  });

  test("remote pull lands with warning when no local mux is available, scopes to current repo, resumes hydrating+local crash and qualified project:handle, and closes leaked session on write failure", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const { localRepo, hostProjects, hostRepo } = await setupGitTopology(root);
    const localWorktreeDir = join(root, "local-wt");

    await writeUserConfig(
      home,
      [
        `worktree_dir: ${localWorktreeDir}`,
        "hosts:",
        "  box:",
        "    os: linux",
        `    projects: ${hostProjects}`,
        "    rex: box.rex",
      ].join("\n"),
    );

    const driver = createTestDriver({ id: "rex" });
    const setupCtx = makeContext({ cwd: localRepo, home, drivers: { rex: driver } }).ctx;
    const project = await projectOf(setupCtx.local, localRepo);

    const otherWt = join(root, "remote-wt", "other-proj");
    git(hostRepo, ["worktree", "add", "-b", "other-proj", otherWt, "main"]);
    const hostIo = await setupCtx.ioFor("box", "rex");
    const otherLane = {
      handle: "other-proj",
      project: "other-org/other-repo",
      host: "box",
      mux: "rex",
      worktree: otherWt,
      branch: "other-proj",
      base: "main",
      agent: null,
      session: null,
      launch: null,
      epoch: null,
      extraWindows: [],
      mode: "session",
      target: null,
      parentSession: null,
      headless: false,
      homecoming: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    await writeLane(hostIo, otherLane);
    await writePointer(setupCtx, otherLane);

    const crossRepoRun = makeContext({ cwd: localRepo, home, drivers: { rex: driver } });
    expect(await main(["remote", "pull", "other-proj"], crossRepoRun.ctx)).toBe(5);
    expect(existsSync(otherWt)).toBe(true);

    const noMuxWt = join(root, "remote-wt", "nomux-feat");
    git(hostRepo, ["worktree", "add", "-b", "nomux-feat", noMuxWt, "main"]);
    await writeFile(join(noMuxWt, "nomux.txt"), "ok\n", "utf8");
    git(noMuxWt, ["add", "nomux.txt"]);
    git(noMuxWt, ["commit", "-m", "nomux work"]);
    const noMuxLane = {
      ...otherLane,
      handle: "nomux-feat",
      project,
      worktree: noMuxWt,
      branch: "nomux-feat",
    };
    await writeLane(hostIo, noMuxLane);
    await writePointer(setupCtx, noMuxLane);

    const noMuxRun = makeContext({
      cwd: localRepo,
      home,
      env: { REX_BLOCK: "" },
      drivers: { rex: driver },
    });
    expect(await main(["remote", "pull", "nomux-feat"], noMuxRun.ctx)).toBe(0);
    expect(noMuxRun.streams.err()).toContain("could not open a window for 'nomux-feat'");
    const landedNoMux = await readLane(noMuxRun.ctx.local, join(localWorktreeDir, "nomux-feat"));
    expect(landedNoMux?.host).toBe("local");
    expect(landedNoMux?.session).toBeNull();
    expect(landedNoMux?.launch).toBeNull();
    expect(existsSync(noMuxWt)).toBe(false);

    const hydWt = join(root, "remote-wt", "hyd-crash");
    git(hostRepo, ["worktree", "add", "-b", "hyd-crash", hydWt, "main"]);
    const hydHead = git(hydWt, ["rev-parse", "HEAD"]);
    const hydLocal = join(localWorktreeDir, "hyd-crash");
    git(localRepo, ["worktree", "add", "-b", "hyd-crash", hydLocal, "main"]);
    const hydRemoteLane = {
      ...otherLane,
      handle: "hyd-crash",
      project,
      worktree: hydWt,
      branch: "hyd-crash",
      homecoming: {
        stage: "hydrating",
        head: hydHead,
        local: hydLocal,
        createdBranch: true,
        createdOnOrigin: false,
      },
    };
    await writeLane(hostIo, hydRemoteLane);
    await writePointer(setupCtx, hydRemoteLane);
    const hydLocalLane = {
      ...hydRemoteLane,
      host: "local",
      worktree: hydLocal,
      homecoming: null,
    };
    await writeLane(setupCtx.local, hydLocalLane);
    await writePointer(setupCtx, hydLocalLane);

    const qualRun = makeContext({ cwd: localRepo, home, drivers: { rex: driver } });
    expect(await main(["remote", "pull", `${project}:hyd-crash`], qualRun.ctx)).toBe(0);
    expect(existsSync(hydWt)).toBe(false);
    expect(existsSync(hydLocal)).toBe(true);

    const leakWt = join(root, "remote-wt", "leak-check");
    git(hostRepo, ["worktree", "add", "-b", "leak-check", leakWt, "main"]);
    const leakLane = {
      ...otherLane,
      handle: "leak-check",
      project,
      worktree: leakWt,
      branch: "leak-check",
    };
    await writeLane(hostIo, leakLane);
    await writePointer(setupCtx, leakLane);

    const leakDriver = createTestDriver({ id: "rex" });
    const leakRun = makeContext({ cwd: localRepo, home, drivers: { rex: leakDriver } });
    const badStateFile = join(root, "not-a-dir");
    await writeFile(badStateFile, "block", "utf8");
    const origOpen = leakDriver.open.bind(leakDriver);
    leakDriver.open = async (host, opts) => {
      const sessionId = await origOpen(host, opts);
      leakRun.ctx.dirs.state = badStateFile;
      return sessionId;
    };
    expect(await main(["remote", "pull", "leak-check"], leakRun.ctx)).toBe(1);
    expect(leakDriver.calls.open.length).toBeGreaterThan(0);
    expect(leakDriver.calls.close.length).toBeGreaterThan(0);
  });
});

describe("round 3 regression coverage", () => {
  test("gc keeps worktrees with showUntrackedFiles=no untracked files, detached HEAD unmerged commits, pushed-but-unmerged branches, and post-confirmation changes", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const { localRepo, hostProjects, hostRepo } = await setupGitTopology(root);

    await writeUserConfig(
      home,
      ["hosts:", "  box:", "    os: linux", `    projects: ${hostProjects}`, "    rex: box.rex"].join("\n"),
    );

    const { ctx } = makeContext({ cwd: localRepo, home });
    const hostIo = await ctx.ioFor("box", "rex");
    const project = await projectOf(ctx.local, localRepo);

    async function addOrphan(handle) {
      const wt = join(root, "remote-wt", handle);
      git(hostRepo, ["worktree", "add", "-b", handle, wt, "main"]);
      const lane = {
        handle,
        project,
        host: "box",
        mux: "rex",
        worktree: wt,
        branch: handle,
        base: "main",
        agent: null,
        session: null,
        launch: null,
        epoch: null,
        extraWindows: [],
        mode: "session",
        target: null,
        parentSession: null,
        headless: false,
        homecoming: null,
        createdAt: "2026-01-01T00:00:00.000Z",
      };
      await writeLane(hostIo, lane);
      return { wt, lane };
    }

    const hiddenUntracked = await addOrphan("hidden-untracked");
    git(hiddenUntracked.wt, ["config", "status.showUntrackedFiles", "no"]);
    await writeFile(join(hiddenUntracked.wt, "secret.txt"), "untracked\n", "utf8");

    const detached = await addOrphan("detached-orphan");
    git(detached.wt, ["checkout", "--detach"]);
    await writeFile(join(detached.wt, "det.txt"), "detached work\n", "utf8");
    git(detached.wt, ["add", "det.txt"]);
    git(detached.wt, ["commit", "-m", "detached unmerged"]);

    const pushedNoUpstream = await addOrphan("pushed-no-u");
    await writeFile(join(pushedNoUpstream.wt, "p1.txt"), "p1\n", "utf8");
    git(pushedNoUpstream.wt, ["add", "p1.txt"]);
    git(pushedNoUpstream.wt, ["commit", "-m", "pushed no upstream"]);
    git(pushedNoUpstream.wt, ["push", "origin", "pushed-no-u"]);

    const pushedWithUpstream = await addOrphan("pushed-with-u");
    await writeFile(join(pushedWithUpstream.wt, "p2.txt"), "p2\n", "utf8");
    git(pushedWithUpstream.wt, ["add", "p2.txt"]);
    git(pushedWithUpstream.wt, ["commit", "-m", "pushed with upstream"]);
    git(pushedWithUpstream.wt, ["push", "-u", "origin", "pushed-with-u"]);

    const raceOrphan = await addOrphan("race-orphan");

    const emitter = new EventEmitter();
    /** @type {any} */ (emitter).isTTY = true;
    /** @type {any} */ (emitter).resume = () => {
      queueMicrotask(async () => {
        await writeFile(join(raceOrphan.wt, "late.txt"), "late work\n", "utf8");
        git(raceOrphan.wt, ["add", "late.txt"]);
        git(raceOrphan.wt, ["commit", "-m", "late commit during prompt"]);
        emitter.emit("data", "y\n");
      });
    };
    /** @type {any} */ (emitter).pause = () => {};

    const ttyRun = makeContext({ cwd: localRepo, home });
    /** @type {any} */ (ttyRun.ctx).stdin = emitter;
    expect(await main(["remote", "gc", "box"], ttyRun.ctx)).toBe(0);
    expect(ttyRun.streams.out()).toContain("✓ Removed 0 item(s) from 'box'");
    expect(existsSync(hiddenUntracked.wt)).toBe(true);
    expect(existsSync(detached.wt)).toBe(true);
    expect(existsSync(pushedNoUpstream.wt)).toBe(true);
    expect(existsSync(pushedWithUpstream.wt)).toBe(true);
    expect(existsSync(raceOrphan.wt)).toBe(true);
  });

  test("selectRemoteHostDriver reports clear doctor error without --mux or tmux when host is unreachable", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    await writeUserConfig(
      home,
      ["hosts:", "  box:", "    os: linux", `    projects: ${join(root, "projects")}`, "    rex: box.rex"].join("\n"),
    );

    const deadRex = createTestDriver({ id: "rex", available: false });

    const plainGc = makeContext({
      cwd: root,
      home,
      env: { REX_BLOCK: "" },
      drivers: { rex: deadRex },
    });
    expect(await main(["remote", "gc", "--dry-run", "box"], plainGc.ctx)).toBe(1);
    expect(plainGc.streams.err()).toContain("box");
    expect(plainGc.streams.err()).toContain("lane remote doctor box");
    expect(plainGc.streams.err()).not.toContain("--mux");
    expect(plainGc.streams.err()).not.toContain("tmux");

    const tmuxLogin = makeContext({
      cwd: root,
      home,
      env: { REX_BLOCK: "", TMUX: "/tmp/tmux-1000/default,1,0", TMUX_PANE: "%1" },
      drivers: { rex: deadRex },
    });
    expect(await main(["remote", "login", "box", "claude"], tmuxLogin.ctx)).toBe(1);
    expect(tmuxLogin.streams.err()).toContain("box");
    expect(tmuxLogin.streams.err()).toContain("lane remote doctor box");
    expect(tmuxLogin.streams.err()).not.toContain("--mux");
    expect(tmuxLogin.streams.err()).not.toContain("tmux");
  });

  test("remote pull preserves diverged remote tree (showUntrackedFiles=no and failed git status) without ambiguity, and gc --force cleans it", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const { localRepo, hostProjects, hostRepo } = await setupGitTopology(root);
    const localWorktreeDir = join(root, "local-wt");

    await writeUserConfig(
      home,
      [
        `worktree_dir: ${localWorktreeDir}`,
        "hosts:",
        "  box:",
        "    os: linux",
        `    projects: ${hostProjects}`,
        "    rex: box.rex",
      ].join("\n"),
    );

    const driver = createTestDriver({ id: "rex" });
    const setupCtx = makeContext({ cwd: localRepo, home, drivers: { rex: driver } }).ctx;
    const project = await projectOf(setupCtx.local, localRepo);
    const hostIo = await setupCtx.ioFor("box", "rex");

    const wt1 = join(root, "remote-wt", "div-untracked");
    git(hostRepo, ["worktree", "add", "-b", "div-untracked", wt1, "main"]);
    git(wt1, ["config", "status.showUntrackedFiles", "no"]);
    const head1 = git(wt1, ["rev-parse", "HEAD"]);
    const local1 = join(localWorktreeDir, "div-untracked");
    git(localRepo, ["worktree", "add", "-b", "div-untracked", local1, "main"]);
    const lane1 = {
      handle: "div-untracked",
      project,
      host: "box",
      mux: "rex",
      worktree: wt1,
      branch: "div-untracked",
      base: "main",
      agent: null,
      session: null,
      launch: null,
      epoch: null,
      extraWindows: [],
      mode: "session",
      target: null,
      parentSession: null,
      headless: false,
      homecoming: {
        stage: "pulled",
        head: head1,
        local: local1,
        createdBranch: true,
        createdOnOrigin: false,
      },
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    await writeLane(hostIo, lane1);
    await writePointer(setupCtx, lane1);
    await writeLane(setupCtx.local, { ...lane1, host: "local", worktree: local1, homecoming: null });
    await writePointer(setupCtx, { ...lane1, host: "local", worktree: local1, homecoming: null });
    await writeFile(join(wt1, "concurrent.txt"), "edited\n", "utf8");

    const divRun = makeContext({ cwd: localRepo, home, drivers: { rex: driver } });
    expect(await main(["remote", "pull", "div-untracked"], divRun.ctx)).toBe(0);
    expect(divRun.streams.err()).toContain("div-untracked");
    expect(divRun.streams.err()).toContain(`git worktree remove --force ${wt1}`);
    expect(divRun.streams.err()).not.toContain("gc box --force");
    expect(divRun.streams.err()).not.toContain("remote gc");
    expect(existsSync(wt1)).toBe(true);

    const found = await findLane(divRun.ctx, "div-untracked");
    expect(found.host).toBe("local");

    const gcDry = makeContext({ cwd: localRepo, home, drivers: { rex: driver } });
    expect(await main(["remote", "gc", "--dry-run", "box"], gcDry.ctx)).toBe(0);
    expect(gcDry.streams.out()).toContain("lane 'div-untracked'");

    const gcForce = makeContext({ cwd: localRepo, home, drivers: { rex: driver } });
    expect(await main(["remote", "gc", "--force", "box"], gcForce.ctx)).toBe(0);
    expect(existsSync(wt1)).toBe(false);

    const wt2 = join(root, "remote-wt", "div-status-err");
    git(hostRepo, ["worktree", "add", "-b", "div-status-err", wt2, "main"]);
    const head2 = git(wt2, ["rev-parse", "HEAD"]);
    const local2 = join(localWorktreeDir, "div-status-err");
    git(localRepo, ["worktree", "add", "-b", "div-status-err", local2, "main"]);
    const lane2 = {
      ...lane1,
      handle: "div-status-err",
      worktree: wt2,
      branch: "div-status-err",
      homecoming: {
        stage: "pulled",
        head: head2,
        local: local2,
        createdBranch: true,
        createdOnOrigin: false,
      },
    };
    await writeLane(hostIo, lane2);
    await writePointer(setupCtx, lane2);
    await writeLane(setupCtx.local, { ...lane2, host: "local", worktree: local2, homecoming: null });
    await writePointer(setupCtx, { ...lane2, host: "local", worktree: local2, homecoming: null });

    const errDriver = createTestDriver({ id: "rex" });
    const origExec = errDriver.exec.bind(errDriver);
    errDriver.exec = async (host, argv, opts) => {
      if (argv[0] === "git" && argv.includes("status") && argv.includes("--untracked-files=all")) {
        return { code: 128, stdout: "", stderr: "fatal: index locked" };
      }
      return origExec(host, argv, opts);
    };
    const errRun = makeContext({ cwd: localRepo, home, drivers: { rex: errDriver } });
    expect(await main(["remote", "pull", "div-status-err"], errRun.ctx)).toBe(0);
    expect(errRun.streams.err()).toContain("div-status-err");
    expect(errRun.streams.err()).toContain(`git worktree remove --force ${wt2}`);
    expect(errRun.streams.err()).not.toContain("gc box --force");
    expect(errRun.streams.err()).not.toContain("remote gc");
    expect(existsSync(wt2)).toBe(true);
  });

  test("remote pull restores missing local pointer on crash recovery and supports short project qualifier", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const { localRepo, hostProjects, hostRepo } = await setupGitTopology(root);
    const localWorktreeDir = join(root, "local-wt");

    git(localRepo, ["remote", "set-url", "origin", "https://github.com/owner/demo.git"]);
    const originDir = join(root, "origin.git");
    git(localRepo, ["config", `url.${originDir}.insteadOf`, "https://github.com/owner/demo.git"]);
    git(hostRepo, ["remote", "set-url", "origin", "https://github.com/owner/demo.git"]);
    git(hostRepo, ["config", `url.${originDir}.insteadOf`, "https://github.com/owner/demo.git"]);

    await writeUserConfig(
      home,
      [
        `worktree_dir: ${localWorktreeDir}`,
        "hosts:",
        "  box:",
        "    os: linux",
        `    projects: ${hostProjects}`,
        "    rex: box.rex",
      ].join("\n"),
    );

    const driver = createTestDriver({ id: "rex" });
    const setupCtx = makeContext({ cwd: localRepo, home, drivers: { rex: driver } }).ctx;
    const project = await projectOf(setupCtx.local, localRepo);
    expect(project).toBe("owner/demo");
    const hostIo = await setupCtx.ioFor("box", "rex");

    const wt = join(root, "remote-wt", "topic");
    git(hostRepo, ["worktree", "add", "-b", "topic", wt, "main"]);
    const head = git(wt, ["rev-parse", "HEAD"]);
    const localWt = join(localWorktreeDir, "topic");
    git(localRepo, ["worktree", "add", "-b", "topic", localWt, "main"]);
    const remoteLane = {
      handle: "topic",
      project,
      host: "box",
      mux: "rex",
      worktree: wt,
      branch: "topic",
      base: "main",
      agent: null,
      session: null,
      launch: null,
      epoch: null,
      extraWindows: [],
      mode: "session",
      target: null,
      parentSession: null,
      headless: false,
      homecoming: {
        stage: "hydrating",
        head,
        local: localWt,
        createdBranch: true,
        createdOnOrigin: false,
      },
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    await writeLane(hostIo, remoteLane);
    await writePointer(setupCtx, remoteLane);
    await writeLane(setupCtx.local, { ...remoteLane, host: "local", worktree: localWt, homecoming: null });

    const run = makeContext({ cwd: localRepo, home, drivers: { rex: driver } });
    expect(await main(["remote", "pull", "demo:topic"], run.ctx)).toBe(0);
    expect(existsSync(wt)).toBe(false);

    const pointers = await listPointers(run.ctx);
    expect(pointers.some((p) => p.host === "local" && p.handle === "topic")).toBe(true);
    const outsideCtx = makeContext({ cwd: root, home, drivers: { rex: driver } }).ctx;
    const foundGlobally = await findLane(outsideCtx, "topic");
    expect(foundGlobally.host).toBe("local");
  });

  test("remote login --import honors host XDG_DATA_HOME for opencode, preserves gemini settings.json 0600 mode, and fails on settings script error", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const remoteHome = join(root, "remote-home");
    const hostXdgData = join(root, "host-xdg-data");
    const localXdgData = join(root, "local-xdg-data");
    await mkdir(join(localXdgData, "opencode"), { recursive: true });
    await writeFile(join(localXdgData, "opencode", "auth.json"), '{"oc":1}\n', "utf8");
    await mkdir(join(home, ".gemini"), { recursive: true });
    await writeFile(join(home, ".gemini", "oauth_creds.json"), '{"g":1}\n', "utf8");
    await mkdir(join(remoteHome, ".gemini"), { recursive: true });
    const existingSettings = join(remoteHome, ".gemini", "settings.json");
    await writeFile(existingSettings, '{"theme":"dark"}\n', { encoding: "utf8", mode: 0o600 });
    await chmod(existingSettings, 0o600);

    await writeUserConfig(
      home,
      ["hosts:", "  box:", "    os: linux", `    projects: ${join(root, "projects")}`, "    rex: box.rex"].join("\n"),
    );

    const driver = createTestDriver({ id: "rex" });
    const origExec = driver.exec.bind(driver);
    driver.exec = async (host, argv, opts) => {
      if (argv[0] === "node" && argv[1] === "-e" && argv[2]?.includes("os').homedir()")) {
        return { code: 0, stdout: remoteHome, stderr: "" };
      }
      if (argv[0] === "node" && argv[1] === "-e" && argv[2]?.includes("XDG_DATA_HOME")) {
        return origExec(host, argv, {
          ...opts,
          env: { ...(opts?.env ?? {}), XDG_DATA_HOME: hostXdgData },
        });
      }
      return origExec(host, argv, opts);
    };

    const ocRun = makeContext({
      cwd: root,
      home,
      env: { REX_BLOCK: "", XDG_DATA_HOME: localXdgData },
      drivers: { rex: driver },
    });
    expect(await main(["remote", "login", "--import", "box", "opencode"], ocRun.ctx)).toBe(0);
    expect(await readFile(join(hostXdgData, "opencode", "auth.json"), "utf8")).toBe('{"oc":1}\n');

    const gemRun = makeContext({
      cwd: root,
      home,
      env: { REX_BLOCK: "" },
      drivers: { rex: driver },
    });
    expect(await main(["remote", "login", "--import", "box", "gemini"], gemRun.ctx)).toBe(0);
    const st = await stat(existingSettings);
    expect(st.mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(existingSettings, "utf8")).security.auth.selectedType).toBe(
      "oauth-personal",
    );

    const failingDriver = createTestDriver({ id: "rex" });
    const origFailExec = failingDriver.exec.bind(failingDriver);
    failingDriver.exec = async (host, argv, opts) => {
      if (argv[0] === "node" && argv[1] === "-e" && argv[2]?.includes("os').homedir()")) {
        return { code: 0, stdout: remoteHome, stderr: "" };
      }
      if (argv[0] === "node" && argv[1] === "-e" && argv[2]?.includes("selectedType")) {
        return { code: 1, stdout: "", stderr: "EACCES: permission denied" };
      }
      return origFailExec(host, argv, opts);
    };
    const failRun = makeContext({
      cwd: root,
      home,
      env: { REX_BLOCK: "" },
      drivers: { rex: failingDriver },
    });
    expect(await main(["remote", "login", "--import", "box", "gemini"], failRun.ctx)).toBe(1);
    expect(failRun.streams.err()).toContain("EACCES");
  });
});

describe("dropped remote subcommands", () => {
  test("setup, attach, and git-ssh exit 2 as unknown subcommands", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");

    for (const sub of ["setup", "attach", "git-ssh"]) {
      const { ctx, streams } = makeContext({ cwd: root, home });
      const code = await main(["remote", sub], ctx);
      expect(code).toBe(2);
      expect(streams.err()).toContain(`unknown subcommand "${sub}"`);
    }
  });
});

/**
 * @param {string} repoDir
 * @param {string} branch
 */
function localRefExists(repoDir, branch) {
  try {
    git(repoDir, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

describe("remote gc 9-row safety matrix (planGc + apply)", () => {
  /**
   * @param {string} root
   * @param {string} handle
   * @param {{ withOrigin?: boolean }} [opts]
   */
  async function initGcFixture(root, handle, opts = {}) {
    const home = join(root, "home");
    const hostProjects = join(root, "host-projects");
    const hostRepo = join(hostProjects, "demo-repo");
    await mkdir(hostProjects, { recursive: true });

    if (opts.withOrigin) {
      const originDir = join(root, "origin.git");
      await mkdir(originDir, { recursive: true });
      git(originDir, ["init", "--bare", "-b", "main"]);
      git(root, ["clone", originDir, hostRepo]);
      git(hostRepo, ["config", "user.name", "Test User"]);
      git(hostRepo, ["config", "user.email", "test@example.com"]);
      await writeFile(join(hostRepo, "README.md"), "hello\n", "utf8");
      git(hostRepo, ["add", "README.md"]);
      git(hostRepo, ["commit", "-m", "initial"]);
      git(hostRepo, ["push", "-u", "origin", "main"]);
    } else {
      await mkdir(hostRepo, { recursive: true });
      git(hostRepo, ["init", "-b", "main"]);
      git(hostRepo, ["config", "user.name", "Test User"]);
      git(hostRepo, ["config", "user.email", "test@example.com"]);
      await writeFile(join(hostRepo, "README.md"), "hello\n", "utf8");
      git(hostRepo, ["add", "README.md"]);
      git(hostRepo, ["commit", "-m", "initial"]);
    }

    await writeUserConfig(
      home,
      ["hosts:", "  box:", "    os: linux", `    projects: ${hostProjects}`, "    rex: box.rex"].join("\n"),
    );

    const host = { os: /** @type {const} */ ("linux"), projects: hostProjects, rex: "box.rex" };
    const project = "owner/demo";
    const wt = join(root, "remote-wt", handle);

    /**
     * @param {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Io} io
     * @param {string} branch
     */
    const recordOrphan = async (io, branch) => {
      await writeLane(io, {
        handle,
        project,
        host: "box",
        mux: "rex",
        worktree: wt,
        branch,
        base: "main",
        agent: null,
        session: null,
        launch: null,
        epoch: null,
        extraWindows: [],
        mode: "session",
        target: null,
        parentSession: null,
        headless: false,
        homecoming: null,
        createdAt: "2026-01-01T00:00:00.000Z",
      });
    };

    return { home, hostProjects, hostRepo, host, wt, recordOrphan };
  }

  /** @type {Array<{
   *   name: string,
   *   handle: string,
   *   withOrigin?: boolean,
   *   wrapStatusFail?: boolean,
   *   setup: (f: Awaited<ReturnType<typeof initGcFixture>>, io: import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Io) => Promise<{ branch: string }>,
   *   noForce: { action: "remove" | "keep", worktreeExists: boolean, refExists: boolean },
   *   withForce: { action: "remove" | "keep", worktreeExists: boolean, refExists: boolean },
   * }>} */
  const cases = [
    {
      name: "1. clean and merged locally without origin",
      handle: "row-clean",
      setup: async (f, io) => {
        git(f.hostRepo, ["worktree", "add", "-b", "row-clean", f.wt, "main"]);
        git(f.hostRepo, ["branch", "-m", "trunk"]);
        await f.recordOrphan(io, "row-clean");
        return { branch: "row-clean" };
      },
      noForce: { action: "keep", worktreeExists: true, refExists: true },
      withForce: { action: "remove", worktreeExists: false, refExists: false },
    },
    {
      name: "2. modified file",
      handle: "row-modified",
      setup: async (f, io) => {
        git(f.hostRepo, ["worktree", "add", "-b", "row-modified", f.wt, "main"]);
        await f.recordOrphan(io, "row-modified");
        await writeFile(join(f.wt, "README.md"), "modified\n", "utf8");
        return { branch: "row-modified" };
      },
      noForce: { action: "keep", worktreeExists: true, refExists: true },
      withForce: { action: "remove", worktreeExists: false, refExists: false },
    },
    {
      name: "3. untracked file only (with status.showUntrackedFiles=no)",
      handle: "row-untracked",
      setup: async (f, io) => {
        git(f.hostRepo, ["worktree", "add", "-b", "row-untracked", f.wt, "main"]);
        git(f.wt, ["config", "status.showUntrackedFiles", "no"]);
        await f.recordOrphan(io, "row-untracked");
        await writeFile(join(f.wt, "only-untracked.txt"), "new\n", "utf8");
        return { branch: "row-untracked" };
      },
      noForce: { action: "keep", worktreeExists: true, refExists: true },
      withForce: { action: "remove", worktreeExists: false, refExists: false },
    },
    {
      name: "4. detached at the base while the recorded branch has unmerged commits",
      handle: "row-detached-base",
      setup: async (f, io) => {
        git(f.hostRepo, ["worktree", "add", "-b", "row-detached-base", f.wt, "main"]);
        await writeFile(join(f.wt, "work.txt"), "unmerged on recorded branch\n", "utf8");
        git(f.wt, ["add", "work.txt"]);
        git(f.wt, ["commit", "-m", "recorded branch commit"]);
        git(f.wt, ["checkout", "--detach", "main"]);
        await f.recordOrphan(io, "row-detached-base");
        return { branch: "row-detached-base" };
      },
      noForce: { action: "keep", worktreeExists: true, refExists: true },
      withForce: { action: "remove", worktreeExists: false, refExists: false },
    },
    {
      name: "5. detached with unmerged commits",
      handle: "row-detached-unmerged",
      setup: async (f, io) => {
        git(f.hostRepo, ["worktree", "add", "-b", "row-detached-unmerged", f.wt, "main"]);
        git(f.wt, ["checkout", "--detach"]);
        await writeFile(join(f.wt, "det.txt"), "detached commit\n", "utf8");
        git(f.wt, ["add", "det.txt"]);
        git(f.wt, ["commit", "-m", "detached unmerged commit"]);
        await f.recordOrphan(io, "row-detached-unmerged");
        return { branch: "row-detached-unmerged" };
      },
      noForce: { action: "keep", worktreeExists: true, refExists: true },
      withForce: { action: "remove", worktreeExists: false, refExists: false },
    },
    {
      name: "6. merged but ahead of its upstream",
      handle: "row-ahead-upstream",
      withOrigin: true,
      setup: async (f, io) => {
        git(f.hostRepo, ["worktree", "add", "-b", "row-ahead-upstream", f.wt, "main"]);
        await writeFile(join(f.wt, "a.txt"), "first\n", "utf8");
        git(f.wt, ["add", "a.txt"]);
        git(f.wt, ["commit", "-m", "first"]);
        git(f.wt, ["push", "-u", "origin", "row-ahead-upstream"]);
        await writeFile(join(f.wt, "b.txt"), "second\n", "utf8");
        git(f.wt, ["add", "b.txt"]);
        git(f.wt, ["commit", "-m", "second ahead of upstream"]);
        git(f.hostRepo, ["merge", "--ff-only", "row-ahead-upstream"]);
        await f.recordOrphan(io, "row-ahead-upstream");
        return { branch: "row-ahead-upstream" };
      },
      noForce: { action: "keep", worktreeExists: true, refExists: true },
      withForce: { action: "remove", worktreeExists: false, refExists: false },
    },
    {
      name: "7. pushed with no upstream set",
      handle: "row-pushed-no-u",
      withOrigin: true,
      setup: async (f, io) => {
        git(f.hostRepo, ["worktree", "add", "-b", "row-pushed-no-u", f.wt, "main"]);
        await writeFile(join(f.wt, "p.txt"), "pushed\n", "utf8");
        git(f.wt, ["add", "p.txt"]);
        git(f.wt, ["commit", "-m", "pushed without upstream"]);
        git(f.wt, ["push", "origin", "row-pushed-no-u"]);
        await f.recordOrphan(io, "row-pushed-no-u");
        return { branch: "row-pushed-no-u" };
      },
      noForce: { action: "keep", worktreeExists: true, refExists: true },
      withForce: { action: "remove", worktreeExists: false, refExists: false },
    },
    {
      name: "8. status command fails",
      handle: "row-status-fail",
      wrapStatusFail: true,
      setup: async (f, io) => {
        git(f.hostRepo, ["worktree", "add", "-b", "row-status-fail", f.wt, "main"]);
        await f.recordOrphan(io, "row-status-fail");
        return { branch: "row-status-fail" };
      },
      noForce: { action: "keep", worktreeExists: true, refExists: true },
      withForce: { action: "remove", worktreeExists: false, refExists: false },
    },
    {
      name: "9. recorded branch missing",
      handle: "row-branch-missing",
      withOrigin: true,
      setup: async (f, io) => {
        git(f.hostRepo, ["worktree", "add", "--detach", f.wt, "main"]);
        await f.recordOrphan(io, "missing-recorded-branch");
        return { branch: "missing-recorded-branch" };
      },
      noForce: { action: "remove", worktreeExists: false, refExists: false },
      withForce: { action: "remove", worktreeExists: false, refExists: false },
    },
  ];

  test("remote gc keeps an orphan when the origin URL lookup throws", async () => {
    const root = await makeTempDir("lane-gc-lookup-");
    const f = await initGcFixture(root, "orphan", { withOrigin: true });
    git(f.hostRepo, ["worktree", "add", "-b", "orphan", f.wt, "main"]);
    git(f.wt, ["commit", "--allow-empty", "-m", "orphan work"]);
    const tip = git(f.wt, ["rev-parse", "HEAD"]).trim();
    git(f.hostRepo, ["update-ref", "refs/remotes/origin/main", tip]);
    const driver = createTestDriver({ id: "rex" });
    const exec = driver.exec.bind(driver);
    let failOn = "remote.origin.url";
    driver.exec = async (host, argv, opts) => {
      if (argv.includes(failOn)) {
        failOn = "";
        throw new Error("transport failed");
      }
      return exec(host, argv, opts);
    };
    const run = makeContext({ cwd: root, home: f.home, drivers: { rex: driver } });
    const io = await run.ctx.ioFor("box", "rex");
    await f.recordOrphan(io, "orphan");
    const plan = await planGc(run.ctx, "box", f.host, io);
    expect(plan.orphans[0]?.action).toBe("keep");
    failOn = "ls-remote";
    const afterDiscoveryError = await planGc(run.ctx, "box", f.host, io);
    expect(afterDiscoveryError.orphans[0]?.action).toBe("keep");
    expect(git(f.wt, ["rev-parse", "HEAD"]).trim()).toBe(tip);
  });

  for (const phase of ["planning", "collection"]) {
    test(`remote gc keeps the orphan when branch lookup fails during ${phase}`, async () => {
      const root = await makeTempDir("lane-gc-lookup-");
      const f = await initGcFixture(root, "orphan", { withOrigin: true });
      git(f.hostRepo, ["worktree", "add", "--detach", f.wt, "main"]);
      const driver = createTestDriver({ id: "rex" });
      const run = makeContext({ cwd: root, home: f.home, drivers: { rex: driver } });
      await f.recordOrphan(await run.ctx.ioFor("box", "rex"), "missing");
      const exec = driver.exec.bind(driver);
      let lookups = 0;
      driver.exec = (host, argv, opts) => {
        if (argv.includes("refs/heads/missing") && (argv.includes("show-ref") || argv.includes("for-each-ref"))) {
          if (++lookups === (phase === "planning" ? 1 : 2)) {
            return Promise.resolve({ code: 1, stdout: "", stderr: "" });
          }
        }
        return exec(host, argv, opts);
      };

      run.ctx.stdin = fakeTtyStdin("y\n");
      expect(await main(["remote", "gc", "box"], run.ctx)).toBe(0);
      expect(existsSync(f.wt)).toBe(true);
      expect(run.streams.out()).toContain("failed to check branch 'missing'");
    });
  }

  for (const row of cases) {
    test(row.name, async () => {
      for (const force of [false, true]) {
        const root = await makeTempDir("lane-gc-row-");
        const f = await initGcFixture(root, row.handle, { withOrigin: row.withOrigin });

        const driver = createTestDriver({ id: "rex" });
        if (row.wrapStatusFail) {
          const origExec = driver.exec.bind(driver);
          driver.exec = async (host, argv, opts) => {
            if (argv[0] === "git" && argv.includes("status")) {
              return { code: 128, stdout: "", stderr: "fatal: index locked" };
            }
            return origExec(host, argv, opts);
          };
        }

        const run = makeContext({ cwd: root, home: f.home, drivers: { rex: driver } });
        const io = await run.ctx.ioFor("box", "rex");
        const { branch } = await row.setup(f, io);

        const plan = await planGc(run.ctx, "box", f.host, io, { force });
        expect(plan.orphans.length).toBe(1);
        const entry = plan.orphans[0];
        const expected = force ? row.withForce : row.noForce;
        expect(entry.action).toBe(expected.action);
        if (expected.action === "keep") {
          expect(entry.reasons.length).toBeGreaterThan(0);
        } else {
          expect(entry.reasons).toEqual([]);
        }

        if (!force) {
          /** @type {any} */ (run.ctx).stdin = fakeTtyStdin("y\n");
        }
        const argv = force ? ["remote", "gc", "--force", "box"] : ["remote", "gc", "box"];
        expect(await main(argv, run.ctx)).toBe(0);
        expect(existsSync(f.wt)).toBe(expected.worktreeExists);
        expect(localRefExists(f.hostRepo, branch)).toBe(expected.refExists);
      }
    });
  }
});

describe("round 3 targeted fixes", () => {
  test("remote gc closes extraWindows on item.lane.mux when session is null", async () => {
    const root = await makeTempDir("lane-gc-extra-");
    const home = join(root, "home");
    const hostProjects = join(root, "host-projects");
    const hostRepo = join(hostProjects, "demo-repo");
    await mkdir(hostRepo, { recursive: true });
    git(hostRepo, ["init", "-b", "main"]);
    git(hostRepo, ["config", "user.name", "Test User"]);
    git(hostRepo, ["config", "user.email", "test@example.com"]);
    await writeFile(join(hostRepo, "README.md"), "hello\n", "utf8");
    git(hostRepo, ["add", "README.md"]);
    git(hostRepo, ["commit", "-m", "initial"]);

    await writeUserConfig(
      home,
      [
        "hosts:",
        "  box:",
        "    os: linux",
        `    projects: ${hostProjects}`,
        "    rex: box.rex",
        "    tuios: box.tuios",
      ].join("\n"),
    );

    const rexDriver = createTestDriver({ id: "rex" });
    const tuiosDriver = createTestDriver({ id: "tuios" });
    const run = makeContext({
      cwd: root,
      home,
      drivers: { rex: rexDriver, tuios: tuiosDriver },
    });
    const hostIo = await run.ctx.ioFor("box", "rex");
    const wt = join(root, "remote-wt", "extra-win-lane");
    git(hostRepo, ["worktree", "add", "-b", "extra-win-lane", wt, "main"]);
    await writeLane(hostIo, {
      handle: "extra-win-lane",
      project: "owner/demo",
      host: "box",
      mux: "tuios",
      worktree: wt,
      branch: "extra-win-lane",
      base: "main",
      agent: null,
      session: null,
      launch: null,
      epoch: null,
      extraWindows: ["win-extra"],
      mode: "session",
      target: null,
      parentSession: null,
      headless: false,
      homecoming: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    expect(await main(["remote", "gc", "--force", "box"], run.ctx)).toBe(0);
    expect(existsSync(wt)).toBe(false);
    expect(tuiosDriver.calls.close.some((call) => call.session === "win-extra")).toBe(true);
    expect(rexDriver.calls.close.some((call) => call.session === "win-extra")).toBe(false);
  });

  test("remote gc preserves an unrelated forgotten pointer for a reused handle at a different existing worktree path", async () => {
    const root = await makeTempDir("lane-gc-reused-");
    const home = join(root, "home");
    const hostProjects = join(root, "host-projects");
    const hostRepo = join(hostProjects, "demo-repo");
    await mkdir(hostRepo, { recursive: true });
    git(hostRepo, ["init", "-b", "main"]);
    git(hostRepo, ["config", "user.name", "Test User"]);
    git(hostRepo, ["config", "user.email", "test@example.com"]);
    await writeFile(join(hostRepo, "README.md"), "hello\n", "utf8");
    git(hostRepo, ["add", "README.md"]);
    git(hostRepo, ["commit", "-m", "initial"]);

    await writeUserConfig(
      home,
      ["hosts:", "  box:", "    os: linux", `    projects: ${hostProjects}`, "    rex: box.rex"].join("\n"),
    );

    const run = makeContext({ cwd: root, home });
    const hostIo = await run.ctx.ioFor("box", "rex");
    const orphanWt = join(root, "remote-wt", "reused-old");
    const otherLivingWt = join(root, "remote-wt", "reused-living");
    await mkdir(otherLivingWt, { recursive: true });
    git(hostRepo, ["worktree", "add", "-b", "reused-old", orphanWt, "main"]);

    await writeLane(hostIo, {
      handle: "reused-handle",
      project: "owner/demo",
      host: "box",
      mux: "rex",
      worktree: orphanWt,
      branch: "reused-old",
      base: "main",
      agent: null,
      session: null,
      launch: null,
      epoch: null,
      extraWindows: [],
      mode: "session",
      target: null,
      parentSession: null,
      headless: false,
      homecoming: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    await forgetPointer(run.ctx, {
      handle: "reused-handle",
      project: "owner/demo",
      host: "box",
      mux: "rex",
      worktree: otherLivingWt,
    });

    expect(await main(["remote", "gc", "--force", "box"], run.ctx)).toBe(0);
    expect(existsSync(orphanWt)).toBe(false);
    expect(existsSync(otherLivingWt)).toBe(true);
    const pointers = await listPointers(run.ctx);
    const preserved = pointers.find(
      (p) => p.project === "owner/demo" && p.handle === "reused-handle" && p.host === "box",
    );
    expect(preserved).toBeDefined();
    expect(preserved?.forgotten).toBe(true);
    expect(normalizeGitPath(preserved?.worktree ?? "")).toBe(normalizeGitPath(otherLivingWt));
  });

  test("remote login --import gemini fails on EISDIR/EACCES settings.json and warns without clobbering dangling symlink", async () => {
    const root = await makeTempDir("lane-gemini-fs-");
    const home = join(root, "home");
    const remoteHome = join(root, "remote-home");
    await mkdir(join(home, ".gemini"), { recursive: true });
    await writeFile(join(home, ".gemini", "oauth_creds.json"), '{"g":1}\n', "utf8");
    await mkdir(join(remoteHome, ".gemini"), { recursive: true });

    await writeUserConfig(
      home,
      ["hosts:", "  box:", "    os: linux", `    projects: ${join(root, "projects")}`, "    rex: box.rex"].join("\n"),
    );

    const driver = createTestDriver({ id: "rex" });
    const origExec = driver.exec.bind(driver);
    driver.exec = async (host, argv, opts) => {
      if (argv[0] === "node" && argv[1] === "-e" && argv[2]?.includes("os').homedir()")) {
        return { code: 0, stdout: remoteHome, stderr: "" };
      }
      return origExec(host, argv, opts);
    };

    const settingsPath = join(remoteHome, ".gemini", "settings.json");

    await mkdir(settingsPath, { recursive: true });
    const dirRun = makeContext({ cwd: root, home, env: { REX_BLOCK: "" }, drivers: { rex: driver } });
    expect(await main(["remote", "login", "--import", "box", "gemini"], dirRun.ctx)).toBe(1);
    expect(dirRun.streams.err()).not.toContain("could not be parsed as JSON");
    await rm(settingsPath, { recursive: true, force: true });

    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      await writeFile(settingsPath, '{"theme":"dark"}\n', "utf8");
      await chmod(settingsPath, 0o000);
      try {
        const eaccesRun = makeContext({
          cwd: root,
          home,
          env: { REX_BLOCK: "" },
          drivers: { rex: driver },
        });
        expect(await main(["remote", "login", "--import", "box", "gemini"], eaccesRun.ctx)).toBe(1);
        expect(eaccesRun.streams.err()).not.toContain("could not be parsed as JSON");
      } finally {
        await chmod(settingsPath, 0o600);
        await rm(settingsPath, { force: true });
      }
    }

    const missingTarget = join(remoteHome, "does-not-exist-settings.json");
    await symlink(missingTarget, settingsPath);
    const linkRun = makeContext({ cwd: root, home, env: { REX_BLOCK: "" }, drivers: { rex: driver } });
    expect(await main(["remote", "login", "--import", "box", "gemini"], linkRun.ctx)).toBe(0);
    expect(linkRun.streams.err()).toContain("dangling symlink");
    const lst = await lstat(settingsPath);
    expect(lst.isSymbolicLink()).toBe(true);
    expect(existsSync(missingTarget)).toBe(false);
  });

  test("remote gc evaluates orphan safety against refs/remotes/origin/<base> after fetch, not stale local clone HEAD", async () => {
    const root = await makeTempDir("lane-remote-gc-origin-base-");
    const home = join(root, "home");
    const projects = join(root, "projects");
    const bareOrigin = join(root, "origin.git");
    const localRepo = join(root, "local-app");
    const hostRepo = join(projects, "app");

    await mkdir(bareOrigin, { recursive: true });
    git(bareOrigin, ["init", "--bare", "-b", "main"]);
    await mkdir(localRepo, { recursive: true });
    git(localRepo, ["init", "-b", "main"]);
    git(localRepo, ["config", "user.email", "test@example.com"]);
    git(localRepo, ["config", "user.name", "Test"]);
    await writeFile(join(localRepo, "init.txt"), "init\n", "utf8");
    git(localRepo, ["add", "init.txt"]);
    git(localRepo, ["commit", "-m", "initial"]);
    git(localRepo, ["remote", "add", "origin", bareOrigin]);
    git(localRepo, ["push", "-u", "origin", "main"]);

    await mkdir(projects, { recursive: true });
    git(projects, ["clone", bareOrigin, "app"]);
    git(hostRepo, ["config", "user.email", "test@example.com"]);
    git(hostRepo, ["config", "user.name", "Test"]);

    await writeFile(join(localRepo, "upstream.txt"), "advance origin\n", "utf8");
    git(localRepo, ["add", "upstream.txt"]);
    git(localRepo, ["commit", "-m", "advance origin main"]);
    git(localRepo, ["push", "origin", "main"]);

    git(hostRepo, ["fetch", "origin", "refs/heads/main:refs/remotes/origin/main"]);

    const cleanWt = join(projects, "app__worktrees", "orphan-origin-clean");
    git(hostRepo, ["worktree", "add", "-q", "-b", "orphan-origin-clean", cleanWt, "refs/remotes/origin/main"]);

    const aheadWt = join(projects, "app__worktrees", "orphan-origin-ahead");
    git(hostRepo, ["worktree", "add", "-q", "-b", "orphan-origin-ahead", aheadWt, "refs/remotes/origin/main"]);
    await writeFile(join(aheadWt, "ahead.txt"), "ahead\n", "utf8");
    git(aheadWt, ["add", "ahead.txt"]);
    git(aheadWt, ["commit", "-m", "orphan unmerged"]);

    await writeUserConfig(
      home,
      ["hosts:", "  box:", "    os: linux", `    projects: ${projects}`, "    rex: box.rex"].join("\n"),
    );

    const driver = createTestDriver({ id: "rex" });
    const run = makeContext({ cwd: localRepo, home, env: { REX_BLOCK: "" }, drivers: { rex: driver } });
    const io = await run.ctx.ioFor("box", "rex");

    await writeLane(io, {
      version: 1,
      handle: "orphan-origin-clean",
      project: "app",
      host: "box",
      mux: "rex",
      worktree: cleanWt,
      branch: "orphan-origin-clean",
      base: "main",
      session: null,
      parentSession: null,
      mode: "session",
      createdAt: "2026-04-01T00:00:00Z",
      agent: null,
      launch: null,
      homecoming: null,
    });
    await writeLane(io, {
      version: 1,
      handle: "orphan-origin-ahead",
      project: "app",
      host: "box",
      mux: "rex",
      worktree: aheadWt,
      branch: "orphan-origin-ahead",
      base: "main",
      session: null,
      parentSession: null,
      mode: "session",
      createdAt: "2026-04-01T00:00:00Z",
      agent: null,
      launch: null,
      homecoming: null,
    });

    const host = { os: "linux", projects, rex: "box.rex" };
    const plan1 = await planGc(run.ctx, "box", host, io);
    const cleanEntry = plan1.orphans.find((o) => o.lane.handle === "orphan-origin-clean");
    const aheadEntry = plan1.orphans.find((o) => o.lane.handle === "orphan-origin-ahead");
    expect(cleanEntry?.action).toBe("remove");
    expect(cleanEntry?.reasons).toEqual([]);
    expect(aheadEntry?.action).toBe("keep");

    const aheadSha = git(aheadWt, ["rev-parse", "HEAD"]).trim();
    git(localRepo, ["fetch", hostRepo, "orphan-origin-ahead"]);
    git(localRepo, ["merge", "--ff-only", aheadSha]);
    git(localRepo, ["push", "origin", "main"]);
    const plan2 = await planGc(run.ctx, "box", host, io);
    const aheadAfterMerge = plan2.orphans.find((o) => o.lane.handle === "orphan-origin-ahead");
    expect(aheadAfterMerge?.action).toBe("remove");
    expect(aheadAfterMerge?.reasons).toEqual([]);

    git(localRepo, ["reset", "--hard", "HEAD~1"]);
    git(localRepo, ["push", "--force", "origin", "main"]);
    const planRewound = await planGc(run.ctx, "box", host, io);
    const rewoundEntry = planRewound.orphans.find((o) => o.lane.handle === "orphan-origin-ahead");
    expect(rewoundEntry?.action).toBe("keep");

    git(hostRepo, ["remote", "set-url", "origin", join(root, "missing-origin.git")]);
    git(hostRepo, [
      "update-ref",
      "refs/remotes/origin/main",
      git(aheadWt, ["rev-parse", "HEAD"]).trim(),
    ]);
    const planOffline = await planGc(run.ctx, "box", host, io);
    const offlineEntry = planOffline.orphans.find((o) => o.lane.handle === "orphan-origin-ahead");
    expect(offlineEntry?.action).toBe("keep");
  });
});
