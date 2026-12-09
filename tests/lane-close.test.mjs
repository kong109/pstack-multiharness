import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { main } from "../plugins/pstack/skills/lane/scripts/lib/cli.mjs";
import { defaultContext } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import {
  projectOf,
  readLane,
  writeLane,
  writePointer,
} from "../plugins/pstack/skills/lane/scripts/lib/lanes.mjs";

const GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Lane Test",
  GIT_AUTHOR_EMAIL: "lane-test@example.com",
  GIT_COMMITTER_NAME: "Lane Test",
  GIT_COMMITTER_EMAIL: "lane-test@example.com",
};

function git(cwd, args) {
  const res = spawnSync("git", args, {
    cwd,
    env: GIT_ENV,
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

async function writeRelFile(root, relPath, content) {
  const full = join(root, relPath);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content, "utf8");
  return full;
}

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "lane-close-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function initRepo(repoDir, files = {}) {
  await mkdir(repoDir, { recursive: true });
  git(repoDir, ["init", "-b", "main"]);
  await writeRelFile(repoDir, "README.md", "hello\n");
  for (const [relPath, content] of Object.entries(files)) {
    await writeRelFile(repoDir, relPath, content);
  }
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-m", "init"]);
  return realpath(repoDir);
}

async function addWorktree(repoDir, wtDir, branch) {
  git(repoDir, ["worktree", "add", "-b", branch, wtDir]);
  return realpath(wtDir);
}

async function makeContext({ cwd, rootDir, driver, driverFor }) {
  const configDir = join(rootDir, ".xdg-config", "lane");
  const stateDir = join(rootDir, ".xdg-state", "lane");
  await mkdir(configDir, { recursive: true });
  await mkdir(stateDir, { recursive: true });

  const buf = { stdout: "", stderr: "" };
  const resolvedDriver = driver ?? createTestDriver();
  const ctx = defaultContext({
    cwd,
    dirs: { config: configDir, state: stateDir },
    driverFor: driverFor ?? (async () => resolvedDriver),
    stdout: {
      write(chunk) {
        buf.stdout += String(chunk);
        return true;
      },
    },
    stderr: {
      write(chunk) {
        buf.stderr += String(chunk);
        return true;
      },
    },
  });

  return { ctx, buf, driver: resolvedDriver };
}

async function runLane(argv, opts) {
  const { ctx, buf, driver } = await makeContext(opts);
  const code = await main(argv, ctx);
  return { code, stdout: buf.stdout, stderr: buf.stderr, driver, ctx };
}

async function openTestWindow(driver, { name, cwd, mode = "window", host = null }) {
  return driver.open(host, {
    name,
    cwd,
    mode,
    focus: false,
    windows: [{ panes: [{ agent: true }] }],
  });
}

async function seedLane(ctx, repo, wt, overrides = {}) {
  const project = overrides.project ?? (await projectOf(ctx.local, repo));
  const lane = {
    handle: "alpha",
    project,
    host: "local",
    mux: "rex",
    worktree: wt,
    branch: "feat-alpha",
    base: "main",
    agent: "claude",
    session: null,
    launch: { at: "2026-12-08T00:00:00.000Z", prompted: false },
    epoch: "test-epoch-1",
    extraWindows: [],
    mode: "window",
    target: null,
    parentSession: null,
    headless: false,
    homecoming: null,
    createdAt: "2026-12-08T00:00:00.000Z",
    ...overrides,
  };
  await writeLane(ctx.local, lane);
  await writePointer(ctx, lane);
  return lane;
}

test("close <name> from outside closes agent window, keeps worktree/branch/files/extraWindows, updates lane.json, and prints confirmation", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "repo"));
    const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "alpha"), "feat-alpha");
    await writeRelFile(wt, "work.txt", "keep-me\n");

    const driver = createTestDriver();
    const agentRef = await openTestWindow(driver, { name: "wr-alpha", cwd: wt });
    const extraRef = await openTestWindow(driver, { name: "wr-alpha-2", cwd: wt });

    const { ctx } = await makeContext({ cwd: repo, rootDir: tmp, driver });
    await seedLane(ctx, repo, wt, {
      handle: "alpha",
      branch: "feat-alpha",
      session: agentRef,
      extraWindows: [extraRef],
    });

    const res = await runLane(["close", "alpha"], { cwd: repo, rootDir: tmp, driver });
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toBe("✓ Closed window 'wr-alpha' (worktree kept)\n");

    expect(await driver.alive(agentRef)).toBe(false);
    expect(await driver.alive(extraRef)).toBe(true);
    expect(driver.calls.close).toEqual([{ session: agentRef }]);

    expect(existsSync(wt)).toBe(true);
    expect(await readFile(join(wt, "work.txt"), "utf8")).toBe("keep-me\n");
    expect(git(repo, ["branch", "--list", "feat-alpha"])).toContain("feat-alpha");

    const updated = await readLane(ctx.local, wt);
    expect(updated?.session).toBeNull();
    expect(updated?.launch).toBeNull();
    expect(updated?.epoch).toBeNull();
    expect(updated?.extraWindows).toEqual([extraRef]);
  });
});

