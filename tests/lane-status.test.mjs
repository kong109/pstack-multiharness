import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../plugins/pstack/skills/lane/scripts/lib/cli.mjs";
import { defaultContext } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { worktreeAdd } from "../plugins/pstack/skills/lane/scripts/lib/git.mjs";
import { writeLane, writePointer } from "../plugins/pstack/skills/lane/scripts/lib/lanes.mjs";

const tempDirs = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix = "lane-status-test-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGitSync(cwd, args) {
  const res = spawnSync("git", args, {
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
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

async function initRepo(dir, { origin = null } = {}) {
  await mkdir(dir, { recursive: true });
  runGitSync(dir, ["init", "-b", "main"]);
  runGitSync(dir, ["config", "user.name", "Test User"]);
  runGitSync(dir, ["config", "user.email", "test@example.com"]);
  await writeFile(join(dir, "README.md"), "hello\n", "utf8");
  runGitSync(dir, ["add", "README.md"]);
  runGitSync(dir, ["commit", "-m", "initial"]);
  if (origin) {
    runGitSync(dir, ["remote", "add", "origin", origin]);
  }
  return dir;
}

function makeHarness({ cwd, stateDir, configDir, driver, drivers, now, ioFor }) {
  let stdout = "";
  let stderr = "";
  const ctx = defaultContext({
    cwd,
    dirs: { state: stateDir, config: configDir },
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
    now: now ?? (() => new Date("2026-01-01T00:10:00.000Z")),
    driverFor: async (mux) => {
      if (drivers && drivers[mux]) return drivers[mux];
      if (driver) return driver;
      throw new Error(`no driver for ${mux}`);
    },
    ...(ioFor ? { ioFor } : {}),
  });

  return {
    ctx,
    readStdout: () => stdout,
    readStderr: () => stderr,
    resetOutput: () => {
      stdout = "";
      stderr = "";
    },
  };
}

function makeLaneRecord(overrides) {
  return {
    handle: "feat-a",
    project: "acme/alpha",
    host: "local",
    mux: "rex",
    worktree: "/tmp/wt",
    branch: "feat-a",
    base: "main",
    agent: "claude",
    session: null,
    launch: null,
    epoch: "test-epoch-1",
    extraWindows: [],
    mode: "window",
    target: null,
    parentSession: null,
    headless: false,
    homecoming: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

async function addLocalLane({ ctx, repoDir, handle, branch = handle, project, driver, sessionOpts, laneOverrides = {} }) {
  const wtDir = join(repoDir, "..", `wt-${handle}`);
  await worktreeAdd(ctx.local, repoDir, { path: wtDir, branch, base: "main", createBranch: true });

  let session = null;
  if (sessionOpts !== null) {
    session = await driver.open(null, {
      name: handle,
      cwd: wtDir,
      windows: [{ panes: [{ run: "agent", agent: true }] }],
      mode: "window",
      focus: false,
      ...(sessionOpts ?? {}),
    });
  }

  const lane = makeLaneRecord({
    handle,
    branch,
    project,
    worktree: wtDir,
    session,
    ...laneOverrides,
  });
  await writeLane(ctx.local, lane);
  await writePointer(ctx, lane);
  return { lane, wtDir, session };
}

describe("lane status", () => {
  test("empty repository prints No active agents and exits 0", async () => {
    const root = await makeTempDir();
    const repo = await initRepo(join(root, "alpha"), { origin: "https://github.com/acme/alpha.git" });
    const driver = createTestDriver();
    const h = makeHarness({
      cwd: repo,
      stateDir: join(root, "state"),
      configDir: join(root, "config"),
      driver,
    });

    const code = await main(["status"], h.ctx);
    expect(code).toBe(0);
    expect(h.readStdout()).toBe("No active agents\n");
    expect(h.readStderr()).toBe("");
  });

  test("rejects --all combined with positional worktrees with exit 2", async () => {
    const root = await makeTempDir();
    const repo = await initRepo(join(root, "alpha"));
    const driver = createTestDriver();
    const h = makeHarness({
      cwd: repo,
      stateDir: join(root, "state"),
      configDir: join(root, "config"),
      driver,
    });

    const code = await main(["status", "--all", "feat-a"], h.ctx);
    expect(code).toBe(2);
    expect(h.readStdout()).toBe("");
    expect(h.readStderr()).toContain("--all");
  });

  test("single-repo scoping hides other projects and --all includes all projects with PROJECT column", async () => {
    const root = await makeTempDir();
    const alphaRepo = await initRepo(join(root, "alpha"), { origin: "https://github.com/acme/alpha.git" });
    const betaRepo = await initRepo(join(root, "beta"), { origin: "https://github.com/acme/beta.git" });

    const fixedNow = new Date("2026-01-01T00:10:00.000Z");
    const driver = createTestDriver({ now: () => fixedNow });
    const stateDir = join(root, "state");
    const configDir = join(root, "config");

    const hAlpha = makeHarness({ cwd: alphaRepo, stateDir, configDir, driver, now: () => fixedNow });
    const hBeta = makeHarness({ cwd: betaRepo, stateDir, configDir, driver, now: () => fixedNow });

    const a = await addLocalLane({
      ctx: hAlpha.ctx,
      repoDir: alphaRepo,
      handle: "feat-a",
      project: "acme/alpha",
      driver,
    });
    const b = await addLocalLane({
      ctx: hBeta.ctx,
      repoDir: betaRepo,
      handle: "feat-b",
      project: "acme/beta",
      driver,
    });

    driver.setStatus(a.session, {
      state: "working",
      changedAt: "2026-01-01T00:08:00.000Z",
      activeAt: "2026-01-01T00:09:30.000Z",
      now: "2026-01-01T00:10:00.000Z",
      title: "Working on alpha",
    });
    driver.setStatus(b.session, {
      state: "done",
      changedAt: "2026-01-01T00:05:00.000Z",
      activeAt: "2026-01-01T00:05:00.000Z",
      now: "2026-01-01T00:10:00.000Z",
      title: "Finished beta",
    });

    const singleCode = await main(["status"], hAlpha.ctx);
    expect(singleCode).toBe(0);
    const singleOut = hAlpha.readStdout();
    expect(singleOut).toMatch(/^WORKTREE\s+STATUS\s+ELAPSED\s+TITLE +\n/);
    expect(singleOut).not.toContain("PROJECT");
    expect(singleOut).not.toContain("SESSION");
    expect(singleOut).toContain("feat-a");
    expect(singleOut).not.toContain("feat-b");

    hAlpha.resetOutput();
    const allCode = await main(["status", "--all"], hAlpha.ctx);
    expect(allCode).toBe(0);
    const allOut = hAlpha.readStdout();
    expect(allOut).toContain("PROJECT");
    expect(allOut).toContain("SESSION");
    expect(allOut).toContain("acme/alpha");
    expect(allOut).toContain("acme/beta");
    expect(allOut).toContain("feat-a");
    expect(allOut).toContain("feat-b");

    const outsideDir = await makeTempDir("lane-outside-");
    const hOutside = makeHarness({ cwd: outsideDir, stateDir, configDir, driver, now: () => fixedNow });
    const outCode = await main(["status", "--json"], hOutside.ctx);
    expect(outCode).toBe(0);
    const parsed = JSON.parse(hOutside.readStdout());
    expect(parsed.scope.repository).toBeNull();
    expect(parsed.agents.map((x) => x.worktree).sort()).toEqual(["feat-a", "feat-b"]);
  });

  test("maps all DriverStates via laneStatus, handles title fallback and elapsed from changedAt vs launch.at", async () => {
    const root = await makeTempDir();
    const repo = await initRepo(join(root, "alpha"), { origin: "https://github.com/acme/alpha.git" });
    const fixedNow = new Date("2026-01-01T00:10:00.000Z");
    const driver = createTestDriver({ now: () => fixedNow });
    const h = makeHarness({
      cwd: repo,
      stateDir: join(root, "state"),
      configDir: join(root, "config"),
      driver,
      now: () => fixedNow,
    });

    const working = await addLocalLane({ ctx: h.ctx, repoDir: repo, handle: "w1", project: "acme/alpha", driver });
    const waiting = await addLocalLane({ ctx: h.ctx, repoDir: repo, handle: "w2", project: "acme/alpha", driver });
    const done = await addLocalLane({ ctx: h.ctx, repoDir: repo, handle: "w3", project: "acme/alpha", driver });
    const errored = await addLocalLane({ ctx: h.ctx, repoDir: repo, handle: "w4", project: "acme/alpha", driver });
    const idle = await addLocalLane({ ctx: h.ctx, repoDir: repo, handle: "w5", project: "acme/alpha", driver });
    const stalled = await addLocalLane({
      ctx: h.ctx,
      repoDir: repo,
      handle: "w6",
      project: "acme/alpha",
      driver,
      laneOverrides: {
        launch: { at: "2026-01-01T00:07:55.000Z", prompted: true },
      },
    });
    await addLocalLane({
      ctx: h.ctx,
      repoDir: repo,
      handle: "no-sess",
      project: "acme/alpha",
      driver,
      sessionOpts: null,
    });
    const exited = await addLocalLane({ ctx: h.ctx, repoDir: repo, handle: "exited", project: "acme/alpha", driver });
    driver.exitProgram(exited.session);

    driver.setStatus(working.session, {
      state: "working",
      changedAt: "2026-01-01T00:09:18.000Z",
      activeAt: "2026-01-01T00:09:50.000Z",
      now: "2026-01-01T00:10:00.000Z",
      title: "Fixing bug",
    });
    driver.setStatus(waiting.session, {
      state: "blocked",
      changedAt: "2026-01-01T00:05:00.000Z",
      activeAt: "2026-01-01T00:06:00.000Z",
      now: "2026-01-01T00:10:00.000Z",
      title: "",
    });
    driver.setStatus(done.session, {
      state: "done",
      changedAt: "2025-12-31T22:05:00.000Z",
      activeAt: "2025-12-31T22:05:00.000Z",
    });
    driver.setStatus(errored.session, {
      state: "error",
      changedAt: "2026-01-01T00:09:00.000Z",
      activeAt: null,
      now: "2026-01-01T00:10:00.000Z",
    });
    driver.setStatus(idle.session, {
      state: "idle",
      changedAt: null,
      activeAt: null,
      now: "2026-01-01T00:10:00.000Z",
    });

    const code = await main(["status", "--json"], h.ctx);
    expect(code).toBe(0);
    const json = JSON.parse(h.readStdout());
    expect(json.context).toEqual({ backend: "rex", instance: "" });
    expect(json.scope.all).toBe(false);
    expect(json.scope.targets).toEqual([]);
    expect(json.target_errors).toEqual([]);
    expect(json.unreachable).toEqual([]);

    const byHandle = new Map(json.agents.map((a) => [a.worktree, a]));
    expect([...byHandle.keys()].sort()).toEqual(["w1", "w2", "w3", "w4", "w5", "w6"]);

    expect(byHandle.get("w1")).toMatchObject({
      status: "working",
      elapsed_secs: 42,
      title: "Fixing bug",
      agent_kind: "claude",
      host: "local",
      mux: "rex",
      session: null,
      window_name: "w1",
      updated_ts: Math.floor(Date.parse("2026-01-01T00:09:50.000Z") / 1000),
    });
    expect("git" in byHandle.get("w1")).toBe(false);

    expect(byHandle.get("w2")).toMatchObject({
      status: "waiting",
      elapsed_secs: 300,
      title: null,
    });
    expect(byHandle.get("w3")).toMatchObject({
      status: "done",
      elapsed_secs: 7500,
      title: null,
    });
    expect(byHandle.get("w4")).toMatchObject({
      status: "done",
      elapsed_secs: 60,
      updated_ts: null,
    });
    expect(byHandle.get("w5")).toMatchObject({
      status: "-",
      elapsed_secs: null,
      title: null,
    });
    expect(byHandle.get("w6")).toMatchObject({
      status: "stalled",
      elapsed_secs: 125,
    });

    expect(driver.calls.statusMany.length).toBe(1);
    expect(driver.calls.status.length).toBe(0);

    h.resetOutput();
    const textCode = await main(["status"], h.ctx);
    expect(textCode).toBe(0);
    const out = h.readStdout();
    expect(out).toMatch(/w1\s+working\s+42s\s+Fixing bug/);
    expect(out).toMatch(/w2\s+waiting\s+5m\s+-/);
    expect(out).toMatch(/w3\s+done\s+2h 5m\s+-/);
    expect(out).toMatch(/w5\s+-\s+-\s+-/);
    expect(out).toMatch(/w6\s+stalled\s+2m\s+-/);
  });

  test("--git reports clean (including untracked-only), staged, unstaged, and unmerged states", async () => {
    const root = await makeTempDir();
    const repo = await initRepo(join(root, "alpha"), { origin: "https://github.com/acme/alpha.git" });
    const fixedNow = new Date("2026-01-01T00:10:00.000Z");
    const driver = createTestDriver({ now: () => fixedNow });
    const h = makeHarness({
      cwd: repo,
      stateDir: join(root, "state"),
      configDir: join(root, "config"),
      driver,
      now: () => fixedNow,
    });

    const cleanLane = await addLocalLane({ ctx: h.ctx, repoDir: repo, handle: "clean-wt", project: "acme/alpha", driver });
    const untrackedLane = await addLocalLane({ ctx: h.ctx, repoDir: repo, handle: "untracked-wt", project: "acme/alpha", driver });
    const stagedLane = await addLocalLane({ ctx: h.ctx, repoDir: repo, handle: "staged-wt", project: "acme/alpha", driver });
    const dirtyLane = await addLocalLane({ ctx: h.ctx, repoDir: repo, handle: "dirty-wt", project: "acme/alpha", driver });

    await writeFile(join(untrackedLane.wtDir, "only-untracked.txt"), "u\n", "utf8");

    await writeFile(join(stagedLane.wtDir, "staged.txt"), "s\n", "utf8");
    runGitSync(stagedLane.wtDir, ["add", "staged.txt"]);

    await writeFile(join(dirtyLane.wtDir, "commit.txt"), "c\n", "utf8");
    runGitSync(dirtyLane.wtDir, ["add", "commit.txt"]);
    runGitSync(dirtyLane.wtDir, ["commit", "-m", "work"]);
    await writeFile(join(dirtyLane.wtDir, "staged2.txt"), "s2\n", "utf8");
    runGitSync(dirtyLane.wtDir, ["add", "staged2.txt"]);
    await writeFile(join(dirtyLane.wtDir, "commit.txt"), "c-modified\n", "utf8");

    for (const lane of [cleanLane, untrackedLane, stagedLane, dirtyLane]) {
      driver.setStatus(lane.session, {
        state: "working",
        changedAt: "2026-01-01T00:09:30.000Z",
        now: "2026-01-01T00:10:00.000Z",
      });
    }

    const code = await main(["status", "--git", "--json"], h.ctx);
    expect(code).toBe(0);
    const json = JSON.parse(h.readStdout());
    const byHandle = new Map(json.agents.map((a) => [a.worktree, a]));

    expect(byHandle.get("clean-wt").git).toEqual({
      has_staged: false,
      has_unstaged: false,
      has_unmerged_commits: false,
    });
    expect(byHandle.get("untracked-wt").git).toEqual({
      has_staged: false,
      has_unstaged: false,
      has_unmerged_commits: false,
    });
    expect(byHandle.get("staged-wt").git).toEqual({
      has_staged: true,
      has_unstaged: false,
      has_unmerged_commits: false,
    });
    expect(byHandle.get("dirty-wt").git).toEqual({
      has_staged: true,
      has_unstaged: true,
      has_unmerged_commits: true,
    });

    h.resetOutput();
    const textCode = await main(["status", "--git"], h.ctx);
    expect(textCode).toBe(0);
    const out = h.readStdout();
    expect(out).toContain("GIT");
    expect(out).toMatch(/clean-wt\s+working\s+30s\s+clean\s+-/);
    expect(out).toMatch(/untracked-wt\s+working\s+30s\s+clean\s+-/);
    expect(out).toMatch(/staged-wt\s+working\s+30s\s+staged\s+-/);
    expect(out).toMatch(/dirty-wt\s+working\s+30s\s+staged,unstaged,unmerged\s+-/);
  });

  test("formats remote @host label, branch suffix, SESSION column, and isolates unreachable hosts", async () => {
    const root = await makeTempDir();
    const repo = await initRepo(join(root, "alpha"), { origin: "https://github.com/acme/alpha.git" });
    const remoteWtA = await initRepo(join(root, "remote-a"), { origin: "https://github.com/acme/alpha.git" });
    const remoteWtB = await initRepo(join(root, "remote-b"), { origin: "https://github.com/acme/alpha.git" });

    const fixedNow = new Date("2026-01-01T00:10:00.000Z");
    const driver = createTestDriver({ now: () => fixedNow });
    const h = makeHarness({
      cwd: repo,
      stateDir: join(root, "state"),
      configDir: join(root, "config"),
      driver,
      now: () => fixedNow,
      ioFor: async (host) => {
        if (host === "local") return h.ctx.local;
        return h.ctx.local;
      },
    });

    const localLane = await addLocalLane({
      ctx: h.ctx,
      repoDir: repo,
      handle: "local-a",
      branch: "feat/local-a",
      project: "acme/alpha",
      driver,
      laneOverrides: { parentSession: "custom-sess" },
    });
    driver.setStatus(localLane.session, {
      state: "working",
      changedAt: "2026-01-01T00:09:00.000Z",
      now: "2026-01-01T00:10:00.000Z",
    });

    const remoteSessA = await driver.open("node-1", {
      name: "rem-a",
      cwd: remoteWtA,
      windows: [{ panes: [{ run: "agent", agent: true }] }],
      mode: "window",
      focus: false,
    });
    const remoteLaneA = makeLaneRecord({
      handle: "rem-a",
      branch: "feat/rem-a",
      project: "acme/alpha",
      host: "node-1",
      worktree: remoteWtA,
      session: remoteSessA,
    });
    await writeLane(h.ctx.local, remoteLaneA);
    await writePointer(h.ctx, remoteLaneA);
    driver.setStatus(remoteSessA, {
      state: "done",
      changedAt: "2026-01-01T00:08:00.000Z",
      now: "2026-01-01T00:10:00.000Z",
      title: "Remote done",
    });

    const remoteSessB = await driver.open("node-2", {
      name: "rem-b",
      cwd: remoteWtB,
      windows: [{ panes: [{ run: "agent", agent: true }] }],
      mode: "window",
      focus: false,
    });
    const remoteLaneB = makeLaneRecord({
      handle: "rem-b",
      branch: "rem-b",
      project: "acme/alpha",
      host: "node-2",
      worktree: remoteWtB,
      session: remoteSessB,
    });
    await writeLane(h.ctx.local, remoteLaneB);
    await writePointer(h.ctx, remoteLaneB);
    driver.setUnreachable("node-2", true);

    const code = await main(["status", "--all"], h.ctx);
    expect(code).toBe(0);
    const out = h.readStdout();
    const err = h.readStderr();
    expect(err).toContain("Unreachable host(s): node-2");
    expect(out).toContain("PROJECT");
    expect(out).toContain("SESSION");
    expect(out).toContain("custom-sess");
    expect(out).toContain("local-a (feat/local-a)");
    expect(out).toContain("rem-a@node-1 (feat/rem-a)");
    expect(out).not.toContain("rem-b");

    h.resetOutput();
    const jsonCode = await main(["status", "--all", "--json"], h.ctx);
    expect(jsonCode).toBe(0);
    const parsed = JSON.parse(h.readStdout());
    expect(parsed.unreachable).toEqual(["node-2"]);
    expect(parsed.agents.map((a) => a.worktree).sort()).toEqual(["local-a", "rem-a"]);
  });

  test("partial target errors print resolved rows and errors, then exit 1", async () => {
    const root = await makeTempDir();
    const repo = await initRepo(join(root, "alpha"), { origin: "https://github.com/acme/alpha.git" });
    const fixedNow = new Date("2026-01-01T00:10:00.000Z");
    const driver = createTestDriver({ now: () => fixedNow });
    const h = makeHarness({
      cwd: repo,
      stateDir: join(root, "state"),
      configDir: join(root, "config"),
      driver,
      now: () => fixedNow,
    });

    const a = await addLocalLane({ ctx: h.ctx, repoDir: repo, handle: "feat-a", project: "acme/alpha", driver });
    driver.setStatus(a.session, {
      state: "working",
      changedAt: "2026-01-01T00:09:50.000Z",
      now: "2026-01-01T00:10:00.000Z",
      title: "Active",
    });

    const code = await main(["status", "feat-a", "missing-lane"], h.ctx);
    expect(code).toBe(1);
    expect(h.readStdout()).toContain("feat-a");
    expect(h.readStdout()).toContain("Active");
    expect(h.readStderr()).toContain("missing-lane:");
    expect(h.readStderr()).toContain("failed to resolve 1 status target(s)");

    h.resetOutput();
    const jsonCode = await main(["status", "--json", "feat-a", "missing-lane"], h.ctx);
    expect(jsonCode).toBe(1);
    const parsed = JSON.parse(h.readStdout());
    expect(parsed.scope.targets).toEqual(["feat-a", "missing-lane"]);
    expect(parsed.agents).toHaveLength(1);
    expect(parsed.agents[0].worktree).toBe("feat-a");
    expect(parsed.target_errors).toHaveLength(1);
    expect(parsed.target_errors[0]).toMatchObject({
      target: "missing-lane",
      code: "target_resolution_failed",
    });
  });

  test("falls back to driver.status when driver.statusMany is absent", async () => {
    const root = await makeTempDir();
    const repo = await initRepo(join(root, "alpha"), { origin: "https://github.com/acme/alpha.git" });
    const fixedNow = new Date("2026-01-01T00:10:00.000Z");
    const driver = createTestDriver({ now: () => fixedNow, statusMany: false });
    const h = makeHarness({
      cwd: repo,
      stateDir: join(root, "state"),
      configDir: join(root, "config"),
      driver,
      now: () => fixedNow,
    });

    const a = await addLocalLane({ ctx: h.ctx, repoDir: repo, handle: "feat-a", project: "acme/alpha", driver });
    driver.setStatus(a.session, {
      state: "done",
      changedAt: "2026-01-01T00:09:40.000Z",
      now: "2026-01-01T00:10:00.000Z",
    });

    const code = await main(["status"], h.ctx);
    expect(code).toBe(0);
    expect(driver.calls.status.length).toBe(1);
    expect(driver.calls.statusMany.length).toBe(0);
    expect(h.readStdout()).toMatch(/feat-a\s+done\s+20s\s+-/);
  });

  test("computes elapsed from host clock for changedAt and controller clock for launch.at", async () => {
    const root = await makeTempDir();
    const repo = await initRepo(join(root, "alpha"), { origin: "https://github.com/acme/alpha.git" });
    const hostNow = new Date("2026-01-01T00:20:00.000Z");
    const controllerNow = new Date("2026-01-01T00:10:00.000Z");
    const driver = createTestDriver({ now: () => hostNow });
    const h = makeHarness({
      cwd: repo,
      stateDir: join(root, "state"),
      configDir: join(root, "config"),
      driver,
      now: () => controllerNow,
    });

    const reported = await addLocalLane({ ctx: h.ctx, repoDir: repo, handle: "rep", project: "acme/alpha", driver });
    await addLocalLane({
      ctx: h.ctx,
      repoDir: repo,
      handle: "launched",
      project: "acme/alpha",
      driver,
      laneOverrides: {
        launch: { at: "2026-01-01T00:09:15.000Z", prompted: true },
      },
    });
    driver.setStatus(reported.session, {
      state: "working",
      changedAt: "2026-01-01T00:19:30.000Z",
    });

    const code = await main(["status", "--json"], h.ctx);
    expect(code).toBe(0);
    const json = JSON.parse(h.readStdout());
    const byHandle = new Map(json.agents.map((a) => [a.worktree, a]));
    expect(byHandle.get("rep").elapsed_secs).toBe(30);
    expect(byHandle.get("launched").elapsed_secs).toBe(45);
    expect(byHandle.get("launched").status).toBe("stalled");
  });

  test("--git omits remote git probes, uses live checked-out branch, and falls back gracefully on deleted branch", async () => {
    const root = await makeTempDir();
    const repo = await initRepo(join(root, "alpha"), { origin: "https://github.com/acme/alpha.git" });
    const remoteWt = await initRepo(join(root, "remote-a"), { origin: "https://github.com/acme/alpha.git" });
    const fixedNow = new Date("2026-01-01T00:10:00.000Z");
    const driver = createTestDriver({ now: () => fixedNow });
    let remoteExecCount = 0;

    const h = makeHarness({
      cwd: repo,
      stateDir: join(root, "state"),
      configDir: join(root, "config"),
      driver,
      now: () => fixedNow,
      ioFor: async (host) => {
        if (host === "local") return h.ctx.local;
        return {
          ...h.ctx.local,
          async exec(argv, opts) {
            if (argv[0] === "git" && argv.includes("status")) remoteExecCount += 1;
            return h.ctx.local.exec(argv, opts);
          },
        };
      },
    });

    const switched = await addLocalLane({
      ctx: h.ctx,
      repoDir: repo,
      handle: "sw",
      branch: "sw-old",
      project: "acme/alpha",
      driver,
    });
    runGitSync(switched.wtDir, ["checkout", "-b", "sw-live"]);
    await writeFile(join(switched.wtDir, "new-commit.txt"), "x\n", "utf8");
    runGitSync(switched.wtDir, ["add", "new-commit.txt"]);
    runGitSync(switched.wtDir, ["commit", "-m", "live branch commit"]);

    const detached = await addLocalLane({
      ctx: h.ctx,
      repoDir: repo,
      handle: "det",
      branch: "det-gone",
      project: "acme/alpha",
      driver,
    });
    runGitSync(detached.wtDir, ["checkout", "--detach"]);
    runGitSync(repo, ["branch", "-D", "det-gone"]);
    await writeFile(join(detached.wtDir, "det-staged.txt"), "d\n", "utf8");
    runGitSync(detached.wtDir, ["add", "det-staged.txt"]);

    const remoteSess = await driver.open("node-1", {
      name: "rem-a",
      cwd: remoteWt,
      windows: [{ panes: [{ run: "agent", agent: true }] }],
      mode: "window",
      focus: false,
    });
    const remoteLane = makeLaneRecord({
      handle: "rem-a",
      branch: "rem-a",
      project: "acme/alpha",
      host: "node-1",
      worktree: remoteWt,
      session: remoteSess,
    });
    await writeLane(h.ctx.local, remoteLane);
    await writePointer(h.ctx, remoteLane);

    for (const s of [switched.session, detached.session, remoteSess]) {
      driver.setStatus(s, {
        state: "working",
        changedAt: "2026-01-01T00:09:30.000Z",
        now: "2026-01-01T00:10:00.000Z",
      });
    }

    const code = await main(["status", "--git", "--json"], h.ctx);
    expect(code).toBe(0);
    expect(remoteExecCount).toBe(0);
    const json = JSON.parse(h.readStdout());
    const byHandle = new Map(json.agents.map((a) => [a.worktree, a]));

    expect(byHandle.get("sw").branch).toBe("sw-live");
    expect(byHandle.get("sw").git).toEqual({
      has_staged: false,
      has_unstaged: false,
      has_unmerged_commits: true,
    });
    expect(byHandle.get("det").branch).toBe("(detached)");
    expect(byHandle.get("det").git).toEqual({
      has_staged: true,
      has_unstaged: false,
      has_unmerged_commits: false,
    });
    expect("git" in byHandle.get("rem-a")).toBe(false);

    h.resetOutput();
    expect(await main(["status", "--git"], h.ctx)).toBe(0);
    const out = h.readStdout();
    expect(out).toMatch(/sw \(sw-live\)\s+working\s+30s\s+unmerged\s+-/);
    expect(out).toMatch(/det \(\(detached\)\)\s+working\s+30s\s+staged\s+-/);
    expect(out).toMatch(/rem-a@node-1\s+working\s+30s\s+-\s+-/);
  });

  test("failed currentBranch probe keeps lane.branch and omits git without failing status", async () => {
    const root = await makeTempDir();
    const repo = await initRepo(join(root, "alpha"), { origin: "https://github.com/acme/alpha.git" });
    const fixedNow = new Date("2026-01-01T00:10:00.000Z");
    const driver = createTestDriver({ now: () => fixedNow });
    const h = makeHarness({
      cwd: repo,
      stateDir: join(root, "state"),
      configDir: join(root, "config"),
      driver,
      now: () => fixedNow,
    });

    const lane = await addLocalLane({
      ctx: h.ctx,
      repoDir: repo,
      handle: "probe-fail",
      branch: "saved-branch",
      project: "acme/alpha",
      driver,
    });
    driver.setStatus(lane.session, {
      state: "working",
      changedAt: "2026-01-01T00:09:30.000Z",
      now: "2026-01-01T00:10:00.000Z",
    });

    const realExec = h.ctx.local.exec.bind(h.ctx.local);
    let isCleanCalled = false;
    h.ctx.local = {
      ...h.ctx.local,
      async exec(argv, opts) {
        if (argv[0] === "git" && argv.includes("branch") && argv.includes("--show-current")) {
          return { code: 128, stdout: "", stderr: "fatal: not a git repository" };
        }
        if (argv[0] === "git" && argv.includes("status") && argv.includes("--porcelain=v1")) {
          isCleanCalled = true;
        }
        return realExec(argv, opts);
      },
    };

    const code = await main(["status", "--git", "--json"], h.ctx);
    expect(code).toBe(0);
    expect(isCleanCalled).toBe(false);
    const json = JSON.parse(h.readStdout());
    expect(json.agents).toHaveLength(1);
    expect(json.agents[0].branch).toBe("saved-branch");
    expect("git" in json.agents[0]).toBe(false);

    h.resetOutput();
    expect(await main(["status", "--git"], h.ctx)).toBe(0);
    expect(h.readStdout()).toMatch(/probe-fail \(saved-branch\)\s+working\s+30s\s+-\s+-/);
  });

  test("table spacing matches tabled blank style and shows SESSION under --all when session is null", async () => {
    const root = await makeTempDir();
    const repo = await initRepo(join(root, "alpha"), { origin: "https://github.com/acme/alpha.git" });
    const fixedNow = new Date("2026-01-01T00:10:00.000Z");
    const driver = createTestDriver({ now: () => fixedNow });
    const h = makeHarness({
      cwd: repo,
      stateDir: join(root, "state"),
      configDir: join(root, "config"),
      driver,
      now: () => fixedNow,
    });

    const lane = await addLocalLane({
      ctx: h.ctx,
      repoDir: repo,
      handle: "b",
      branch: "feature/b",
      project: "acme/alpha",
      driver,
    });
    driver.setStatus(lane.session, {
      state: "done",
      changedAt: "2026-01-01T00:09:40.000Z",
      now: "2026-01-01T00:10:00.000Z",
      title: "Agent title",
    });

    expect(await main(["status"], h.ctx)).toBe(0);
    const lines = h.readStdout().split("\n");
    expect(lines[0]).toBe("WORKTREE       STATUS  ELAPSED  TITLE       ");
    expect(lines[1]).toBe("b (feature/b)  done    20s      Agent title ");

    h.resetOutput();
    expect(await main(["status", "--all"], h.ctx)).toBe(0);
    const allLines = h.readStdout().split("\n");
    expect(allLines[0]).toBe("PROJECT     SESSION  WORKTREE       STATUS  ELAPSED  TITLE       ");
    expect(allLines[1]).toBe("acme/alpha  -        b (feature/b)  done    20s      Agent title ");
  });

  test("named remote target on unreachable host reports host in unreachable and exits 0", async () => {
    const root = await makeTempDir();
    const repo = await initRepo(join(root, "alpha"), { origin: "https://github.com/acme/alpha.git" });
    const remoteWt = await initRepo(join(root, "remote-down"), { origin: "https://github.com/acme/alpha.git" });
    const fixedNow = new Date("2026-01-01T00:10:00.000Z");
    const driver = createTestDriver({ now: () => fixedNow });
    let remoteDown = false;

    const h = makeHarness({
      cwd: repo,
      stateDir: join(root, "state"),
      configDir: join(root, "config"),
      driver,
      now: () => fixedNow,
      ioFor: async (host) => {
        if (host === "local") return h.ctx.local;
        if (remoteDown) throw new Error("host unreachable");
        return h.ctx.local;
      },
    });

    const remoteSess = await driver.open("node-down", {
      name: "rem-down",
      cwd: remoteWt,
      windows: [{ panes: [{ run: "agent", agent: true }] }],
      mode: "window",
      focus: false,
    });
    const remoteLane = makeLaneRecord({
      handle: "rem-down",
      branch: "rem-down",
      project: "acme/alpha",
      host: "node-down",
      worktree: remoteWt,
      session: remoteSess,
    });
    await writeLane(h.ctx.local, remoteLane);
    await writePointer(h.ctx, remoteLane);
    remoteDown = true;

    const code = await main(["status", "--json", "rem-down"], h.ctx);
    expect(code).toBe(0);
    const parsed = JSON.parse(h.readStdout());
    expect(parsed.unreachable).toEqual(["node-down"]);
    expect(parsed.target_errors).toEqual([]);
    expect(parsed.agents).toEqual([]);
  });

  test("unnamed repo-scoped status excludes another local clone with the same origin", async () => {
    const root = await makeTempDir();
    const cloneA = await initRepo(join(root, "clone-a"), { origin: "https://github.com/acme/alpha.git" });
    const cloneB = await initRepo(join(root, "clone-b"), { origin: "https://github.com/acme/alpha.git" });
    const stateDir = join(root, "state");
    const configDir = join(root, "config");
    const fixedNow = new Date("2026-01-01T00:10:00.000Z");
    const driver = createTestDriver({ now: () => fixedNow });

    const hA = makeHarness({ cwd: cloneA, stateDir, configDir, driver, now: () => fixedNow });
    const hB = makeHarness({ cwd: cloneB, stateDir, configDir, driver, now: () => fixedNow });

    const laneA = await addLocalLane({ ctx: hA.ctx, repoDir: cloneA, handle: "in-a", project: "acme/alpha", driver });
    const laneB = await addLocalLane({ ctx: hB.ctx, repoDir: cloneB, handle: "in-b", project: "acme/alpha", driver });
    for (const s of [laneA.session, laneB.session]) {
      driver.setStatus(s, {
        state: "working",
        changedAt: "2026-01-01T00:09:45.000Z",
        now: "2026-01-01T00:10:00.000Z",
      });
    }

    expect(await main(["status", "--json"], hA.ctx)).toBe(0);
    const scoped = JSON.parse(hA.readStdout());
    expect(scoped.agents.map((a) => a.worktree)).toEqual(["in-a"]);

    hA.resetOutput();
    expect(await main(["status", "--all", "--json"], hA.ctx)).toBe(0);
    const all = JSON.parse(hA.readStdout());
    expect(all.agents.map((a) => a.worktree).sort()).toEqual(["in-a", "in-b"]);
  });
});
