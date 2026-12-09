import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { main } from "../plugins/pstack/skills/lane/scripts/lib/cli.mjs";
import { defaultContext } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { worktreeAdd } from "../plugins/pstack/skills/lane/scripts/lib/git.mjs";
import { listPointers, writeLane, writePointer } from "../plugins/pstack/skills/lane/scripts/lib/lanes.mjs";

/** @type {string[]} */
const tempDirs = [];

async function makeTempDir(prefix = "lane-shell-") {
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

/**
 * @param {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Io} io
 * @param {string} dir
 * @param {string[]} args
 */
async function git(io, dir, args) {
  const res = await io.exec(["git", "-C", dir, ...args], {
    env: {
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Test Dev",
      GIT_AUTHOR_EMAIL: "dev@example.com",
      GIT_COMMITTER_NAME: "Test Dev",
      GIT_COMMITTER_EMAIL: "dev@example.com",
    },
  });
  if (res.code !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${res.code}): ${res.stderr}`);
  }
  return res.stdout.trim();
}

/**
 * @param {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Io} io
 * @param {string} repoDir
 * @param {string} [originUrl]
 */
async function initRepo(io, repoDir, originUrl = "https://github.com/example/app.git") {
  await mkdir(repoDir, { recursive: true });
  await git(io, repoDir, ["init", "-b", "main"]);
  await writeFile(join(repoDir, "README.md"), "hello\n", "utf8");
  await git(io, repoDir, ["add", "README.md"]);
  await git(io, repoDir, ["commit", "-m", "init"]);
  await git(io, repoDir, ["remote", "add", "origin", originUrl]);
}

/**
 * @param {Partial<import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Lane>} overrides
 * @returns {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Lane}
 */
function makeLane(overrides) {
  return {
    handle: "feat-remote",
    project: "example/app",
    host: "buildbox",
    mux: "rex",
    worktree: "/tmp/unused",
    branch: "feat-remote",
    base: "main",
    agent: "claude",
    session: "remote-session-1",
    launch: null,
    epoch: "test-epoch-1",
    extraWindows: ["remote-extra-1"],
    mode: "session",
    target: null,
    parentSession: null,
    headless: false,
    homecoming: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

/**
 * @param {{
 *   windowPrefix?: string,
 *   hosts?: Record<string, { os: "macos" | "linux" | "windows", projects: string, rex?: string }>,
 * }} [opts]
 */
async function createFixture(opts = {}) {
  const root = await makeTempDir();
  const localRepo = join(root, "local", "app");
  const remoteRoot = join(root, "remote");
  const remoteRepo = join(remoteRoot, "app");
  const configDir = join(root, "xdg-config", "lane");
  const stateDir = join(root, "xdg-state", "lane");
  await mkdir(configDir, { recursive: true });
  await mkdir(stateDir, { recursive: true });

  const driver = createTestDriver({ id: "rex" });
  const hosts = opts.hosts ?? {
    buildbox: { os: "linux", projects: remoteRoot, rex: "rex-buildbox" },
  };
  const windowPrefix = opts.windowPrefix ?? "lane-";

  let stdout = "";
  let stderr = "";

  const context = defaultContext({
    cwd: localRepo,
    home: root,
    dirs: { config: configDir, state: stateDir },
    stdout: {
      write(chunk) {
        stdout += chunk;
      },
    },
    stderr: {
      write(chunk) {
        stderr += chunk;
      },
    },
    driverFor: async () => driver,
    config: async () =>
      /** @type {any} */ ({
        layout: {
          windowPrefix,
        },
        hosts,
      }),
  });

  await initRepo(context.local, localRepo);
  await initRepo(context.local, remoteRepo);

  const remoteWorktree = join(remoteRoot, "app__worktrees", "feat-remote");
  await worktreeAdd(context.local, remoteRepo, {
    path: remoteWorktree,
    branch: "feat-remote",
    base: "main",
  });
  const remoteLane = makeLane({
    handle: "feat-remote",
    worktree: remoteWorktree,
    branch: "feat-remote",
  });
  await writeLane(context.local, remoteLane);
  await writePointer(context, remoteLane);

  const runCli = async (/** @type {string[]} */ argv) => {
    stdout = "";
    stderr = "";
    const code = await main(argv, context);
    return { code, stdout, stderr };
  };

  return {
    root,
    localRepo,
    remoteRoot,
    remoteRepo,
    remoteWorktree,
    remoteLane,
    driver,
    context,
    runCli,
  };
}

describe("lane shell", () => {
  test("opens a plain focused shell session in a remote lane's worktree", async () => {
    const { driver, remoteLane, runCli } = await createFixture({ windowPrefix: "w-" });

    const res = await runCli(["shell", "feat-remote"]);

    expect(res.code).toBe(0);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe("");
    expect(driver.calls.open).toHaveLength(1);

    const openCall = driver.calls.open[0];
    expect(openCall.host).toBe("rex-buildbox");
    expect(openCall.opts).toEqual({
      name: "w-feat-remote-shell",
      cwd: remoteLane.worktree,
      windows: [{ panes: [{}] }],
      mode: "session",
      focus: true,
    });
    const pane = openCall.opts.windows[0].panes[0];
    expect("run" in pane).toBe(false);
    expect("argv" in pane).toBe(false);
    expect(driver.readFocus("rex-buildbox")).not.toBeNull();
  });

  test("uses lane.target when naming the shell session", async () => {
    const { driver, remoteWorktree, context, runCli } = await createFixture({ windowPrefix: "p-" });
    const targetedLane = makeLane({
      handle: "feat-remote",
      worktree: remoteWorktree,
      branch: "feat-remote",
      target: "custom-name",
    });
    await writeLane(context.local, targetedLane);

    const res = await runCli(["shell", "feat-remote"]);

    expect(res.code).toBe(0);
    expect(driver.calls.open).toHaveLength(1);
    expect(driver.calls.open[0].opts.name).toBe("p-custom-name-shell");
  });

  test("accepts --host as a no-op compatibility flag", async () => {
    const { driver, remoteLane, runCli } = await createFixture({ windowPrefix: "lane-" });

    const res = await runCli(["shell", "--host", "feat-remote"]);

    expect(res.code).toBe(0);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe("");
    expect(driver.calls.open).toHaveLength(1);
    expect(driver.calls.open[0].host).toBe("rex-buildbox");
    expect(driver.calls.open[0].opts).toEqual({
      name: "lane-feat-remote-shell",
      cwd: remoteLane.worktree,
      windows: [{ panes: [{}] }],
      mode: "session",
      focus: true,
    });
    expect(driver.readFocus("rex-buildbox")).not.toBeNull();
  });

  test("refuses a local lane and points to lane path", async () => {
    const { root, localRepo, driver, context, runCli } = await createFixture();
    const localWorktree = join(root, "local", "app__worktrees", "feat-local");
    await worktreeAdd(context.local, localRepo, {
      path: localWorktree,
      branch: "feat-local",
      base: "main",
    });
    const localLane = makeLane({
      handle: "feat-local",
      host: "local",
      worktree: localWorktree,
      branch: "feat-local",
      session: "local-session-1",
      extraWindows: [],
    });
    await writeLane(context.local, localLane);

    const res = await runCli(["shell", "feat-local"]);

    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("'feat-local' is a local worktree");
    expect(res.stderr).toContain('cd "$(lane path feat-local)"');
    expect(driver.calls.open).toHaveLength(0);
  });

  test("refuses an untracked local git worktree and points to lane path", async () => {
    const { root, localRepo, driver, context, runCli } = await createFixture();
    const untrackedWorktree = join(root, "local", "app__worktrees", "untracked-wt");
    await worktreeAdd(context.local, localRepo, {
      path: untrackedWorktree,
      branch: "untracked-wt",
      base: "main",
    });

    const res = await runCli(["shell", "untracked-wt"]);

    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("'untracked-wt' is a local worktree");
    expect(res.stderr).toContain('cd "$(lane path untracked-wt)"');
    expect(driver.calls.open).toHaveLength(0);
  });

  test("refuses when caller is already inside lane.session", async () => {
    const { driver, remoteLane, runCli } = await createFixture();
    driver.setCurrent(remoteLane.session);

    const res = await runCli(["shell", "feat-remote"]);

    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("this pane is already on the server, in the workspace's worktree");
    expect(driver.calls.open).toHaveLength(0);
  });

  test("refuses when caller is already inside one of lane.extraWindows", async () => {
    const { driver, remoteLane, runCli } = await createFixture();
    driver.setCurrent(remoteLane.extraWindows[0]);

    const res = await runCli(["shell", "feat-remote"]);

    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("this pane is already on the server, in the workspace's worktree");
    expect(driver.calls.open).toHaveLength(0);
  });

  test("refuses when caller is inside another lane's session on the same host", async () => {
    const { root, driver, context, runCli } = await createFixture();
    const remoteRepo = join(root, "remote", "app");
    const otherWorktree = join(root, "remote", "app__worktrees", "other-remote");
    await worktreeAdd(context.local, remoteRepo, {
      path: otherWorktree,
      branch: "other-remote",
      base: "main",
    });
    const otherLane = makeLane({
      handle: "other-remote",
      host: "buildbox",
      worktree: otherWorktree,
      branch: "other-remote",
      session: "remote-session-other",
      extraWindows: [],
    });
    await writeLane(context.local, otherLane);
    driver.setCurrent("remote-session-other");

    const res = await runCli(["shell", "feat-remote"]);

    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("this pane is already on the server, in the workspace's worktree");
    expect(driver.calls.open).toHaveLength(0);
  });

  test("never contacts unrelated offline hosts or deletes pointers", async () => {
    const { driver, context, runCli } = await createFixture();
    const deadLane = makeLane({
      handle: "other-proj-lane",
      project: "other/repo",
      host: "deadhost",
      worktree: "/nonexistent/deadhost/worktree",
      branch: "other-proj-lane",
      session: "dead-session-1",
      extraWindows: [],
    });
    await writePointer(context, deadLane);

    const ioForHosts = [];
    const origIoFor = context.ioFor.bind(context);
    context.ioFor = async (host, mux) => {
      ioForHosts.push(host);
      if (host === "deadhost") {
        throw new Error("should never contact deadhost");
      }
      return origIoFor(host, mux);
    };

    const res = await runCli(["shell", "feat-remote"]);

    expect(res.code).toBe(0);
    expect(ioForHosts).not.toContain("deadhost");
    expect(driver.calls.open).toHaveLength(1);
    const pointers = await listPointers(context);
    expect(pointers.some((p) => p.host === "deadhost" && p.handle === "other-proj-lane")).toBe(true);
  });

  test("fails with exit 1 for an unknown workspace name", async () => {
    const { driver, runCli } = await createFixture();

    const res = await runCli(["shell", "ghost-lane"]);

    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("no remote workspace named 'ghost-lane'");
    expect(res.stderr).toContain("`lane list`");
    expect(driver.calls.open).toHaveLength(0);
  });

  test("fails with exit 4 when target is ambiguous across hosts", async () => {
    const root = await makeTempDir("lane-shell-ambig-");
    const remoteRootB = join(root, "remote-b");
    const remoteRepoB = join(remoteRootB, "app");

    const fixture = await createFixture({
      hosts: {
        buildbox: { os: "linux", projects: join(root, "unused"), rex: "rex-buildbox" },
        workerb: { os: "linux", projects: remoteRootB, rex: "rex-workerb" },
      },
    });
    const { driver, context, runCli } = fixture;

    await initRepo(context.local, remoteRepoB);
    const worktreeB = join(remoteRootB, "app__worktrees", "feat-remote");
    await worktreeAdd(context.local, remoteRepoB, {
      path: worktreeB,
      branch: "feat-remote",
      base: "main",
    });
    const secondLane = makeLane({
      handle: "feat-remote",
      host: "workerb",
      worktree: worktreeB,
      branch: "feat-remote",
      session: "remote-session-2",
      extraWindows: [],
    });
    await writeLane(context.local, secondLane);
    await writePointer(context, secondLane);

    const res = await runCli(["shell", "feat-remote"]);

    expect(res.code).toBe(4);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("ambiguous_target");
    expect(driver.calls.open).toHaveLength(0);
  });

  test("fails with exit 1 when the remote host is unreachable", async () => {
    const { driver, runCli } = await createFixture();
    driver.setUnreachable("rex-buildbox", true);

    const res = await runCli(["shell", "feat-remote"]);

    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("Cannot reach");
    expect(driver.calls.open).toHaveLength(0);
  });

  test("fails with exit 2 when <name> is missing or an unknown flag is passed", async () => {
    const { driver, runCli } = await createFixture();

    const missing = await runCli(["shell"]);
    expect(missing.code).toBe(2);
    expect(missing.stdout).toBe("");
    expect(missing.stderr).toContain("missing required argument <name>");

    const badFlag = await runCli(["shell", "--unknown-flag", "feat-remote"]);
    expect(badFlag.code).toBe(2);
    expect(badFlag.stdout).toBe("");
    expect(badFlag.stderr).toContain('unknown flag "--unknown-flag"');
    expect(driver.calls.open).toHaveLength(0);
  });
});