test("close <name> with custom target, window_prefix, and session mode prints session confirmation", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "repo"), {
      ".lane.yaml": "window_prefix: proj-\n",
    });
    const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "beta"), "feat-beta");

    const driver = createTestDriver();
    const sessionRef = await openTestWindow(driver, {
      name: "proj-custom-target",
      cwd: wt,
      mode: "session",
    });

    const { ctx } = await makeContext({ cwd: repo, rootDir: tmp, driver });
    await seedLane(ctx, repo, wt, {
      handle: "beta",
      branch: "feat-beta",
      session: sessionRef,
      mode: "session",
      target: "custom-target",
    });

    const res = await runLane(["close", "beta"], { cwd: repo, rootDir: tmp, driver });
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toBe("✓ Closed session 'proj-custom-target' (worktree kept)\n");
    expect(await driver.alive(sessionRef)).toBe(false);

    const updated = await readLane(ctx.local, wt);
    expect(updated?.session).toBeNull();
    expect(updated?.launch).toBeNull();
    expect(updated?.epoch).toBeNull();
  });
});

test("close <name> resolves a lane by branch name when it differs from handle", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "repo"));
    const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "ticket-42"), "feature/login-flow");

    const driver = createTestDriver();
    const agentRef = await openTestWindow(driver, { name: "wr-ticket-42", cwd: wt });

    const { ctx } = await makeContext({ cwd: repo, rootDir: tmp, driver });
    await seedLane(ctx, repo, wt, {
      handle: "ticket-42",
      branch: "feature/login-flow",
      session: agentRef,
    });

    const res = await runLane(["close", "feature/login-flow"], { cwd: repo, rootDir: tmp, driver });
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toBe("✓ Closed window 'wr-ticket-42' (worktree kept)\n");
    expect(await driver.alive(agentRef)).toBe(false);
  });
});

test("close with no name from inside lane worktree while in lane.session focuses defaultSession in session mode and writes nothing", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "repo"), {
      ".lane.yaml": "default_session: home-session\n",
    });
    const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "gamma"), "feat-gamma");

    const driver = createTestDriver();
    const homeRef = await openTestWindow(driver, {
      name: "home-session",
      cwd: repo,
      mode: "session",
    });
    const sessionRef = await openTestWindow(driver, {
      name: "wr-gamma",
      cwd: wt,
      mode: "session",
    });
    driver.setCurrent(sessionRef);

    const { ctx } = await makeContext({ cwd: wt, rootDir: tmp, driver });
    await seedLane(ctx, repo, wt, {
      handle: "gamma",
      branch: "feat-gamma",
      session: sessionRef,
      mode: "session",
    });

    const res = await runLane(["close"], { cwd: wt, rootDir: tmp, driver });
    expect(res.code).toBe(0);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe("");

    expect(driver.calls.focus).toEqual([{ session: homeRef }]);
    expect(await driver.alive(sessionRef)).toBe(false);
    expect(await driver.alive(homeRef)).toBe(true);

    const updated = await readLane(ctx.local, wt);
    expect(updated?.session).toBeNull();
    expect(updated?.launch).toBeNull();
    expect(updated?.epoch).toBeNull();
  });
});

