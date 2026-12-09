import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../plugins/pstack/skills/lane/scripts/lib/cli.mjs";
import { defaultContext } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { LaneError } from "../plugins/pstack/skills/lane/scripts/lib/errors.mjs";
import { writeLane, writePointer, writeSent } from "../plugins/pstack/skills/lane/scripts/lib/lanes.mjs";

/** @type {string[]} */
const tempRoots = [];

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

/**
 * @param {string} prefix
 * @returns {Promise<string>}
 */
async function makeTempDir(prefix = "lane-wait-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

/**
 * @param {string} repoDir
 */
async function initGitRepo(repoDir) {
  await mkdir(repoDir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "--allow-empty", "-m", "init"], { cwd: repoDir, stdio: "ignore" });
}

/**
 * @param {string} repoDir
 * @param {string} wtPath
 * @param {string} branch
 */
function gitWorktreeAdd(repoDir, wtPath, branch) {
  execFileSync("git", ["worktree", "add", "-b", branch, wtPath], { cwd: repoDir, stdio: "ignore" });
}

/**
 * @param {string} repoDir
 * @param {string} wtPath
 */
function gitWorktreeRemove(repoDir, wtPath) {
  execFileSync("git", ["worktree", "remove", "--force", wtPath], { cwd: repoDir, stdio: "ignore" });
}

/**
 * @param {{
 *   cwd: string,
 *   rootDir: string,
 *   driver: ReturnType<typeof createTestDriver>,
 *   now?: () => Date,
 *   ioFor?: import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Context["ioFor"],
 * }} opts
 */
function makeContext(opts) {
  let stdoutText = "";
  let stderrText = "";
  const ctx = defaultContext({
    cwd: opts.cwd,
    home: opts.rootDir,
    dirs: {
      config: join(opts.rootDir, "config"),
      state: join(opts.rootDir, "state"),
    },
    stdout: {
      write(chunk) {
        stdoutText += chunk;
      },
    },
    stderr: {
      write(chunk) {
        stderrText += chunk;
      },
    },
    now: opts.now ?? (() => new Date()),
    driverFor: async () => opts.driver,
    ioFor: opts.ioFor,
  });
  return {
    ctx,
    getStdout: () => stdoutText,
    getStderr: () => stderrText,
  };
}

/**
 * @param {{
 *   handle: string,
 *   project: string,
 *   host?: string,
 *   worktree: string,
 *   branch: string,
 *   session: string | null,
 *   launch?: { at: string, prompted: boolean } | null,
 * }} opts
 * @returns {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Lane}
 */
