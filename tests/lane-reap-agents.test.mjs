import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { main } from "../plugins/pstack/skills/lane/scripts/lib/cli.mjs";
import { runReapAgents } from "../plugins/pstack/skills/lane/scripts/lib/commands/reap-agents.mjs";
import { defaultContext } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { LaneError } from "../plugins/pstack/skills/lane/scripts/lib/errors.mjs";
import { readLane, writeLane, writePointer } from "../plugins/pstack/skills/lane/scripts/lib/lanes.mjs";
import { loadCases } from "../tools/lane-parity/cases.mjs";

const BASE_NOW = new Date("2026-06-15T12:00:00.000Z");

/** @type {string[]} */
const tempDirs = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

/**
 * @param {string[]} args
 * @param {string} cwd
 */
function git(args, cwd) {
  execFileSync("git", args, {
    cwd,
    stdio: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

/**
 * @param {number} secsAgo
 * @param {Date} [base]
 */
function isoAgo(secsAgo, base = BASE_NOW) {
  return new Date(base.getTime() - secsAgo * 1000).toISOString();
}

/**
 * @param {{
 *   now?: () => Date,
 *   driverOptions?: Parameters<typeof createTestDriver>[0],
 *   driverWrap?: (driver: ReturnType<typeof createTestDriver>) => any,
 *   remoteIo?: any,
 * }} [opts]
 */
async function createFixture(opts = {}) {
  const root = await mkdtemp(join(tmpdir(), "lane-reap-"));
  tempDirs.push(root);

  const repo = join(root, "repo");
  const home = join(root, "home");
  const configDir = join(root, "config");
  const stateDir = join(root, "state");

  git(["init", "-b", "main", repo], root);
  git(["commit", "--allow-empty", "-m", "init"], repo);

  const now = opts.now ?? (() => BASE_NOW);
  const rawDriver = createTestDriver({
    id: "rex",
    now,
    ...(opts.driverOptions ?? {}),
  });
  const driver = opts.driverWrap ? opts.driverWrap(rawDriver) : rawDriver;

  let stdout = "";
  let stderr = "";

  const ctx = defaultContext({
    cwd: repo,
    home,
    dirs: { config: configDir, state: stateDir },
    now,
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
    ioFor: async (host) => {
      if (host === "local") return ctx.local;
      if (opts.remoteIo) return opts.remoteIo;
      return ctx.local;
    },
  });

  /**
   * @param {string} handle
   * @param {{
   *   host?: string,
   *   mux?: "rex" | "tuios" | "herdr" | "tmux",
   *   openSession?: boolean,
   *   session?: string | null,
   *   observation?: Parameters<typeof rawDriver.setStatus>[1],
   * }} [laneOpts]
   */
  async function addLane(handle, laneOpts = {}) {
    const wtPath = join(root, "repo__worktrees", handle);
    git(["worktree", "add", "-b", `feat/${handle}`, wtPath, "main"], repo);

    let session = laneOpts.session ?? null;
    if (laneOpts.openSession !== false && session === null) {
      session = await rawDriver.open(null, {
        name: handle,
        cwd: wtPath,
        windows: [{ panes: [{ run: "stub-agent", agent: true }] }],
        mode: "window",
        focus: false,
      });
    }

    if (session !== null && laneOpts.observation !== undefined) {
      rawDriver.setStatus(session, laneOpts.observation);
    }

    /** @type {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Lane} */
    const lane = {
      handle,
      project: "repo",
      host: laneOpts.host ?? "local",
      mux: laneOpts.mux ?? "rex",
      worktree: wtPath,
      branch: `feat/${handle}`,
      base: "main",
      agent: "claude",
      session,
      launch: null,
      epoch: "test-epoch-1",
      extraWindows: [],
      mode: "window",
      target: null,
      parentSession: null,
      headless: false,
      homecoming: null,
      createdAt: BASE_NOW.toISOString(),
    };

    await writeLane(ctx.local, lane);
    await writePointer(ctx, lane);
    return { lane, worktree: wtPath, session };
  }

  /**
   * @param {string[]} argv
   */
  async function runCli(argv) {
    stdout = "";
    stderr = "";
    const code = await main(argv, ctx);
    return { code, stdout, stderr };
  }

  return {
    root,
    repo,
    ctx,
    driver: rawDriver,
    addLane,
    runCli,
    getOutput: () => ({ stdout, stderr }),
    resetOutput: () => {
      stdout = "";
      stderr = "";
    },
  };
}

describe("lane reap-agents", () => {
  test("reports no matching agents with default 24h and custom --hours", async () => {
    const fx = await createFixture();

    const emptyDefault = await fx.runCli(["reap-agents"]);
    expect(emptyDefault.code).toBe(0);
    expect(emptyDefault.stdout).toBe("No agents older than 24h\n");
    expect(emptyDefault.stderr).toBe("");

    await fx.addLane("fresh", {
      observation: {
        state: "working",
        activeAt: isoAgo(3600),
        changedAt: isoAgo(3600),
        title: "Fresh task",
      },
    });

    const emptyCustom = await fx.runCli(["reap-agents", "--hours", "2"]);
    expect(emptyCustom.code).toBe(0);
    expect(emptyCustom.stdout).toBe("No agents older than 2h\n");
    expect(emptyCustom.stderr).toBe("");
  });

  test("dry run lists matching agents without sending keys or stopping them", async () => {
    const fx = await createFixture();
    const { session, worktree } = await fx.addLane("stale-one", {
      observation: {
        state: "working",
        activeAt: isoAgo(25 * 3600 + 300),
        changedAt: isoAgo(30 * 3600),
        title: "Refactor auth",
      },
    });

    const res = await fx.runCli(["reap-agents"]);
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toBe(
      `Would exit ${session} in ${basename(worktree)} (25h 5m, working, Refactor auth)\n` +
        "Run with -f/--force to exit these agents.\n",
    );
    expect(fx.driver.calls.keys).toEqual([]);
    expect(fx.driver.calls.close).toEqual([]);
    expect(await fx.driver.status(session)).not.toBeNull();
  });

  test("age selection rules: activeAt preference, changedAt fallback, nulls, future, boundary, statuses, and title", async () => {
    const fx = await createFixture();
    const threshold = 2 * 3600;

    await fx.addLane("active-recent", {
      observation: {
        state: "working",
        changedAt: isoAgo(10 * 3600),
        activeAt: isoAgo(600),
        title: "Still typing",
      },
    });

    const fallback = await fx.addLane("changed-fallback", {
      observation: {
        state: "blocked",
        changedAt: isoAgo(3 * 3600),
        activeAt: null,
        title: "Needs input",
      },
    });

    await fx.addLane("no-timestamps", {
      observation: {
        state: "working",
        changedAt: null,
        activeAt: null,
      },
    });

    await fx.addLane("future-ts", {
      observation: {
        state: "done",
        activeAt: isoAgo(-3600),
        changedAt: isoAgo(-3600),
      },
    });

    await fx.addLane("just-under", {
      observation: {
        state: "done",
        activeAt: isoAgo(threshold - 1),
        changedAt: isoAgo(threshold - 1),
      },
    });

    const exact = await fx.addLane("exact-boundary", {
      observation: {
        state: "done",
        activeAt: isoAgo(threshold),
        changedAt: isoAgo(threshold),
      },
    });

    const errLane = await fx.addLane("status-error", {
      observation: {
        state: "error",
        activeAt: isoAgo(4 * 3600),
        changedAt: isoAgo(4 * 3600),
        title: "Crashed",
      },
    });

    const idleLane = await fx.addLane("status-idle", {
      observation: {
        state: "idle",
        activeAt: isoAgo(5 * 3600),
        changedAt: isoAgo(5 * 3600),
      },
    });

    const unknownLane = await fx.addLane("status-unknown", {
      observation: {
        state: "unknown",
        activeAt: isoAgo(6 * 3600),
        changedAt: isoAgo(6 * 3600),
        title: "",
      },
    });

    await fx.addLane("at-shell", {
      observation: null,
    });

    const res = await fx.runCli(["reap-agents", "--hours", "2"]);
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");

    const lines = res.stdout.trimEnd().split("\n");
    expect(lines.at(-1)).toBe("Run with -f/--force to exit these agents.");
    const entries = lines.slice(0, -1);

    expect(entries).toContain(`Would exit ${fallback.session} in changed-fallback (3h, waiting, Needs input)`);
    expect(entries).toContain(`Would exit ${exact.session} in exact-boundary (2h, done, -)`);
    expect(entries).toContain(`Would exit ${errLane.session} in status-error (4h, done, Crashed)`);
    expect(entries).toContain(`Would exit ${idleLane.session} in status-idle (5h, unknown, -)`);
    expect(entries).toContain(`Would exit ${unknownLane.session} in status-unknown (6h, unknown, -)`);
    expect(entries).toHaveLength(5);
  });

  test("ignores remote lanes and never queries or reaps them", async () => {
    const fx = await createFixture();
    const local = await fx.addLane("local-old", {
      observation: {
        state: "done",
        activeAt: isoAgo(30 * 3600),
        changedAt: isoAgo(30 * 3600),
        title: "Local work",
      },
    });

    const remoteRepo = join(fx.root, "remote-repo");
    git(["init", "-b", "main", remoteRepo], fx.root);
    git(["commit", "--allow-empty", "-m", "init"], remoteRepo);
    const remoteSession = await fx.driver.open("remote-box", {
      name: "remote-old",
      cwd: remoteRepo,
      windows: [{ panes: [{ run: "stub-agent", agent: true }] }],
      mode: "window",
      focus: false,
    });
    fx.driver.setStatus(remoteSession, {
      state: "done",
      activeAt: isoAgo(48 * 3600),
      changedAt: isoAgo(48 * 3600),
      title: "Remote work",
    });
    const remoteLane = {
      handle: "remote-old",
      project: "remote-repo",
      host: "remote-box",
      mux: /** @type {const} */ ("rex"),
      worktree: remoteRepo,
      branch: "main",
      base: "main",
      agent: "claude",
      session: remoteSession,
      launch: null,
      epoch: "test-epoch-1",
      extraWindows: [],
      mode: /** @type {const} */ ("window"),
      target: null,
      parentSession: null,
      headless: false,
      homecoming: null,
      createdAt: BASE_NOW.toISOString(),
    };
    await writeLane(fx.ctx.local, remoteLane);
    await writePointer(fx.ctx, remoteLane);

    const res = await fx.runCli(["reap-agents", "--force"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toBe(`Exited ${local.session} in local-old (30h, done, Local work)\n`);
    expect(fx.driver.calls.keys).toEqual([{ session: local.session, keys: ["C-c"] }]);
    expect(await fx.driver.status(remoteSession)).not.toBeNull();
  });

  test("-f exits agent on C-c, keeps session open, and preserves lane.json session", async () => {
    const fx = await createFixture();
    const { session, worktree } = await fx.addLane("reap-me", {
      observation: {
        state: "working",
        activeAt: isoAgo(26 * 3600),
        changedAt: isoAgo(26 * 3600),
        title: "Old job",
      },
    });

    const res = await fx.runCli(["reap-agents", "-f"]);
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toBe(`Exited ${session} in reap-me (26h, working, Old job)\n`);
    expect(fx.driver.calls.keys).toEqual([{ session, keys: ["C-c"] }]);
    expect(fx.driver.calls.close).toEqual([]);
    expect(await fx.driver.alive(session)).toBe(true);
    expect(await fx.driver.status(session)).toBeNull();

    const persisted = await readLane(fx.ctx.local, worktree);
    expect(persisted?.session).toBe(session);
  });

  test("--force polls with default interval through main when exit is delayed after C-c", async () => {
    const fx = await createFixture({
      driverOptions: {
        ignoreSigint: true,
        onKeys: (session, keys) => {
          if (keys.includes("C-c")) {
            fx.driver.enqueueStatus(session, [
              {
                state: "working",
                activeAt: isoAgo(25 * 3600),
                changedAt: isoAgo(25 * 3600),
              },
              null,
            ]);
          }
        },
      },
    });
    const { session } = await fx.addLane("delayed-exit", {
      observation: {
        state: "working",
        activeAt: isoAgo(25 * 3600),
        changedAt: isoAgo(25 * 3600),
        title: "Graceful shutdown",
      },
    });

    const started = performance.now();
    const res = await fx.runCli(["reap-agents", "--force"]);
    const elapsedMs = performance.now() - started;

    expect(res.code).toBe(0);
    expect(res.stdout).toBe(`Exited ${session} in delayed-exit (25h, working, Graceful shutdown)\n`);
    expect(fx.driver.calls.keys).toEqual([{ session, keys: ["C-c"] }]);
    expect(elapsedMs).toBeGreaterThanOrEqual(80);
  });

  test("--force falls back to C-d when agent ignores C-c", async () => {
    /** @type {ReturnType<typeof createTestDriver> | null} */
    let driverRef = null;
    const fx = await createFixture({
      driverOptions: {
        ignoreSigint: true,
        onKeys: (session, keys) => {
          if (keys.includes("C-d")) {
            driverRef?.exitProgram(session);
          }
        },
      },
    });
    driverRef = fx.driver;

    const { session } = await fx.addLane("needs-eof", {
      observation: {
        state: "blocked",
        activeAt: isoAgo(24 * 3600),
        changedAt: isoAgo(24 * 3600),
        title: "Interactive prompt",
      },
    });

    const code = await runReapAgents(
      fx.ctx,
      { force: true },
      { pollAttempts: 3, pollIntervalMs: 1 },
    );
    const out = fx.getOutput();
    expect(code).toBe(0);
    expect(out.stderr).toBe("");
    expect(out.stdout).toBe(`Exited ${session} in needs-eof (24h, waiting, Interactive prompt)\n`);
    expect(fx.driver.calls.keys).toEqual([
      { session, keys: ["C-c"] },
      { session, keys: ["C-d"] },
    ]);
    expect(await fx.driver.alive(session)).toBe(true);
  });

  test("--force reports stubborn agent failure, continues to remaining matches, and exits 1", async () => {
    /** @type {ReturnType<typeof createTestDriver> | null} */
    let driverRef = null;
    let stubbornSession = "";

    const fx = await createFixture({
      driverOptions: {
        ignoreSigint: true,
        onKeys: (session, keys) => {
          if (session !== stubbornSession && keys.includes("C-c")) {
            driverRef?.exitProgram(session);
          }
        },
      },
    });
    driverRef = fx.driver;

    const stubborn = await fx.addLane("a-stubborn", {
      observation: {
        state: "working",
        activeAt: isoAgo(30 * 3600),
        changedAt: isoAgo(30 * 3600),
        title: "Stuck process",
      },
    });
    stubbornSession = stubborn.session;

    const cooperative = await fx.addLane("b-cooperative", {
      observation: {
        state: "done",
        activeAt: isoAgo(28 * 3600),
        changedAt: isoAgo(28 * 3600),
        title: "Finished task",
      },
    });

    let caught = null;
    try {
      await runReapAgents(
        fx.ctx,
        { force: true },
        { pollAttempts: 2, pollIntervalMs: 1 },
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    expect(/** @type {any} */ (caught).kind).toBe("error");
    expect(/** @type {Error} */ (caught).message).toBe("failed to exit 1 agent(s)");

    const out = fx.getOutput();
    expect(out.stdout).toBe(
      `Failed to exit ${stubborn.session} in a-stubborn: agent did not exit after C-c and C-d\n` +
        `Exited ${cooperative.session} in b-cooperative (28h, done, Finished task)\n`,
    );
    expect(await fx.driver.status(cooperative.session)).toBeNull();
  });

  test("--force records driver errors, continues, and exits 1 via cli main", async () => {
    let failSession = "";
    const fx = await createFixture({
      driverWrap: (inner) => ({
        ...inner,
        async keys(session, keyList) {
          if (session === failSession) {
            throw new Error("mux socket disconnected");
          }
          return inner.keys(session, keyList);
        },
      }),
    });

    const failing = await fx.addLane("a-broken", {
      observation: {
        state: "working",
        activeAt: isoAgo(25 * 3600),
        changedAt: isoAgo(25 * 3600),
      },
    });
    failSession = failing.session;

    const ok = await fx.addLane("b-healthy", {
      observation: {
        state: "done",
        activeAt: isoAgo(25 * 3600),
        changedAt: isoAgo(25 * 3600),
        title: "Done",
      },
    });

    const res = await fx.runCli(["reap-agents", "--force"]);
    expect(res.code).toBe(1);
    expect(res.stdout).toBe(
      `Failed to exit ${failing.session} in a-broken: mux socket disconnected\n` +
        `Exited ${ok.session} in b-healthy (25h, done, Done)\n`,
    );
    expect(res.stderr).toBe("Error: failed to exit 1 agent(s)\n");
  });

  test("uses statusMany (Map and plain object) when available and falls back to status when absent", async () => {
    const fxMap = await createFixture();
    const a = await fxMap.addLane("map-lane", {
      observation: {
        state: "done",
        activeAt: isoAgo(24 * 3600),
        changedAt: isoAgo(24 * 3600),
      },
    });
    const resMap = await fxMap.runCli(["reap-agents"]);
    expect(resMap.code).toBe(0);
    expect(resMap.stdout).toContain(`Would exit ${a.session} in map-lane (24h, done, -)`);
    expect(fxMap.driver.calls.statusMany).toHaveLength(1);

    const fxObj = await createFixture({
      driverWrap: (inner) => ({
        ...inner,
        async statusMany(sessions) {
          const map = await inner.statusMany(sessions);
          return Object.fromEntries(map.entries());
        },
      }),
    });
    const b = await fxObj.addLane("obj-lane", {
      observation: {
        state: "done",
        activeAt: isoAgo(24 * 3600),
        changedAt: isoAgo(24 * 3600),
      },
    });
    const resObj = await fxObj.runCli(["reap-agents"]);
    expect(resObj.code).toBe(0);
    expect(resObj.stdout).toContain(`Would exit ${b.session} in obj-lane (24h, done, -)`);

    const fxSingle = await createFixture({
      driverOptions: { statusMany: false },
    });
    const c = await fxSingle.addLane("single-lane", {
      observation: {
        state: "done",
        activeAt: isoAgo(24 * 3600),
        changedAt: isoAgo(24 * 3600),
      },
    });
    const resSingle = await fxSingle.runCli(["reap-agents"]);
    expect(resSingle.code).toBe(0);
    expect(resSingle.stdout).toContain(`Would exit ${c.session} in single-lane (24h, done, -)`);
    expect(fxSingle.driver.calls.statusMany).toHaveLength(0);
    expect(fxSingle.driver.calls.status).toEqual([{ session: c.session }]);
  });

  test.each([
    [["reap-agents", "--hours", "0"]],
    [["reap-agents", "--hours", "-1"]],
    [["reap-agents", "--hours=-1"]],
    [["reap-agents", "--hours", "abc"]],
    [["reap-agents", "--hours", "1.5"]],
    [["reap-agents", "extra-arg"]],
    [["reap-agents", "--unknown-flag"]],
  ])("invalid CLI invocation %j exits 2", async (argv) => {
    const fx = await createFixture();
    const res = await fx.runCli(argv);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("Error:");
  });

  test("parity cases module passes loadCases policy validation with zero refusals", async () => {
    const casesPath = new URL("../tools/lane-parity/cases/reap-agents.mjs", import.meta.url).pathname;
    const loaded = await loadCases(casesPath);
    expect(loaded.map((c) => ({ name: c.name, mode: c.mode }))).toEqual([
      { name: "reap-agents-empty-default", mode: "both" },
      { name: "reap-agents-empty-hours", mode: "both" },
      { name: "reap-agents-force-lane-only", mode: "lane-only" },
    ]);
  });

  test("continues reaping healthy local lanes when status or statusMany throws on another lane", async () => {
    const fxSingle = await createFixture({ driverOptions: { statusMany: false } });
    const badA = await fxSingle.addLane("bad-a", {
      observation: {
        state: "done",
        activeAt: isoAgo(48 * 3600),
        changedAt: isoAgo(48 * 3600),
      },
    });
    const goodB = await fxSingle.addLane("good-b", {
      observation: {
        state: "done",
        activeAt: isoAgo(48 * 3600),
        changedAt: isoAgo(48 * 3600),
      },
    });

    const origStatus = fxSingle.driver.status.bind(fxSingle.driver);
    fxSingle.driver.status = async (session) => {
      if (session === badA.session) throw new Error("status unavailable for bad-a");
      return origStatus(session);
    };

    const resSingle = await fxSingle.runCli(["reap-agents", "--force"]);
    expect(resSingle.code).toBe(1);
    expect(resSingle.stdout).toContain(`Failed to inspect ${badA.session} in bad-a: status unavailable for bad-a`);
    expect(resSingle.stdout).toContain(`Exited ${goodB.session} in good-b (48h, done, -)`);
    expect(resSingle.stderr).toContain("Error: failed to inspect 1 agent(s)");
    expect(await fxSingle.driver.status(goodB.session)).toBeNull();

    const fxBatch = await createFixture({ driverOptions: { statusMany: true } });
    const badBatchA = await fxBatch.addLane("batch-bad-a", {
      observation: {
        state: "done",
        activeAt: isoAgo(48 * 3600),
        changedAt: isoAgo(48 * 3600),
      },
    });
    const goodBatchB = await fxBatch.addLane("batch-good-b", {
      observation: {
        state: "done",
        activeAt: isoAgo(48 * 3600),
        changedAt: isoAgo(48 * 3600),
      },
    });
    fxBatch.driver.statusMany = async () => {
      throw new Error("batch endpoint down");
    };
    const origBatchStatus = fxBatch.driver.status.bind(fxBatch.driver);
    fxBatch.driver.status = async (session) => {
      if (session === badBatchA.session) throw new Error("pane unreadable");
      return origBatchStatus(session);
    };

    const resBatch = await fxBatch.runCli(["reap-agents", "--force"]);
    expect(resBatch.code).toBe(1);
    expect(resBatch.stdout).toContain(`Failed to inspect ${badBatchA.session} in batch-bad-a: pane unreadable`);
    expect(resBatch.stdout).toContain(`Exited ${goodBatchB.session} in batch-good-b (48h, done, -)`);
    expect(await fxBatch.driver.status(goodBatchB.session)).toBeNull();
  });

  test("bounds pollForExit by wall-clock deadline when driver.status is slow", async () => {
    const fx = await createFixture({ driverOptions: { ignoreSigint: true } });
    const slow = await fx.addLane("slow-lane", {
      observation: {
        state: "working",
        activeAt: isoAgo(48 * 3600),
        changedAt: isoAgo(48 * 3600),
      },
    });
    const origStatus = fx.driver.status.bind(fx.driver);
    fx.driver.status = async (session) => {
      await new Promise((r) => setTimeout(r, 80));
      return origStatus(session);
    };

    const start = performance.now();
    let caught;
    try {
      await runReapAgents(
        fx.ctx,
        { force: true },
        { pollAttempts: 20, pollIntervalMs: 100, pollDeadlineMs: 250 },
      );
    } catch (err) {
      caught = err;
    }
    const elapsed = performance.now() - start;
    expect(caught).toBeInstanceOf(LaneError);
    expect(elapsed).toBeLessThan(1200);
    expect(fx.driver.calls.keys.filter((k) => k.session === slow.session)).toEqual([
      { session: slow.session, keys: ["C-c"] },
      { session: slow.session, keys: ["C-d"] },
    ]);
  });

  test("bounds pollForExit even when an in-flight driver.status call hangs past the deadline", async () => {
    const fx = await createFixture({ driverOptions: { ignoreSigint: true } });
    const hung = await fx.addLane("hung-lane", {
      observation: {
        state: "working",
        activeAt: isoAgo(48 * 3600),
        changedAt: isoAgo(48 * 3600),
      },
    });
    let statusCalls = 0;
    const origStatus = fx.driver.status.bind(fx.driver);
    fx.driver.status = async (session) => {
      statusCalls++;
      if (statusCalls >= 2) {
        await new Promise((r) => setTimeout(r, 3000));
      }
      return origStatus(session);
    };

    const start = performance.now();
    let caught;
    try {
      await runReapAgents(
        fx.ctx,
        { force: true },
        { pollAttempts: 20, pollIntervalMs: 100, pollDeadlineMs: 250 },
      );
    } catch (err) {
      caught = err;
    }
    const elapsed = performance.now() - start;
    expect(caught).toBeInstanceOf(LaneError);
    expect(elapsed).toBeLessThan(1200);
    expect(fx.driver.calls.keys.filter((k) => k.session === hung.session)).toEqual([
      { session: hung.session, keys: ["C-c"] },
      { session: hung.session, keys: ["C-d"] },
    ]);
  });

  test("reports separate inspect and exit failure counts when both occur in --force", async () => {
    const fx = await createFixture({ driverOptions: { statusMany: false, ignoreSigint: true } });
    const badInspect = await fx.addLane("bad-inspect", {
      observation: {
        state: "done",
        activeAt: isoAgo(48 * 3600),
        changedAt: isoAgo(48 * 3600),
      },
    });
    await fx.addLane("stubborn-exit", {
      observation: {
        state: "working",
        activeAt: isoAgo(48 * 3600),
        changedAt: isoAgo(48 * 3600),
      },
    });
    const origStatus = fx.driver.status.bind(fx.driver);
    fx.driver.status = async (session) => {
      if (session === badInspect.session) throw new Error("inspect broke");
      return origStatus(session);
    };

    let caught;
    try {
      await runReapAgents(fx.ctx, { force: true }, { pollAttempts: 2, pollIntervalMs: 1 });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(LaneError);
    expect(caught?.message).toBe("failed to inspect 1 and exit 1 agent(s)");
  });

  test("exits 1 and omits empty-state message when local discovery is unreachable", async () => {
    const fx = await createFixture();
    await fx.addLane("unreachable-local", {
      observation: {
        state: "working",
        activeAt: isoAgo(48 * 3600),
        changedAt: isoAgo(48 * 3600),
      },
    });
    const origCwd = fx.ctx.cwd;
    const origIoFor = fx.ctx.ioFor;
    fx.ctx.cwd = fx.ctx.dirs.state;
    fx.ctx.ioFor = async (host, mux) => {
      if (host === "local") throw new Error("local io unavailable");
      return origIoFor(host, mux);
    };
    try {
      const code = await runReapAgents(fx.ctx, {});
      const { stdout, stderr } = fx.getOutput();
      expect(code).toBe(1);
      expect(stdout).toBe("");
      expect(stderr).toContain("Error: incomplete local lane discovery");
    } finally {
      fx.ctx.cwd = origCwd;
      fx.ctx.ioFor = origIoFor;
    }
  });

  test("sleeps before every poll so C-c waits the full attempts * intervalMs before escalating to C-d", async () => {
    const fx = await createFixture({ driverOptions: { ignoreSigint: true } });
    const stubborn = await fx.addLane("full-wait", {
      observation: {
        state: "working",
        activeAt: isoAgo(48 * 3600),
        changedAt: isoAgo(48 * 3600),
      },
    });
    let ccTime = 0;
    let cdTime = 0;
    const origKeys = fx.driver.keys.bind(fx.driver);
    fx.driver.keys = async (session, keys) => {
      if (keys[0] === "C-c") ccTime = performance.now();
      if (keys[0] === "C-d") cdTime = performance.now();
      return origKeys(session, keys);
    };

    let caught;
    try {
      await runReapAgents(
        fx.ctx,
        { force: true },
        { pollAttempts: 5, pollIntervalMs: 40, pollDeadlineMs: 500 },
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(LaneError);
    expect(cdTime - ccTime).toBeGreaterThanOrEqual(185);
    expect(fx.driver.calls.keys.filter((k) => k.session === stubborn.session)).toEqual([
      { session: stubborn.session, keys: ["C-c"] },
      { session: stubborn.session, keys: ["C-d"] },
    ]);
  });

  test("default pollForExit lets the 20th slow status call finish without sending C-d", async () => {
    const fx = await createFixture({ driverOptions: { ignoreSigint: true } });
    const graceful = await fx.addLane("graceful-20th", {
      observation: {
        state: "working",
        activeAt: isoAgo(48 * 3600),
        changedAt: isoAgo(48 * 3600),
      },
    });
    let pollsAfterCc = 0;
    let ccSent = false;
    const origKeys = fx.driver.keys.bind(fx.driver);
    fx.driver.keys = async (session, keys) => {
      if (keys[0] === "C-c") ccSent = true;
      return origKeys(session, keys);
    };
    const origStatus = fx.driver.status.bind(fx.driver);
    fx.driver.status = async (session) => {
      if (ccSent) {
        pollsAfterCc++;
        if (pollsAfterCc === 20) {
          await new Promise((r) => setTimeout(r, 25));
          return null;
        }
      }
      return origStatus(session);
    };

    const code = await runReapAgents(fx.ctx, { force: true });
    expect(code).toBe(0);
    expect(pollsAfterCc).toBe(20);
    expect(fx.driver.calls.keys.filter((k) => k.session === graceful.session)).toEqual([
      { session: graceful.session, keys: ["C-c"] },
    ]);
  });
});