test("close with no name when caller sits in an extraWindows entry closes only that extra window and keeps lane.session", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "repo"));
    const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "delta"), "feat-delta");

    const driver = createTestDriver();
    const agentRef = await openTestWindow(driver, { name: "wr-delta", cwd: wt });
    const extra1 = await openTestWindow(driver, { name: "wr-delta-2", cwd: wt });
    const extra2 = await openTestWindow(driver, { name: "wr-delta-3", cwd: wt });
    driver.setCurrent(extra1);

    const { ctx } = await makeContext({ cwd: wt, rootDir: tmp, driver });
    const launch = { at: "2026-12-08T01:00:00.000Z", prompted: true };
    await seedLane(ctx, repo, wt, {
      handle: "delta",
      branch: "feat-delta",
      session: agentRef,
      launch,
      epoch: "epoch-keep",
      extraWindows: [extra1, extra2],
    });

    const res = await runLane(["close"], { cwd: wt, rootDir: tmp, driver });
    expect(res.code).toBe(0);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe("");

    expect(await driver.alive(extra1)).toBe(false);
    expect(await driver.alive(agentRef)).toBe(true);
    expect(await driver.alive(extra2)).toBe(true);
    expect(driver.calls.close).toEqual([{ session: extra1 }]);

    const updated = await readLane(ctx.local, wt);
    expect(updated?.session).toBe(agentRef);
    expect(updated?.launch).toEqual(launch);
    expect(updated?.epoch).toBe("epoch-keep");
    expect(updated?.extraWindows).toEqual([extra2]);
  });
});

test("close <name> when caller sits in an extraWindows entry closes primary agent window and prints confirmation", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "repo"));
    const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "epsilon"), "feat-epsilon");

    const driver = createTestDriver();
    const agentRef = await openTestWindow(driver, { name: "wr-epsilon", cwd: wt });
    const extraRef = await openTestWindow(driver, { name: "wr-epsilon-2", cwd: wt });
    driver.setCurrent(extraRef);

    const { ctx } = await makeContext({ cwd: wt, rootDir: tmp, driver });
    await seedLane(ctx, repo, wt, {
      handle: "epsilon",
      branch: "feat-epsilon",
      session: agentRef,
      extraWindows: [extraRef],
    });

    const res = await runLane(["close", "epsilon"], { cwd: wt, rootDir: tmp, driver });
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toBe("✓ Closed window 'wr-epsilon' (worktree kept)\n");

    expect(await driver.alive(agentRef)).toBe(false);
    expect(await driver.alive(extraRef)).toBe(true);
    expect(driver.calls.close).toEqual([{ session: agentRef }]);

    const updated = await readLane(ctx.local, wt);
    expect(updated?.session).toBeNull();
    expect(updated?.launch).toBeNull();
    expect(updated?.epoch).toBeNull();
    expect(updated?.extraWindows).toEqual([extraRef]);
  });
});

test("close with no name from inside lane worktree while outside its windows falls back to lane.session and prints confirmation", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "repo"));
    const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "zeta"), "feat-zeta");

    const driver = createTestDriver();
    const agentRef = await openTestWindow(driver, { name: "wr-zeta", cwd: wt });

    const { ctx } = await makeContext({ cwd: wt, rootDir: tmp, driver });
    await seedLane(ctx, repo, wt, {
      handle: "zeta",
      branch: "feat-zeta",
      session: agentRef,
    });

    const res = await runLane(["close"], { cwd: wt, rootDir: tmp, driver });
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toBe("✓ Closed window 'wr-zeta' (worktree kept)\n");
    expect(await driver.alive(agentRef)).toBe(false);
  });
});