function makeLaneRecord(opts) {
  return {
    handle: opts.handle,
    project: opts.project,
    host: opts.host ?? "local",
    mux: "rex",
    worktree: opts.worktree,
    branch: opts.branch,
    base: "main",
    agent: "stub",
    session: opts.session,
    launch: opts.launch ?? null,
    epoch: "test-epoch-1",
    extraWindows: [],
    mode: "window",
    target: null,
    parentSession: null,
    headless: false,
    homecoming: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

/**
 * @param {ReturnType<typeof createTestDriver>} driver
 * @param {string} name
 * @param {string} cwd
 * @param {string | null} [host]
 */
async function openAgentSession(driver, name, cwd, host = null) {
  return driver.open(host, {
    name,
    cwd,
    windows: [{ panes: [{ run: "stub-agent", agent: true }] }],
    mode: "window",
    focus: false,
  });
}

describe("lane wait", () => {
  test("reaches default done, explicit working, explicit waiting, and rejects invalid --status with exit 1", async () => {
    const root = await makeTempDir();
    const repo = join(root, "proj");
    await initGitRepo(repo);

    let clockMs = Date.parse("2026-05-01T12:00:00.000Z");
    const now = () => new Date(clockMs);
    const driver = createTestDriver({ now });

    const wtDone = join(root, "wt-done");
    const wtWork = join(root, "wt-work");
    const wtWait = join(root, "wt-wait");
    gitWorktreeAdd(repo, wtDone, "feat-done");
    gitWorktreeAdd(repo, wtWork, "feat-work");
    gitWorktreeAdd(repo, wtWait, "feat-wait");

    const sDone = await openAgentSession(driver, "wt-done", wtDone);
    const sWork = await openAgentSession(driver, "wt-work", wtWork);
    const sWait = await openAgentSession(driver, "wt-wait", wtWait);
    driver.setStatus(sDone, { state: "done" });
    driver.setStatus(sWork, { state: "working" });
    driver.setStatus(sWait, { state: "blocked" });

    const { ctx } = makeContext({ cwd: repo, rootDir: root, driver, now });
    await writeLane(ctx.local, makeLaneRecord({ handle: "wt-done", project: "proj", worktree: wtDone, branch: "feat-done", session: sDone }));
    await writeLane(ctx.local, makeLaneRecord({ handle: "wt-work", project: "proj", worktree: wtWork, branch: "feat-work", session: sWork }));
    await writeLane(ctx.local, makeLaneRecord({ handle: "wt-wait", project: "proj", worktree: wtWait, branch: "feat-wait", session: sWait }));

    const run1 = makeContext({ cwd: repo, rootDir: root, driver, now });
    expect(await main(["wait", "wt-done", "wt-done"], run1.ctx)).toBe(0);
    expect(run1.getStdout()).toBe("");
    expect(run1.getStderr()).toBe("wt-done: done (0s)\n");

    const run2 = makeContext({ cwd: repo, rootDir: root, driver, now });
    expect(await main(["wait", "--status", "working", "wt-work"], run2.ctx)).toBe(0);
    expect(run2.getStdout()).toBe("");
    expect(run2.getStderr()).toBe("wt-work: working (0s)\n");

    const run3 = makeContext({ cwd: repo, rootDir: root, driver, now });
    expect(await main(["wait", "--status", "waiting", "wt-wait"], run3.ctx)).toBe(0);
    expect(run3.getStdout()).toBe("");
    expect(run3.getStderr()).toBe("wt-wait: waiting (0s)\n");

    const run4 = makeContext({ cwd: repo, rootDir: root, driver, now });
    expect(await main(["wait", "--status", "bogus", "wt-done"], run4.ctx)).toBe(1);
    expect(run4.getStdout()).toBe("");
    expect(run4.getStderr()).toBe("Error: Invalid status 'bogus'. Must be: working, waiting, done\n");
  });

  test("waits for ALL lanes by default, stops querying reached lanes, and returns early with --any", async () => {
    const root = await makeTempDir();
    const repo = join(root, "proj");
    await initGitRepo(repo);

    let clockMs = Date.parse("2026-05-01T12:00:00.000Z");
    const now = () => new Date(clockMs);
    const driver = createTestDriver({ now, statusMany: false });

    const wtA = join(root, "wt-a");
    const wtB = join(root, "wt-b");
    gitWorktreeAdd(repo, wtA, "feat-a");
    gitWorktreeAdd(repo, wtB, "feat-b");

    const sA = await openAgentSession(driver, "wt-a", wtA);
    const sB = await openAgentSession(driver, "wt-b", wtB);
    driver.setStatus(sA, { state: "done" });
    driver.setStatus(sB, { state: "working" });

    const setup = makeContext({ cwd: repo, rootDir: root, driver, now });
    await writeLane(setup.ctx.local, makeLaneRecord({ handle: "wt-a", project: "proj", worktree: wtA, branch: "feat-a", session: sA }));
    await writeLane(setup.ctx.local, makeLaneRecord({ handle: "wt-b", project: "proj", worktree: wtB, branch: "feat-b", session: sB }));

    const runAny = makeContext({ cwd: repo, rootDir: root, driver, now });
    expect(await main(["wait", "--any", "wt-a", "wt-b"], runAny.ctx)).toBe(0);
    expect(runAny.getStderr()).toBe("wt-a: done (0s)\n");

    driver.calls.status.length = 0;
    const runAll = makeContext({ cwd: repo, rootDir: root, driver, now });
    const timer = setTimeout(() => {
      clockMs += 2500;
      driver.setStatus(sB, { state: "done" });
    }, 2200);
    try {
      expect(await main(["wait", "wt-a", "wt-b"], runAll.ctx)).toBe(0);
    } finally {
      clearTimeout(timer);
    }
    expect(runAll.getStderr()).toContain("wt-a: done (0s)\n");
    expect(runAll.getStderr()).toContain("wt-b: done (2s)\n");

    const aCalls = driver.calls.status.filter((c) => c.session === sA).length;
    const bCalls = driver.calls.status.filter((c) => c.session === sB).length;
    expect(aCalls).toBe(1);
    expect(bCalls).toBeGreaterThanOrEqual(2);
  });

  test("exit codes: 1 (timeout, unknown, ambiguous NOT 4), 2 (usage, bad timeout), 3 (exited), 4 (stalled) and --any beats stall", async () => {
    const root = await makeTempDir();
    const repo = join(root, "proj");
    await initGitRepo(repo);

    const baseTime = Date.parse("2026-05-01T12:00:00.000Z");
    let clockMs = baseTime;
    const now = () => new Date(clockMs);
    const driver = createTestDriver({ now });

    const wt1 = join(root, "wt-1");
    const wt2 = join(root, "wt-2");
    gitWorktreeAdd(repo, wt1, "feat-1");
    gitWorktreeAdd(repo, wt2, "feat-2");

    const s1 = await openAgentSession(driver, "wt-1", wt1);
    const s2 = await openAgentSession(driver, "wt-2", wt2);
    driver.setStatus(s1, { state: "working" });
    driver.setStatus(s2, { state: "done" });

    const setup = makeContext({ cwd: repo, rootDir: root, driver, now });
    await writeLane(setup.ctx.local, makeLaneRecord({ handle: "wt-1", project: "proj", worktree: wt1, branch: "feat-1", session: s1 }));
    await writeLane(setup.ctx.local, makeLaneRecord({ handle: "wt-2", project: "proj", worktree: wt2, branch: "feat-2", session: s2 }));

    const runMissingPos = makeContext({ cwd: repo, rootDir: root, driver, now });
    expect(await main(["wait"], runMissingPos.ctx)).toBe(2);

    for (const bad of ["abc", "-1", "1.5", ""]) {
      const runBadTimeout = makeContext({ cwd: repo, rootDir: root, driver, now });
      expect(await main(["wait", `--timeout=${bad}`, "wt-1"], runBadTimeout.ctx)).toBe(2);
    }

    const runUnknown = makeContext({ cwd: repo, rootDir: root, driver, now });
    expect(await main(["wait", "does-not-exist"], runUnknown.ctx)).toBe(1);
    expect(runUnknown.getStderr()).toContain("Error:");

    const repoA = join(root, "repo-a");
    const repoB = join(root, "repo-b");
    await initGitRepo(repoA);
    await initGitRepo(repoB);
    const wtAmbA = join(root, "amb-a");
    const wtAmbB = join(root, "amb-b");
    gitWorktreeAdd(repoA, wtAmbA, "shared");
    gitWorktreeAdd(repoB, wtAmbB, "shared");
    const laneAmbA = makeLaneRecord({ handle: "dup", project: "org/repo-a", worktree: wtAmbA, branch: "shared", session: null });
    const laneAmbB = makeLaneRecord({ handle: "dup", project: "org/repo-b", worktree: wtAmbB, branch: "shared", session: null });
    await writeLane(setup.ctx.local, laneAmbA);
    await writeLane(setup.ctx.local, laneAmbB);
    await writePointer(setup.ctx, laneAmbA);
    await writePointer(setup.ctx, laneAmbB);

    const runAmbig = makeContext({ cwd: repo, rootDir: root, driver, now });
    expect(await main(["wait", "dup"], runAmbig.ctx)).toBe(1);
    expect(runAmbig.getStderr()).toContain("Error: Ambiguous target 'dup'");

    const runTimeout = makeContext({ cwd: repo, rootDir: root, driver, now });
    expect(await main(["wait", "--timeout", "0", "wt-2", "wt-1"], runTimeout.ctx)).toBe(1);
    expect(runTimeout.getStderr()).toContain("wt-2: done (0s)\n");
    expect(runTimeout.getStderr()).toContain("Timeout waiting for: wt-1\n");

    const runExited = makeContext({ cwd: repo, rootDir: root, driver, now });
    const exitTimer = setTimeout(() => {
      driver.exitProgram(s1);
    }, 50);
    try {
      expect(await main(["wait", "wt-1"], runExited.ctx)).toBe(3);
    } finally {
      clearTimeout(exitTimer);
    }
    expect(runExited.getStderr()).toBe("wt-1: agent exited unexpectedly\n");

    const wtStall = join(root, "wt-stall");
    gitWorktreeAdd(repo, wtStall, "feat-stall");
    const sStall = await openAgentSession(driver, "wt-stall", wtStall);
    await writeLane(
      setup.ctx.local,
      makeLaneRecord({
        handle: "wt-stall",
        project: "proj",
        worktree: wtStall,
        branch: "feat-stall",
        session: sStall,
        launch: { at: new Date(baseTime - 35_000).toISOString(), prompted: true },
      }),
    );

    const runStall = makeContext({ cwd: repo, rootDir: root, driver, now });
    expect(await main(["wait", "wt-stall"], runStall.ctx)).toBe(4);
    expect(runStall.getStderr()).toBe(
      "wt-stall: stalled: no status hook 30s after launch. Run `lane capture wt-stall` to see its screen, and answer any prompt with `lane send wt-stall`.\n",
    );

    const runAnyBeatsStall = makeContext({ cwd: repo, rootDir: root, driver, now });
    expect(await main(["wait", "--any", "wt-stall", "wt-2"], runAnyBeatsStall.ctx)).toBe(0);
    expect(runAnyBeatsStall.getStderr()).toBe("wt-2: done (0s)\n");
  });

  test(
    "never refuses session:null or initial status:null and waits until agent appears",
    async () => {
      const root = await makeTempDir();
      const repo = join(root, "proj");
      await initGitRepo(repo);

      let clockMs = Date.parse("2026-05-01T12:00:00.000Z");
      const now = () => new Date(clockMs);
      const driver = createTestDriver({ now });
      const setup = makeContext({ cwd: repo, rootDir: root, driver, now });

      const wtUnattached = join(root, "wt-unattached");
      gitWorktreeAdd(repo, wtUnattached, "feat-unattached");
      await writeLane(
        setup.ctx.local,
        makeLaneRecord({
          handle: "wt-unattached",
          project: "proj",
          worktree: wtUnattached,
          branch: "feat-unattached",
          session: null,
        }),
      );

      const runUnattached = makeContext({ cwd: repo, rootDir: root, driver, now });
      const attachTimer = setTimeout(async () => {
        clockMs += 2000;
        const sNew = await openAgentSession(driver, "wt-unattached", wtUnattached);
        driver.setStatus(sNew, { state: "done" });
        await writeLane(
          setup.ctx.local,
          makeLaneRecord({
            handle: "wt-unattached",
            project: "proj",
            worktree: wtUnattached,
            branch: "feat-unattached",
            session: sNew,
          }),
        );
      }, 300);
      try {
        expect(await main(["wait", "wt-unattached"], runUnattached.ctx)).toBe(0);
      } finally {
        clearTimeout(attachTimer);
      }
      expect(runUnattached.getStderr()).toBe("wt-unattached: done (2s)\n");

      const wtShellFirst = join(root, "wt-shell-first");
      gitWorktreeAdd(repo, wtShellFirst, "feat-shell-first");
      const sShell = await driver.open(null, {
        name: "wt-shell-first",
        cwd: wtShellFirst,
        windows: [{ panes: [{}] }],
        mode: "window",
        focus: false,
      });
      await writeLane(
        setup.ctx.local,
        makeLaneRecord({
          handle: "wt-shell-first",
          project: "proj",
          worktree: wtShellFirst,
          branch: "feat-shell-first",
          session: sShell,
        }),
      );

      const runShellFirst = makeContext({ cwd: repo, rootDir: root, driver, now });
      const startAgentTimer = setTimeout(() => {
        clockMs += 2000;
        driver.setStatus(sShell, { state: "done" });
      }, 300);
      try {
        expect(await main(["wait", "wt-shell-first"], runShellFirst.ctx)).toBe(0);
      } finally {
        clearTimeout(startAgentTimer);
      }
      expect(runShellFirst.getStderr()).toBe("wt-shell-first: done (2s)\n");
    },
    10_000,
  );

  test(
    "counts worktree removal as merged (local), removed (remote), and for unattached lanes",
    async () => {
      const root = await makeTempDir();
      const repo = join(root, "proj");
      await initGitRepo(repo);

      let clockMs = Date.parse("2026-05-01T12:00:00.000Z");
      const now = () => new Date(clockMs);
      const driver = createTestDriver({ now });
      const setup = makeContext({ cwd: repo, rootDir: root, driver, now });

      const wtMerged = join(root, "wt-merged");
      gitWorktreeAdd(repo, wtMerged, "feat-merged");
      const sMerged = await openAgentSession(driver, "wt-merged", wtMerged);
      driver.setStatus(sMerged, { state: "working" });
      await writeLane(
        setup.ctx.local,
        makeLaneRecord({
          handle: "wt-merged",
          project: "proj",
          worktree: wtMerged,
          branch: "feat-merged",
          session: sMerged,
        }),
      );

      const runMerged = makeContext({ cwd: repo, rootDir: root, driver, now });
      const mergeTimer = setTimeout(() => {
        clockMs += 3000;
        gitWorktreeRemove(repo, wtMerged);
        driver.exitProgram(sMerged);
      }, 100);
      try {
        expect(await main(["wait", "wt-merged"], runMerged.ctx)).toBe(0);
      } finally {
        clearTimeout(mergeTimer);
      }
      expect(runMerged.getStderr()).toBe("wt-merged: merged (3s)\n");

      const remoteRepo = join(root, "remote-proj");
      await initGitRepo(remoteRepo);
      const wtRemote = join(root, "wt-remote");
      gitWorktreeAdd(remoteRepo, wtRemote, "feat-remote");
      const sRemote = await openAgentSession(driver, "wt-remote", wtRemote, "box-1");
      driver.setStatus(sRemote, { state: "working" });
      const remoteLane = makeLaneRecord({
        handle: "wt-remote",
        project: "remote-proj",
        host: "box-1",
        worktree: wtRemote,
        branch: "feat-remote",
        session: sRemote,
      });
      await writeLane(setup.ctx.local, remoteLane);
      await writePointer(setup.ctx, remoteLane);

      const runRemote = makeContext({
        cwd: repo,
        rootDir: root,
        driver,
        now,
        ioFor: async () => setup.ctx.local,
      });
      const remoteRmTimer = setTimeout(() => {
        clockMs += 4000;
        gitWorktreeRemove(remoteRepo, wtRemote);
        driver.exitProgram(sRemote);
      }, 100);
      try {
        expect(await main(["wait", "wt-remote"], runRemote.ctx)).toBe(0);
      } finally {
        clearTimeout(remoteRmTimer);
      }
      expect(runRemote.getStderr()).toBe("wt-remote: removed (4s)\n");

      const wtUnattachedRm = join(root, "wt-unattached-rm");
      gitWorktreeAdd(repo, wtUnattachedRm, "feat-unattached-rm");
      await writeLane(
        setup.ctx.local,
        makeLaneRecord({
          handle: "wt-unattached-rm",
          project: "proj",
          worktree: wtUnattachedRm,
          branch: "feat-unattached-rm",
          session: null,
        }),
      );

      const runUnattachedRm = makeContext({ cwd: repo, rootDir: root, driver, now });
      const rmUnattachedTimer = setTimeout(() => {
        clockMs += 2000;
        gitWorktreeRemove(repo, wtUnattachedRm);
      }, 300);
      try {
        expect(await main(["wait", "wt-unattached-rm"], runUnattachedRm.ctx)).toBe(0);
      } finally {
        clearTimeout(rmUnattachedTimer);
      }
      expect(runUnattachedRm.getStderr()).toBe("wt-unattached-rm: merged (2s)\n");
    },
    10_000,
  );

  test("unreachable host during driver poll or inspectPath is not treated as gone and succeeds on recovery", async () => {
    const root = await makeTempDir();
    const repo = join(root, "proj");
    await initGitRepo(repo);

    let clockMs = Date.parse("2026-05-01T12:00:00.000Z");
    const now = () => new Date(clockMs);
    const driver = createTestDriver({ now });
    const setup = makeContext({ cwd: repo, rootDir: root, driver, now });

    const remoteRepo = join(root, "remote-a");
    await initGitRepo(remoteRepo);
    const wtA = join(root, "wt-flaky-driver");
    gitWorktreeAdd(remoteRepo, wtA, "feat-flaky-driver");
    const sA = await openAgentSession(driver, "wt-flaky-driver", wtA, "box-a");
    driver.setStatus(sA, { state: "working" });
    const laneA = makeLaneRecord({
      handle: "wt-flaky-driver",
      project: "remote-a",
      host: "box-a",
      worktree: wtA,
      branch: "feat-flaky-driver",
      session: sA,
    });
    await writeLane(setup.ctx.local, laneA);
    await writePointer(setup.ctx, laneA);

    const runA = makeContext({
      cwd: repo,
      rootDir: root,
      driver,
      now,
      ioFor: async () => setup.ctx.local,
    });

    let firstStatusSeen = false;
    const origStatusMany = driver.statusMany.bind(driver);
    driver.statusMany = async (sessions) => {
      if (!firstStatusSeen) {
        firstStatusSeen = true;
        driver.setUnreachable("box-a", true);
        setTimeout(() => {
          driver.setUnreachable("box-a", false);
          clockMs += 2000;
          driver.setStatus(sA, { state: "done" });
        }, 400);
        throw new LaneError("error", 'host "box-a" is unreachable');
      }
      return origStatusMany(sessions);
    };

    expect(await main(["wait", "wt-flaky-driver"], runA.ctx)).toBe(0);
    expect(runA.getStderr()).toBe("wt-flaky-driver: done (2s)\n");

    const wtB = join(root, "wt-flaky-inspect");
    gitWorktreeAdd(remoteRepo, wtB, "feat-flaky-inspect");
    const sB = await openAgentSession(driver, "wt-flaky-inspect", wtB, "box-b");
    driver.setStatus(sB, { state: "working" });
    const laneB = makeLaneRecord({
      handle: "wt-flaky-inspect",
      project: "remote-a",
      host: "box-b",
      worktree: wtB,
      branch: "feat-flaky-inspect",
      session: sB,
    });
    await writeLane(setup.ctx.local, laneB);
    await writePointer(setup.ctx, laneB);

    let failInspectOnce = true;
    /** @type {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Io} */
    const flakyIo = {
      os: setup.ctx.local.os,
      put: (l, h) => setup.ctx.local.put(l, h),
      read: (p) => setup.ctx.local.read(p),
      shellArgv: (t) => setup.ctx.local.shellArgv(t),
      async exec(argv, execOpts) {
        if (failInspectOnce && argv[0] === "node" && argv[1] === "-e" && argv[4] === wtB) {
          failInspectOnce = false;
          throw new LaneError("error", 'host "box-b" is unreachable');
        }
        return setup.ctx.local.exec(argv, execOpts);
      },
    };

    const runB = makeContext({
      cwd: repo,
      rootDir: root,
      driver,
      now,
      ioFor: async (host) => (host === "box-b" ? flakyIo : setup.ctx.local),
    });

    const t1 = setTimeout(() => {
      driver.exitProgram(sB);
    }, 80);
    const t2 = setTimeout(() => {
      clockMs += 2000;
      driver.setStatus(sB, { state: "done" });
    }, 350);
    try {
      expect(await main(["wait", "wt-flaky-inspect"], runB.ctx)).toBe(0);
    } finally {
      clearTimeout(t1);
      clearTimeout(t2);
    }
    expect(failInspectOnce).toBe(false);
    expect(runB.getStderr()).toBe("wt-flaky-inspect: done (2s)\n");
  });

  test("honors turn fence from sent.json: ignores stale done, admits newer done, and lapses after 120s", async () => {
    const root = await makeTempDir();
    const repo = join(root, "proj");
    await initGitRepo(repo);

    const t0 = Date.parse("2026-05-01T12:00:00.000Z");
    let clockMs = t0 + 10_000;
    const now = () => new Date(clockMs);
    const driver = createTestDriver({ now });
    const setup = makeContext({ cwd: repo, rootDir: root, driver, now });

    const wtFence = join(root, "wt-fence");
    gitWorktreeAdd(repo, wtFence, "feat-fence");
    const sFence = await openAgentSession(driver, "wt-fence", wtFence);
    driver.setStatus(sFence, {
      state: "done",
      changedAt: new Date(t0).toISOString(),
      now: new Date(clockMs).toISOString(),
    });
    await writeLane(
      setup.ctx.local,
      makeLaneRecord({
        handle: "wt-fence",
        project: "proj",
        worktree: wtFence,
        branch: "feat-fence",
        session: sFence,
      }),
    );
    await writeSent(setup.ctx.local, wtFence, {
      at: new Date(t0 + 5_000).toISOString(),
      state: "done",
      changedAt: new Date(t0).toISOString(),
    });

    const runStale = makeContext({ cwd: repo, rootDir: root, driver, now });
    expect(await main(["wait", "--timeout", "0", "wt-fence"], runStale.ctx)).toBe(1);
    expect(runStale.getStderr()).toBe("Timeout waiting for: wt-fence\n");

    driver.setStatus(sFence, {
      state: "done",
      changedAt: new Date(t0 + 12_000).toISOString(),
      now: new Date(t0 + 12_000).toISOString(),
    });
    const runNewer = makeContext({ cwd: repo, rootDir: root, driver, now });
    expect(await main(["wait", "--timeout", "0", "wt-fence"], runNewer.ctx)).toBe(0);
    expect(runNewer.getStderr()).toBe("wt-fence: done (0s)\n");

    driver.setStatus(sFence, {
      state: "done",
      changedAt: new Date(t0).toISOString(),
      now: new Date(t0 + 130_000).toISOString(),
    });
    clockMs = t0 + 5_000 + 120_000;
    const runLapsed = makeContext({ cwd: repo, rootDir: root, driver, now });
    expect(await main(["wait", "--timeout", "0", "wt-fence"], runLapsed.ctx)).toBe(0);
    expect(runLapsed.getStderr()).toBe("wt-fence: done (0s)\n");
  });

  test(
    "15-lane counting-driver pacing and batching (status and statusMany in parallel)",
    async () => {
      const root = await makeTempDir();
      const repo = join(root, "proj");
      await initGitRepo(repo);

      const now = () => new Date();
      const driverSingle = createTestDriver({ now, statusMany: false });
      const driverBatch = createTestDriver({ now, statusMany: true });

      const setup = makeContext({ cwd: repo, rootDir: root, driver: driverSingle, now });

      /** @type {string[]} */
      const laneNames = [];
      /** @type {string[]} */
      const singleSessions = [];
      /** @type {string[]} */
      const batchSessions = [];

      const repoBatch = join(root, "proj-batch");
      await initGitRepo(repoBatch);

      for (let i = 1; i <= 15; i++) {
        const handle = `lane-${i}`;
        laneNames.push(handle);

        const wt1 = join(root, `single-${i}`);
        gitWorktreeAdd(repo, wt1, `branch-${i}`);
        const s1 = await openAgentSession(driverSingle, handle, wt1);
        driverSingle.setStatus(s1, { state: "working" });
        singleSessions.push(s1);
        await writeLane(
          setup.ctx.local,
          makeLaneRecord({ handle, project: "proj", worktree: wt1, branch: `branch-${i}`, session: s1 }),
        );

        const wt2 = join(root, `batch-${i}`);
        gitWorktreeAdd(repoBatch, wt2, `branch-${i}`);
        const s2 = await openAgentSession(driverBatch, handle, wt2);
        driverBatch.setStatus(s2, { state: "working" });
        batchSessions.push(s2);
        await writeLane(
          setup.ctx.local,
          makeLaneRecord({ handle, project: "proj-batch", worktree: wt2, branch: `branch-${i}`, session: s2 }),
        );
      }

      /** @type {Set<string>} */
      const singleBystanders = new Set();
      /** @type {Set<string>} */
      const batchBystanders = new Set();
      for (let b = 1; b <= 3; b++) {
        const bs1 = await openAgentSession(driverSingle, `bystander-${b}`, repo);
        driverSingle.setStatus(bs1, { state: "working" });
        singleBystanders.add(bs1);

        const bs2 = await openAgentSession(driverBatch, `bystander-${b}`, repoBatch);
        driverBatch.setStatus(bs2, { state: "working" });
        batchBystanders.add(bs2);
      }

      /** @type {number[]} */
      const singleCallTimes = [];
      const origSingleStatus = driverSingle.status.bind(driverSingle);
      driverSingle.status = async (session) => {
        singleCallTimes.push(performance.now());
        return origSingleStatus(session);
      };

      /** @type {number[]} */
      const batchCallTimes = [];
      const origBatchStatusMany = driverBatch.statusMany.bind(driverBatch);
      driverBatch.statusMany = async (sessions) => {
        batchCallTimes.push(performance.now());
        return origBatchStatusMany(sessions);
      };

      const runSingle = makeContext({ cwd: repo, rootDir: root, driver: driverSingle, now });
      const runBatch = makeContext({ cwd: repoBatch, rootDir: root, driver: driverBatch, now });

      const [codeSingle, codeBatch] = await Promise.all([
        main(["wait", "--timeout", "10", ...laneNames], runSingle.ctx),
        main(["wait", "--timeout", "10", ...laneNames], runBatch.ctx),
      ]);

      expect(codeSingle).toBe(1);
      expect(codeBatch).toBe(1);

      expect(driverSingle.calls.status.length).toBeGreaterThanOrEqual(15);
      expect(driverSingle.calls.status.length).toBeLessThanOrEqual(90);
      expect(driverSingle.calls.statusMany.length).toBe(0);
      for (const call of driverSingle.calls.status) {
        expect(singleBystanders.has(call.session)).toBe(false);
      }

      /** @type {number[]} */
      const roundStarts = [];
      for (const ts of singleCallTimes) {
        if (roundStarts.length === 0 || ts - roundStarts[roundStarts.length - 1] >= 500) {
          roundStarts.push(ts);
        }
      }
      expect(roundStarts.length).toBeGreaterThanOrEqual(4);
      expect(roundStarts.length).toBeLessThanOrEqual(6);
      for (let i = 1; i < roundStarts.length; i++) {
        expect(roundStarts[i] - roundStarts[i - 1]).toBeGreaterThanOrEqual(2000);
      }

      expect(driverBatch.calls.statusMany.length).toBeGreaterThanOrEqual(4);
      expect(driverBatch.calls.statusMany.length).toBeLessThanOrEqual(6);
      expect(driverBatch.calls.status.length).toBe(0);
      for (const call of driverBatch.calls.statusMany) {
        expect(call.sessions.length).toBe(15);
        for (const s of call.sessions) {
          expect(batchBystanders.has(s)).toBe(false);
        }
      }
      for (let i = 1; i < batchCallTimes.length; i++) {
        expect(batchCallTimes[i] - batchCallTimes[i - 1]).toBeGreaterThanOrEqual(2000);
      }
    },
    20_000,
  );
});
