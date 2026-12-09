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

  const T0_MS = Date.parse("2026-06-01T12:00:00.000Z");

  async function createGitRepo(root) {
    const repo = join(root, "repo");
    await initGitRepo(repo);
    return repo;
  }

  function addGitWorktree(repo, name) {
    const wt = join(repo, "..", "wt", name);
    gitWorktreeAdd(repo, wt, name);
    return wt;
  }

  function openSession(driver, cwd, opts = {}) {
    const pane = opts.atShell ? { agent: true } : { run: "stub-agent", agent: true };
    return driver.open(null, {
      name: "lane-test",
      cwd,
      windows: [{ panes: [pane] }],
      mode: "window",
      focus: false,
    });
  }

  function makeLane(opts) {
    return makeLaneRecord({ project: "repo", ...opts });
  }

  test(
    "preserves seenAgent across sibling merges, paces rapid merges >=2s, and retries failed inspectPath",
    async () => {
      const root = await makeTempDir();
      const repo = await createGitRepo(root);
      let clockMs = T0_MS;
      const now = () => new Date(clockMs);

      const driver1 = createTestDriver({ now, statusMany: true });
      const setup1 = makeContext({ cwd: repo, rootDir: root, driver: driver1, now });

      const wtA = addGitWorktree(repo, "wt-a");
      const wtB = addGitWorktree(repo, "wt-b");
      const sA = await openSession(driver1, wtA);
      const sB = await openSession(driver1, wtB);
      driver1.setStatus(sA, { state: "working", changedAt: new Date(clockMs).toISOString() });
      driver1.setStatus(sB, { state: "working", changedAt: new Date(clockMs).toISOString() });
      await writeLane(setup1.ctx.local, makeLane({ handle: "wt-a", worktree: wtA, branch: "wt-a", session: sA }));
      await writeLane(setup1.ctx.local, makeLane({ handle: "wt-b", worktree: wtB, branch: "wt-b", session: sB }));

      const run1 = makeContext({ cwd: repo, rootDir: root, driver: driver1, now });
      const tmB = setTimeout(() => {
        clockMs += 1000;
        gitWorktreeRemove(repo, wtB);
        driver1.exitProgram(sB);
      }, 100);
      const tmA = setTimeout(() => {
        driver1.exitProgram(sA);
      }, 120);
      try {
        expect(await main(["wait", "--timeout", "5", "wt-a", "wt-b"], run1.ctx)).toBe(3);
      } finally {
        clearTimeout(tmB);
        clearTimeout(tmA);
      }
      expect(run1.getStderr()).toContain("wt-b: merged");
      expect(run1.getStderr()).toContain("wt-a: agent exited unexpectedly");

      const root2 = await makeTempDir();
      const repo2 = await createGitRepo(root2);
      const driver2 = createTestDriver({ now, statusMany: true });
      const setup2 = makeContext({ cwd: repo2, rootDir: root2, driver: driver2, now });
      const batchTimes = [];
      const origBatch = driver2.statusMany.bind(driver2);
      driver2.statusMany = async (sessions) => {
        batchTimes.push(performance.now());
        return origBatch(sessions);
      };

      const names15 = [];
      const mergeEntries = [];
      for (let i = 1; i <= 15; i++) {
        const name = `m-${String(i).padStart(2, "0")}`;
        names15.push(name);
        const wt = addGitWorktree(repo2, name);
        const s = await openSession(driver2, wt);
        driver2.setStatus(s, { state: "working", changedAt: new Date(clockMs).toISOString() });
        await writeLane(setup2.ctx.local, makeLane({ handle: name, worktree: wt, branch: name, session: s }));
        if (i <= 10) mergeEntries.push({ wt, s });
      }

      const mergeTimers = mergeEntries.map((m, idx) =>
        setTimeout(() => {
          gitWorktreeRemove(repo2, m.wt);
          driver2.exitProgram(m.s);
        }, 100 + idx * 100),
      );
      const run2 = makeContext({ cwd: repo2, rootDir: root2, driver: driver2, now });
      try {
        expect(await main(["wait", "--timeout", "5", ...names15], run2.ctx)).toBe(1);
      } finally {
        for (const t of mergeTimers) clearTimeout(t);
      }
      expect(run2.getStderr()).toContain("Timeout waiting for: m-11, m-12, m-13, m-14, m-15");
      expect(batchTimes.length).toBeLessThanOrEqual(4);
      for (let i = 1; i < batchTimes.length; i++) {
        expect(batchTimes[i] - batchTimes[i - 1]).toBeGreaterThanOrEqual(1900);
      }

      const root3 = await makeTempDir();
      const repo3 = await createGitRepo(root3);
      const driver3 = createTestDriver({ now });
      const setup3 = makeContext({ cwd: repo3, rootDir: root3, driver: driver3, now });
      const wtFlaky = addGitWorktree(repo3, "wt-retry-inspect");
      const sFlaky = await openSession(driver3, wtFlaky);
      driver3.setStatus(sFlaky, { state: "working", changedAt: new Date(clockMs).toISOString() });
      await writeLane(
        setup3.ctx.local,
        makeLane({ handle: "wt-retry-inspect", worktree: wtFlaky, branch: "wt-retry-inspect", session: sFlaky }),
      );

      let inspectCalls = 0;
      /** @type {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Io} */
      const retryIo = {
        os: setup3.ctx.local.os,
        put: (l, h) => setup3.ctx.local.put(l, h),
        read: (p) => setup3.ctx.local.read(p),
        shellArgv: (t) => setup3.ctx.local.shellArgv(t),
        async exec(argv, execOpts) {
          if (argv[0] === "node" && argv[1] === "-e" && argv[4] === wtFlaky) {
            inspectCalls++;
            if (inspectCalls === 1) {
              throw new LaneError("error", "transient unreachable");
            }
          }
          return setup3.ctx.local.exec(argv, execOpts);
        },
      };
      const run3 = makeContext({
        cwd: repo3,
        rootDir: root3,
        driver: driver3,
        now,
        ioFor: async () => retryIo,
      });
      const tmExit = setTimeout(() => {
        driver3.exitProgram(sFlaky);
      }, 100);
      try {
        expect(await main(["wait", "--timeout", "5", "wt-retry-inspect"], run3.ctx)).toBe(3);
      } finally {
        clearTimeout(tmExit);
      }
      expect(inspectCalls).toBeGreaterThanOrEqual(2);
      expect(run3.getStderr()).toBe("wt-retry-inspect: agent exited unexpectedly\n");
    },
    20_000,
  );

  test("--any prefers merged/removed lane over exited lane in the same gone pass regardless of CLI order", async () => {
    const root = await makeTempDir();
    const repo = await createGitRepo(root);
    let clockMs = T0_MS;
    const now = () => new Date(clockMs);
    const driver = createTestDriver({ now, statusMany: true });
    driver.watch = undefined;
    const setup = makeContext({ cwd: repo, rootDir: root, driver, now });

    const wtAlpha = addGitWorktree(repo, "alpha");
    const wtBeta = addGitWorktree(repo, "beta");
    const sAlpha = await openSession(driver, wtAlpha);
    const sBeta = await openSession(driver, wtBeta);
    driver.setStatus(sAlpha, { state: "working", changedAt: new Date(clockMs).toISOString() });
    driver.setStatus(sBeta, { state: "working", changedAt: new Date(clockMs).toISOString() });
    await writeLane(setup.ctx.local, makeLane({ handle: "alpha", worktree: wtAlpha, branch: "alpha", session: sAlpha }));
    await writeLane(setup.ctx.local, makeLane({ handle: "beta", worktree: wtBeta, branch: "beta", session: sBeta }));

    const run = makeContext({ cwd: repo, rootDir: root, driver, now });
    const timer = setTimeout(() => {
      clockMs += 2000;
      driver.exitProgram(sAlpha);
      gitWorktreeRemove(repo, wtBeta);
      driver.exitProgram(sBeta);
    }, 100);
    try {
      expect(await main(["wait", "--any", "--timeout", "5", "alpha", "beta"], run.ctx)).toBe(0);
    } finally {
      clearTimeout(timer);
    }
    expect(run.getStderr()).toContain("beta: merged (2s)");
    expect(run.getStderr()).not.toContain("exited unexpectedly");
  });

  test("attached lane with initial status:null detects worktree removal and session replacement", async () => {
    const root = await makeTempDir();
    const repo = await createGitRepo(root);
    let clockMs = T0_MS;
    const now = () => new Date(clockMs);
    const driver = createTestDriver({ now, statusMany: true });
    driver.watch = undefined;
    const setup = makeContext({ cwd: repo, rootDir: root, driver, now });

    const wtRm = addGitWorktree(repo, "wt-null-rm");
    const sRm = await openSession(driver, wtRm, { atShell: true });
    await writeLane(setup.ctx.local, makeLane({ handle: "wt-null-rm", worktree: wtRm, branch: "wt-null-rm", session: sRm }));

    const runRm = makeContext({ cwd: repo, rootDir: root, driver, now });
    const tmRm = setTimeout(() => {
      clockMs += 1000;
      gitWorktreeRemove(repo, wtRm);
    }, 100);
    try {
      expect(await main(["wait", "--timeout", "5", "wt-null-rm"], runRm.ctx)).toBe(0);
    } finally {
      clearTimeout(tmRm);
    }
    expect(runRm.getStderr()).toBe("wt-null-rm: merged (1s)\n");

    const wtRep = addGitWorktree(repo, "wt-null-rep");
    const sOld = await openSession(driver, wtRep, { atShell: true });
    const sNew = await openSession(driver, wtRep);
    driver.setStatus(sNew, { state: "done", changedAt: new Date(clockMs).toISOString() });
    await writeLane(setup.ctx.local, makeLane({ handle: "wt-null-rep", worktree: wtRep, branch: "wt-null-rep", session: sOld }));

    const runRep = makeContext({ cwd: repo, rootDir: root, driver, now });
    const tmRep = setTimeout(async () => {
      clockMs += 2000;
      await writeLane(setup.ctx.local, makeLane({ handle: "wt-null-rep", worktree: wtRep, branch: "wt-null-rep", session: sNew }));
    }, 100);
    try {
      expect(await main(["wait", "--timeout", "6", "wt-null-rep"], runRep.ctx)).toBe(0);
    } finally {
      clearTimeout(tmRep);
    }
    expect(runRep.getStderr()).toContain("wt-null-rep: done");
  }, 15_000);

  test("unattached lane attaching mid-wait honors sent.json fence, launch stall, and statusMany batching", async () => {
    const root = await makeTempDir();
    const repo = await createGitRepo(root);
    let clockMs = T0_MS;
    const now = () => new Date(clockMs);
    const driver = createTestDriver({ now, statusMany: true });
    driver.watch = undefined;
    const setup = makeContext({ cwd: repo, rootDir: root, driver, now });

    const wtFence = addGitWorktree(repo, "wt-att-fence");
    const sFence = await openSession(driver, wtFence);
    driver.setStatus(sFence, { state: "done", changedAt: new Date(T0_MS).toISOString(), now: new Date(T0_MS).toISOString() });
    await writeLane(setup.ctx.local, makeLane({ handle: "wt-att-fence", worktree: wtFence, branch: "wt-att-fence", session: null }));
    await writeSent(setup.ctx.local, wtFence, {
      at: new Date(T0_MS).toISOString(),
      state: "done",
      changedAt: new Date(T0_MS).toISOString(),
    });

    const tmAttachFence = setTimeout(async () => {
      await writeLane(setup.ctx.local, makeLane({ handle: "wt-att-fence", worktree: wtFence, branch: "wt-att-fence", session: sFence }));
    }, 100);
    const runFence = makeContext({ cwd: repo, rootDir: root, driver, now });
    try {
      expect(await main(["wait", "--timeout", "3", "wt-att-fence"], runFence.ctx)).toBe(1);
    } finally {
      clearTimeout(tmAttachFence);
    }
    expect(runFence.getStderr()).toBe("Timeout waiting for: wt-att-fence\n");

    const wtStall = addGitWorktree(repo, "wt-att-stall");
    const sStall = await openSession(driver, wtStall);
    await writeLane(setup.ctx.local, makeLane({ handle: "wt-att-stall", worktree: wtStall, branch: "wt-att-stall", session: null }));
    const tmAttachStall = setTimeout(async () => {
      await writeLane(
        setup.ctx.local,
        makeLane({
          handle: "wt-att-stall",
          worktree: wtStall,
          branch: "wt-att-stall",
          session: sStall,
          launch: { at: new Date(clockMs - 35_000).toISOString(), prompted: true },
        }),
      );
    }, 100);
    const runStall = makeContext({ cwd: repo, rootDir: root, driver, now });
    try {
      expect(await main(["wait", "--timeout", "5", "wt-att-stall"], runStall.ctx)).toBe(4);
    } finally {
      clearTimeout(tmAttachStall);
    }
    expect(runStall.getStderr()).toContain("wt-att-stall: stalled:");

    const driverBatch = createTestDriver({ now, statusMany: true });
    const setupBatch = makeContext({ cwd: repo, rootDir: root, driver: driverBatch, now });
    const wtB1 = addGitWorktree(repo, "wt-att-b1");
    const wtB2 = addGitWorktree(repo, "wt-att-b2");
    const sB1 = await openSession(driverBatch, wtB1);
    const sB2 = await openSession(driverBatch, wtB2);
    driverBatch.setStatus(sB1, { state: "done", changedAt: new Date(clockMs).toISOString() });
    driverBatch.setStatus(sB2, { state: "done", changedAt: new Date(clockMs).toISOString() });
    await writeLane(setupBatch.ctx.local, makeLane({ handle: "wt-att-b1", worktree: wtB1, branch: "wt-att-b1", session: null }));
    await writeLane(setupBatch.ctx.local, makeLane({ handle: "wt-att-b2", worktree: wtB2, branch: "wt-att-b2", session: null }));

    const tmAttachBatch = setTimeout(async () => {
      await writeLane(setupBatch.ctx.local, makeLane({ handle: "wt-att-b1", worktree: wtB1, branch: "wt-att-b1", session: sB1 }));
      await writeLane(setupBatch.ctx.local, makeLane({ handle: "wt-att-b2", worktree: wtB2, branch: "wt-att-b2", session: sB2 }));
    }, 100);
    const runBatch = makeContext({ cwd: repo, rootDir: root, driver: driverBatch, now });
    try {
      expect(await main(["wait", "--timeout", "5", "wt-att-b1", "wt-att-b2"], runBatch.ctx)).toBe(0);
    } finally {
      clearTimeout(tmAttachBatch);
    }
    expect(driverBatch.calls.statusMany.length).toBeGreaterThanOrEqual(1);
    expect(driverBatch.calls.status.length).toBe(0);
  }, 20_000);

  test("failed readSent keeps lane unobserved instead of dropping fence, and slow readSent does not extend timeout", async () => {
    const root = await makeTempDir();
    const repo = await createGitRepo(root);
    const clockMs = T0_MS;
    const now = () => new Date(clockMs);
    const driver = createTestDriver({ now });
    const setup = makeContext({ cwd: repo, rootDir: root, driver, now });

    const wtErr = addGitWorktree(repo, "wt-sent-err");
    const sErr = await openSession(driver, wtErr);
    driver.setStatus(sErr, { state: "done", changedAt: new Date(T0_MS).toISOString(), now: new Date(T0_MS).toISOString() });
    await writeLane(setup.ctx.local, makeLane({ handle: "wt-sent-err", worktree: wtErr, branch: "wt-sent-err", session: sErr }));
    await writeSent(setup.ctx.local, wtErr, {
      at: new Date(T0_MS).toISOString(),
      state: "done",
      changedAt: new Date(T0_MS).toISOString(),
    });

    let sentReadAttempts = 0;
    /** @type {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Io} */
    const flakySentIo = {
      os: setup.ctx.local.os,
      put: (l, h) => setup.ctx.local.put(l, h),
      exec: (argv, opts) => setup.ctx.local.exec(argv, opts),
      shellArgv: (t) => setup.ctx.local.shellArgv(t),
      async read(hostPath) {
        if (hostPath.endsWith("/sent.json")) {
          sentReadAttempts++;
          if (sentReadAttempts === 1) {
            throw new LaneError("error", "temporary transport error reading sent.json");
          }
        }
        return setup.ctx.local.read(hostPath);
      },
    };
    const runErr = makeContext({ cwd: repo, rootDir: root, driver, now, ioFor: async () => flakySentIo });
    expect(await main(["wait", "--timeout", "3", "wt-sent-err"], runErr.ctx)).toBe(1);
    expect(sentReadAttempts).toBeGreaterThanOrEqual(2);
    expect(runErr.getStderr()).toBe("Timeout waiting for: wt-sent-err\n");

    const wtSlow = addGitWorktree(repo, "wt-sent-slow");
    const sSlow = await openSession(driver, wtSlow);
    driver.setStatus(sSlow, { state: "done", changedAt: new Date(T0_MS).toISOString() });
    await writeLane(setup.ctx.local, makeLane({ handle: "wt-sent-slow", worktree: wtSlow, branch: "wt-sent-slow", session: sSlow }));

    /** @type {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Io} */
    const slowSentIo = {
      os: setup.ctx.local.os,
      put: (l, h) => setup.ctx.local.put(l, h),
      exec: (argv, opts) => setup.ctx.local.exec(argv, opts),
      shellArgv: (t) => setup.ctx.local.shellArgv(t),
      async read(hostPath) {
        if (hostPath.endsWith("/sent.json")) {
          await new Promise((r) => setTimeout(r, 1500));
        }
        return setup.ctx.local.read(hostPath);
      },
    };
    const runSlow = makeContext({ cwd: repo, rootDir: root, driver, now, ioFor: async () => slowSentIo });
    const tStart = performance.now();
    expect(await main(["wait", "--timeout", "1", "wt-sent-slow"], runSlow.ctx)).toBe(1);
    expect(performance.now() - tStart).toBeLessThan(1450);
    expect(runSlow.getStderr()).toBe("Timeout waiting for: wt-sent-slow\n");
  }, 15_000);

  test("ignores stale in-flight poll observations superseded by newer watch events", async () => {
    const root = await makeTempDir();
    const repo = await createGitRepo(root);
    let clockMs = T0_MS;
    const now = () => new Date(clockMs);

    const driver1 = createTestDriver({ now, statusMany: false });
    const setup1 = makeContext({ cwd: repo, rootDir: root, driver: driver1, now });
    const wt1 = addGitWorktree(repo, "wt-stale-null");
    const s1 = await openSession(driver1, wt1);
    await writeLane(setup1.ctx.local, makeLane({ handle: "wt-stale-null", worktree: wt1, branch: "wt-stale-null", session: s1 }));

    let statusCall1 = 0;
    const origStatus1 = driver1.status.bind(driver1);
    driver1.status = async (session) => {
      statusCall1++;
      if (statusCall1 === 1) {
        setTimeout(() => {
          clockMs += 1000;
          driver1.setStatus(s1, { state: "working", now: new Date(clockMs).toISOString() });
        }, 20);
        await new Promise((r) => setTimeout(r, 80));
        return null;
      }
      return origStatus1(session);
    };
    const tmDone1 = setTimeout(() => {
      clockMs += 1000;
      driver1.setStatus(s1, { state: "done", now: new Date(clockMs).toISOString() });
    }, 150);
    const run1 = makeContext({ cwd: repo, rootDir: root, driver: driver1, now });
    try {
      expect(await main(["wait", "--timeout", "4", "wt-stale-null"], run1.ctx)).toBe(0);
    } finally {
      clearTimeout(tmDone1);
    }
    expect(run1.getStderr()).toContain("wt-stale-null: done");

    const driver2 = createTestDriver({ now, statusMany: false });
    const setup2 = makeContext({ cwd: repo, rootDir: root, driver: driver2, now });
    const wt2 = addGitWorktree(repo, "wt-stale-stall");
    const s2 = await openSession(driver2, wt2);
    await writeLane(
      setup2.ctx.local,
      makeLane({
        handle: "wt-stale-stall",
        worktree: wt2,
        branch: "wt-stale-stall",
        session: s2,
        launch: { at: new Date(clockMs - 35_000).toISOString(), prompted: true },
      }),
    );

    let statusCall2 = 0;
    const origStatus2 = driver2.status.bind(driver2);
    driver2.status = async (session) => {
      statusCall2++;
      if (statusCall2 === 1) {
        const olderIso = new Date(clockMs).toISOString();
        setTimeout(() => {
          clockMs += 1000;
          driver2.setStatus(s2, { state: "working", now: new Date(clockMs).toISOString() });
        }, 20);
        await new Promise((r) => setTimeout(r, 80));
        return { state: "idle", changedAt: null, activeAt: null, now: olderIso };
      }
      return origStatus2(session);
    };
    const tmDone2 = setTimeout(() => {
      clockMs += 1000;
      driver2.setStatus(s2, { state: "done", now: new Date(clockMs).toISOString() });
    }, 150);
    const run2 = makeContext({ cwd: repo, rootDir: root, driver: driver2, now });
    try {
      expect(await main(["wait", "--timeout", "4", "wt-stale-stall"], run2.ctx)).toBe(0);
    } finally {
      clearTimeout(tmDone2);
    }
    expect(run2.getStderr()).toContain("wt-stale-stall: done");

    const driver3 = createTestDriver({ now, statusMany: false });
    const setup3 = makeContext({ cwd: repo, rootDir: root, driver: driver3, now });
    const wt3 = addGitWorktree(repo, "wt-stale-working");
    const s3 = await openSession(driver3, wt3);
    driver3.setStatus(s3, { state: "working", now: new Date(clockMs).toISOString() });
    await writeLane(setup3.ctx.local, makeLane({ handle: "wt-stale-working", worktree: wt3, branch: "wt-stale-working", session: s3 }));

    let statusCall3 = 0;
    const origStatus3 = driver3.status.bind(driver3);
    driver3.status = async (session) => {
      statusCall3++;
      if (statusCall3 === 1) {
        const snap = { state: "working", changedAt: new Date(clockMs).toISOString(), activeAt: new Date(clockMs).toISOString(), now: new Date(clockMs).toISOString() };
        setTimeout(() => {
          clockMs += 1000;
          gitWorktreeRemove(repo, wt3);
          driver3.exitProgram(s3);
        }, 30);
        await new Promise((r) => setTimeout(r, 120));
        return snap;
      }
      return origStatus3(session);
    };
    const run3 = makeContext({ cwd: repo, rootDir: root, driver: driver3, now });
    expect(await main(["wait", "--timeout", "4", "wt-stale-working"], run3.ctx)).toBe(0);
    expect(run3.getStderr()).toContain("wt-stale-working: merged");
  }, 15_000);

  test("timely watch completion beats deadline, --any beats slow peer and prints only one winner", async () => {
    const root = await makeTempDir();
    const repo = await createGitRepo(root);
    let clockMs = T0_MS;
    const now = () => new Date(clockMs);

    const driver1 = createTestDriver({ now, statusMany: true });
    const setup1 = makeContext({ cwd: repo, rootDir: root, driver: driver1, now });
    const wt1 = addGitWorktree(repo, "wt-watch-done");
    const s1 = await openSession(driver1, wt1);
    driver1.setStatus(s1, { state: "working", now: new Date(clockMs).toISOString() });
    await writeLane(setup1.ctx.local, makeLane({ handle: "wt-watch-done", worktree: wt1, branch: "wt-watch-done", session: s1 }));

    driver1.statusMany = async () => {
      setTimeout(() => {
        driver1.setStatus(s1, { state: "done", now: new Date(clockMs).toISOString() });
      }, 50);
      await new Promise((r) => setTimeout(r, 1500));
      return new Map([[s1, { state: "working", changedAt: new Date(clockMs).toISOString(), activeAt: new Date(clockMs).toISOString(), now: new Date(clockMs).toISOString() }]]);
    };
    const run1 = makeContext({ cwd: repo, rootDir: root, driver: driver1, now });
    expect(await main(["wait", "--timeout", "1", "wt-watch-done"], run1.ctx)).toBe(0);
    expect(run1.getStderr()).toBe("wt-watch-done: done (0s)\n");

    const driver2 = createTestDriver({ now, statusMany: false });
    const setup2 = makeContext({ cwd: repo, rootDir: root, driver: driver2, now });
    const wtFast = addGitWorktree(repo, "wt-fast");
    const wtSlow = addGitWorktree(repo, "wt-slow");
    const sFast = await openSession(driver2, wtFast);
    const sSlow = await openSession(driver2, wtSlow);
    driver2.setStatus(sFast, { state: "done", now: new Date(clockMs).toISOString() });
    driver2.setStatus(sSlow, { state: "done", now: new Date(clockMs).toISOString() });
    await writeLane(setup2.ctx.local, makeLane({ handle: "wt-fast", worktree: wtFast, branch: "wt-fast", session: sFast }));
    await writeLane(setup2.ctx.local, makeLane({ handle: "wt-slow", worktree: wtSlow, branch: "wt-slow", session: sSlow }));

    const origStatus2 = driver2.status.bind(driver2);
    driver2.status = async (session) => {
      if (session === sSlow) {
        await new Promise((r) => setTimeout(r, 1300));
      }
      return origStatus2(session);
    };
    const run2 = makeContext({ cwd: repo, rootDir: root, driver: driver2, now });
    const t0 = performance.now();
    expect(await main(["wait", "--any", "--timeout", "1", "wt-fast", "wt-slow"], run2.ctx)).toBe(0);
    expect(performance.now() - t0).toBeLessThan(900);
    expect(run2.getStderr()).toBe("wt-fast: done (0s)\n");
  }, 15_000);

  test("watch stall and watch gone exit immediately without <2s repoll or post-return stderr output", async () => {
    const root = await makeTempDir();
    const repo = await createGitRepo(root);
    let clockMs = T0_MS;
    const now = () => new Date(clockMs);

    const driverStall = createTestDriver({ now, statusMany: true });
    const setupStall = makeContext({ cwd: repo, rootDir: root, driver: driverStall, now });
    const wtStall = addGitWorktree(repo, "wt-w-stall");
    const sStall = await openSession(driverStall, wtStall);
    driverStall.setStatus(sStall, { state: "working", now: new Date(clockMs).toISOString() });
    await writeLane(
      setupStall.ctx.local,
      makeLane({
        handle: "wt-w-stall",
        worktree: wtStall,
        branch: "wt-w-stall",
        session: sStall,
        launch: { at: new Date(clockMs - 35_000).toISOString(), prompted: true },
      }),
    );

    const tmStall = setTimeout(() => {
      driverStall.setStatus(sStall, { state: "idle", changedAt: null, activeAt: null, now: new Date(clockMs).toISOString() });
    }, 100);
    const runStall = makeContext({ cwd: repo, rootDir: root, driver: driverStall, now });
    try {
      expect(await main(["wait", "--timeout", "1", "wt-w-stall"], runStall.ctx)).toBe(4);
    } finally {
      clearTimeout(tmStall);
    }
    expect(driverStall.calls.statusMany.length).toBe(1);
    expect(runStall.getStderr()).toContain("wt-w-stall: stalled:");

    const driverGone = createTestDriver({ now, statusMany: true });
    const setupGone = makeContext({ cwd: repo, rootDir: root, driver: driverGone, now });
    const wtGone = addGitWorktree(repo, "wt-w-gone");
    const sGone = await openSession(driverGone, wtGone);
    driverGone.setStatus(sGone, { state: "working", now: new Date(clockMs).toISOString() });
    await writeLane(setupGone.ctx.local, makeLane({ handle: "wt-w-gone", worktree: wtGone, branch: "wt-w-gone", session: sGone }));

    const tmGone = setTimeout(() => {
      driverGone.exitProgram(sGone);
    }, 100);
    const runGone = makeContext({ cwd: repo, rootDir: root, driver: driverGone, now });
    try {
      expect(await main(["wait", "--timeout", "1", "wt-w-gone"], runGone.ctx)).toBe(3);
    } finally {
      clearTimeout(tmGone);
    }
    expect(driverGone.calls.statusMany.length).toBe(1);
    expect(runGone.getStderr()).toBe("wt-w-gone: agent exited unexpectedly\n");

    const driverLate = createTestDriver({ now, statusMany: false });
    const setupLate = makeContext({ cwd: repo, rootDir: root, driver: driverLate, now });
    const wtLateA = addGitWorktree(repo, "wt-late-a");
    const wtLateB = addGitWorktree(repo, "wt-late-b");
    const sLateA = await openSession(driverLate, wtLateA);
    const sLateB = await openSession(driverLate, wtLateB);
    driverLate.setStatus(sLateA, { state: "working", now: new Date(clockMs).toISOString() });
    driverLate.setStatus(sLateB, { state: "working", now: new Date(clockMs).toISOString() });
    await writeLane(setupLate.ctx.local, makeLane({ handle: "wt-late-a", worktree: wtLateA, branch: "wt-late-a", session: sLateA }));
    await writeLane(setupLate.ctx.local, makeLane({ handle: "wt-late-b", worktree: wtLateB, branch: "wt-late-b", session: sLateB }));

    /** @type {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Io} */
    const slowInspectIo = {
      os: setupLate.ctx.local.os,
      put: (l, h) => setupLate.ctx.local.put(l, h),
      read: (p) => setupLate.ctx.local.read(p),
      shellArgv: (t) => setupLate.ctx.local.shellArgv(t),
      async exec(argv, execOpts) {
        if (argv[0] === "node" && argv[1] === "-e" && argv[4] === wtLateA) {
          await new Promise((r) => setTimeout(r, 250));
        }
        return setupLate.ctx.local.exec(argv, execOpts);
      },
    };
    const runLate = makeContext({ cwd: repo, rootDir: root, driver: driverLate, now, ioFor: async () => slowInspectIo });
    const tmLateA = setTimeout(() => {
      gitWorktreeRemove(repo, wtLateA);
      driverLate.exitProgram(sLateA);
    }, 50);
    const tmLateB = setTimeout(() => {
      driverLate.setStatus(sLateB, { state: "done", now: new Date(clockMs).toISOString() });
    }, 100);
    try {
      expect(await main(["wait", "--any", "--timeout", "4", "wt-late-a", "wt-late-b"], runLate.ctx)).toBe(0);
    } finally {
      clearTimeout(tmLateA);
      clearTimeout(tmLateB);
    }
    const stderrAtReturn = runLate.getStderr();
    await new Promise((r) => setTimeout(r, 350));
    expect(runLate.getStderr()).toBe(stderrAtReturn);
    expect(stderrAtReturn).toBe("wt-late-b: done (0s)\n");
  }, 15_000);

  test("adoptLane retries transient driverFor errors and bounds slow driverFor by --timeout", async () => {
    const root = await makeTempDir();
    const repo = await createGitRepo(root);
    const clockMs = T0_MS;
    const now = () => new Date(clockMs);

    const rexDriver = createTestDriver({ id: "rex", now });
    const tmuxDriver = createTestDriver({ id: "tmux", now });
    const setup = makeContext({ cwd: repo, rootDir: root, driver: rexDriver, now });

    const wtRetry = addGitWorktree(repo, "wt-adopt-retry");
    const sTmux = await openSession(tmuxDriver, wtRetry);
    tmuxDriver.setStatus(sTmux, { state: "done", now: new Date(clockMs).toISOString() });
    await writeLane(setup.ctx.local, makeLane({ handle: "wt-adopt-retry", worktree: wtRetry, branch: "wt-adopt-retry", session: null }));

    let tmuxCalls = 0;
    const runRetry = makeContext({ cwd: repo, rootDir: root, driver: rexDriver, now });
    runRetry.ctx.driverFor = async (mux) => {
      if (mux === "tmux") {
        tmuxCalls++;
        if (tmuxCalls === 1) throw new Error("endpoint temporarily offline");
        return tmuxDriver;
      }
      return rexDriver;
    };
    const tmAttach = setTimeout(async () => {
      await writeLane(
        setup.ctx.local,
        { ...makeLane({ handle: "wt-adopt-retry", worktree: wtRetry, branch: "wt-adopt-retry", session: sTmux }), mux: "tmux" },
      );
    }, 80);
    try {
      expect(await main(["wait", "--timeout", "6", "wt-adopt-retry"], runRetry.ctx)).toBe(0);
    } finally {
      clearTimeout(tmAttach);
    }
    expect(tmuxCalls).toBeGreaterThanOrEqual(2);
    expect(runRetry.getStderr()).toContain("wt-adopt-retry: done");

    const wtSlowAdopt = addGitWorktree(repo, "wt-adopt-slow");
    await writeLane(setup.ctx.local, makeLane({ handle: "wt-adopt-slow", worktree: wtSlowAdopt, branch: "wt-adopt-slow", session: null }));
    const runSlowAdopt = makeContext({ cwd: repo, rootDir: root, driver: rexDriver, now });
    runSlowAdopt.ctx.driverFor = async (mux) => {
      if (mux === "tmux") {
        await new Promise((r) => setTimeout(r, 1500));
        return tmuxDriver;
      }
      return rexDriver;
    };
    await writeLane(
      setup.ctx.local,
      { ...makeLane({ handle: "wt-adopt-slow", worktree: wtSlowAdopt, branch: "wt-adopt-slow", session: sTmux }), mux: "tmux" },
    );
    await writeLane(setup.ctx.local, makeLane({ handle: "wt-adopt-slow", worktree: wtSlowAdopt, branch: "wt-adopt-slow", session: null }));
    const tmSlowAttach = setTimeout(async () => {
      await writeLane(
        setup.ctx.local,
        { ...makeLane({ handle: "wt-adopt-slow", worktree: wtSlowAdopt, branch: "wt-adopt-slow", session: sTmux }), mux: "tmux" },
      );
    }, 20);
    const tStart = performance.now();
    try {
      expect(await main(["wait", "--timeout", "1", "wt-adopt-slow"], runSlowAdopt.ctx)).toBe(1);
    } finally {
      clearTimeout(tmSlowAttach);
    }
    expect(performance.now() - tStart).toBeLessThan(1450);
    expect(runSlowAdopt.getStderr()).toBe("Timeout waiting for: wt-adopt-slow\n");
  }, 15_000);
});