test("close <name> when caller sits in lane.session writes nothing to stdout", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "repo"));
    const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "eta"), "feat-eta");

    const driver = createTestDriver();
    const agentRef = await openTestWindow(driver, { name: "wr-eta", cwd: wt });
    driver.setCurrent(agentRef);

    const { ctx } = await makeContext({ cwd: wt, rootDir: tmp, driver });
    await seedLane(ctx, repo, wt, {
      handle: "eta",
      branch: "feat-eta",
      session: agentRef,
    });

    const res = await runLane(["close", "eta"], { cwd: wt, rootDir: tmp, driver });
    expect(res.code).toBe(0);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe("");
    expect(await driver.alive(agentRef)).toBe(false);
  });
});

test("close refuses headless lane with exit 1 and closes nothing", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "repo"));
    const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "headless-one"), "feat-headless");

    const driver = createTestDriver();
    const { ctx } = await makeContext({ cwd: repo, rootDir: tmp, driver });
    await seedLane(ctx, repo, wt, {
      handle: "headless-one",
      branch: "feat-headless",
      session: null,
      launch: null,
      epoch: null,
      headless: true,
    });

    const res = await runLane(["close", "headless-one"], { cwd: repo, rootDir: tmp, driver });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("Worktree 'headless-one' has no lane-managed multiplexer target");
    expect(driver.calls.close).toHaveLength(0);
  });
});

test("close refuses reachable remote lane with Workrex message and closes nothing", async () => {
  await withTempDir(async (tmp) => {
    const localRepo = await initRepo(join(tmp, "local-repo"));
    const remoteRepo = await initRepo(join(tmp, "remote-projects", "local-repo"));
    const remoteWt = await addWorktree(
      remoteRepo,
      join(tmp, "remote-projects", "local-repo__worktrees", "rem-online"),
      "feat-rem-online",
    );

    await writeRelFile(
      tmp,
      ".xdg-config/lane/config.yaml",
      [
        "hosts:",
        "  builder:",
        "    os: linux",
        `    projects: ${join(tmp, "remote-projects")}`,
        "    rex: builder-rex",
        "",
      ].join("\n"),
    );

    const driver = createTestDriver();
    const remoteSession = await openTestWindow(driver, {
      name: "wr-rem-online",
      cwd: remoteWt,
      host: "builder-rex",
    });

    const { ctx } = await makeContext({ cwd: localRepo, rootDir: tmp, driver });
    const project = await projectOf(ctx.local, localRepo);
    await seedLane(ctx, remoteRepo, remoteWt, {
      handle: "rem-online",
      project,
      host: "builder",
      mux: "rex",
      branch: "feat-rem-online",
      session: remoteSession,
    });

    const res = await runLane(["close", "rem-online"], { cwd: localRepo, rootDir: tmp, driver });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe(
      "Error: Remote workspace 'rem-online' runs in Rex; select another Rex session to leave its agent running, or run `lane remove rem-online` to end it\n",
    );
    expect(driver.calls.close).toHaveLength(0);
    expect(await driver.alive(remoteSession)).toBe(true);
  });
});

test("close refuses unreachable remote pointer with Workrex message for both rex and non-rex muxes", async () => {
  await withTempDir(async (tmp) => {
    const localRepo = await initRepo(join(tmp, "local-repo"));
    await writeRelFile(
      tmp,
      ".xdg-config/lane/config.yaml",
      [
        "hosts:",
        "  offline-box:",
        "    os: linux",
        "    projects: /srv/projects",
        "    rex: offline-rex",
        "    tuios: offline-tuios",
        "",
      ].join("\n"),
    );

    const rexDriver = createTestDriver({ id: "rex", unreachableHosts: ["offline-rex"] });
    const tuiosDriver = createTestDriver({ id: "tuios", unreachableHosts: ["offline-tuios"] });
    const driverFor = async (mux) => (mux === "tuios" ? tuiosDriver : rexDriver);

    const { ctx } = await makeContext({ cwd: localRepo, rootDir: tmp, driverFor });
    const project = await projectOf(ctx.local, localRepo);

    await writePointer(ctx, {
      handle: "rem-offline",
      project,
      host: "offline-box",
      mux: "rex",
      worktree: "/srv/projects/local-repo__worktrees/rem-offline",
      branch: "feat-rem-offline",
    });
    await writePointer(ctx, {
      handle: "rem-tuios",
      project,
      host: "offline-box",
      mux: "tuios",
      worktree: "/srv/projects/local-repo__worktrees/rem-tuios",
      branch: "feat-rem-tuios",
    });

    const rexRes = await runLane(["close", "rem-offline"], {
      cwd: localRepo,
      rootDir: tmp,
      driverFor,
    });
    expect(rexRes.code).toBe(1);
    expect(rexRes.stdout).toBe("");
    expect(rexRes.stderr).toBe(
      "Error: Remote workspace 'rem-offline' runs in Rex; select another Rex session to leave its agent running, or run `lane remove rem-offline` to end it\n",
    );
    expect(rexDriver.calls.close).toHaveLength(0);

    const qualifiedRes = await runLane(["close", `${project}:rem-tuios`], {
      cwd: localRepo,
      rootDir: tmp,
      driverFor,
    });
    expect(qualifiedRes.code).toBe(1);
    expect(qualifiedRes.stdout).toBe("");
    expect(qualifiedRes.stderr).toBe(
      "Error: Remote workspace 'rem-tuios' runs in tuios; select another tuios session to leave its agent running, or run `lane remove rem-tuios` to end it\n",
    );
    expect(tuiosDriver.calls.close).toHaveLength(0);
  });
});

test("close refuses already-closed lane (session: null) and dead session (alive: false) with exit 1", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "repo"));
    const wtNull = await addWorktree(repo, join(tmp, "repo__worktrees", "already-closed"), "feat-closed");
    const wtDead = await addWorktree(repo, join(tmp, "repo__worktrees", "dead-sess"), "feat-dead");

    const driver = createTestDriver();
    const { ctx } = await makeContext({ cwd: repo, rootDir: tmp, driver });

    await seedLane(ctx, repo, wtNull, {
      handle: "already-closed",
      branch: "feat-closed",
      session: null,
      launch: null,
      epoch: null,
      mode: "window",
    });

    await seedLane(ctx, repo, wtDead, {
      handle: "dead-sess",
      branch: "feat-dead",
      session: "test-pane-nonexistent",
      mode: "session",
      target: "dead-target",
    });

    const resNull = await runLane(["close", "already-closed"], { cwd: repo, rootDir: tmp, driver });
    expect(resNull.code).toBe(1);
    expect(resNull.stdout).toBe("");
    expect(resNull.stderr).toBe(
      "Error: No active window found for 'wr-already-closed'. The worktree exists but has no open window.\n",
    );

    const resDead = await runLane(["close", "dead-sess"], { cwd: repo, rootDir: tmp, driver });
    expect(resDead.code).toBe(1);
    expect(resDead.stdout).toBe("");
    expect(resDead.stderr).toBe(
      "Error: No active session found for 'wr-dead-target'. The worktree exists but has no open session.\n",
    );
    expect(driver.calls.close).toHaveLength(0);
  });
});

test("close maps nonexistent, untracked worktree, main worktree, and ambiguous targets to exit 1", async () => {
  await withTempDir(async (tmp) => {
    const repoA = await initRepo(join(tmp, "repo-a"));
    const repoB = await initRepo(join(tmp, "repo-b"));
    const untrackedWt = await addWorktree(repoA, join(tmp, "repo-a__worktrees", "untracked"), "feat-untracked");
    const wtA = await addWorktree(repoA, join(tmp, "repo-a__worktrees", "shared"), "feat-shared-a");
    const wtB = await addWorktree(repoB, join(tmp, "repo-b__worktrees", "shared"), "feat-shared-b");
    const outsideDir = join(tmp, "outside");
    await mkdir(outsideDir, { recursive: true });

    const driver = createTestDriver();
    const refA = await openTestWindow(driver, { name: "wr-shared", cwd: wtA });
    const refB = await openTestWindow(driver, { name: "wr-shared", cwd: wtB });

    const { ctx: ctxA } = await makeContext({ cwd: repoA, rootDir: tmp, driver });
    await seedLane(ctxA, repoA, wtA, { handle: "shared", branch: "feat-shared-a", session: refA });
    const { ctx: ctxB } = await makeContext({ cwd: repoB, rootDir: tmp, driver });
    await seedLane(ctxB, repoB, wtB, { handle: "shared", branch: "feat-shared-b", session: refB });

    const missing = await runLane(["close", "does-not-exist"], { cwd: repoA, rootDir: tmp, driver });
    expect(missing.code).toBe(1);
    expect(missing.stdout).toBe("");
    expect(missing.stderr).toBe(
      "Error: Worktree 'does-not-exist' not found. Use 'lane list' to see available worktrees.\n",
    );

    const untrackedNoArg = await runLane(["close"], { cwd: untrackedWt, rootDir: tmp, driver });
    expect(untrackedNoArg.code).toBe(1);
    expect(untrackedNoArg.stdout).toBe("");
    expect(untrackedNoArg.stderr).toContain("Error:");

    const untrackedByName = await runLane(["close", "untracked"], { cwd: repoA, rootDir: tmp, driver });
    expect(untrackedByName.code).toBe(1);
    expect(untrackedByName.stderr).toBe(
      "Error: Worktree 'untracked' not found. Use 'lane list' to see available worktrees.\n",
    );

    const mainWt = await runLane(["close"], { cwd: repoA, rootDir: tmp, driver });
    expect(mainWt.code).toBe(1);
    expect(mainWt.stdout).toBe("");
    expect(mainWt.stderr).toContain("Error:");

    const ambiguous = await runLane(["close", "shared"], { cwd: outsideDir, rootDir: tmp, driver });
    expect(ambiguous.code).toBe(1);
    expect(ambiguous.stdout).toBe("");
    expect(ambiguous.stderr).toContain("Ambiguous target 'shared'");

    expect(driver.calls.close).toHaveLength(0);
    expect(await driver.alive(refA)).toBe(true);
    expect(await driver.alive(refB)).toBe(true);
  });
});

test("close --help exits 0 and unknown flag or extra positional exits 2", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "repo"));

    const help = await runLane(["close", "--help"], { cwd: repo, rootDir: tmp });
    expect(help.code).toBe(0);
    expect(help.stderr).toBe("");
    expect(help.stdout).toContain("Usage: lane close [name]");
    expect(help.stdout).toContain("Close a worktree's multiplexer session (keeps the worktree and branch)");

    const badFlag = await runLane(["close", "--bogus"], { cwd: repo, rootDir: tmp });
    expect(badFlag.code).toBe(2);
    expect(badFlag.stdout).toBe("");
    expect(badFlag.stderr).toContain("unknown flag");

    const extraPos = await runLane(["close", "one", "two"], { cwd: repo, rootDir: tmp });
    expect(extraPos.code).toBe(2);
    expect(extraPos.stdout).toBe("");
    expect(extraPos.stderr).toContain("unexpected argument");
  });
});

test("close with explicit empty string fails not-found and keeps current session alive", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "repo"));
    const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "active-wt"), "active-wt");
    const driver = createTestDriver();
    const sessionRef = await openTestWindow(driver, { name: "wr-active-wt", cwd: wt });
    driver.setCurrent(sessionRef);

    const { ctx } = await makeContext({ cwd: repo, rootDir: tmp, driver });
    await seedLane(ctx, repo, wt, {
      handle: "active-wt",
      branch: "active-wt",
      session: sessionRef,
    });

    const res = await runLane(["close", ""], { cwd: wt, rootDir: tmp, driver });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("Worktree '' not found. Use 'lane list' to see available worktrees.");
    expect(await driver.alive(sessionRef)).toBe(true);
    expect(driver.calls.close).toHaveLength(0);
  });
});
