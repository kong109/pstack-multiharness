import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { main } from "../plugins/pstack/skills/lane/scripts/lib/cli.mjs";
import { WAIT_CLOCK, decide, runLoop } from "../plugins/pstack/skills/lane/scripts/lib/commands/wait.mjs";
import { defaultContext } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { writeLane, writePointer, writeSent } from "../plugins/pstack/skills/lane/scripts/lib/lanes.mjs";
import { POLL_INTERVAL_MS } from "../plugins/pstack/skills/lane/scripts/lib/status.mjs";
import { loadCases } from "../tools/lane-parity/cases.mjs";

const BASE_MS = Date.parse("2026-06-15T12:00:00.000Z");

/** @type {string[]} */
const tempDirs = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

/** @param {number} [startWallMs] @param {(n: number) => Promise<void>} [onSleep] */
function createFakeClock(startWallMs = BASE_MS, onSleep) {
  let monoMs = 0;
  let wallMs = startWallMs;
  let sleepCount = 0;
  /** @type {number[]} */
  const sleeps = [];
  return {
    sleeps,
    clock: {
      nowMs: () => monoMs,
      wallNowMs: () => wallMs,
      /** @param {number} ms */
      sleep: async (ms) => {
        sleeps.push(ms);
        monoMs += ms;
        wallMs += ms;
        if (onSleep) await onSleep(++sleepCount);
      },
    },
    /** @param {number} ms */
    advance(ms) { monoMs += ms; wallMs += ms; },
    /** @param {number} ms */
    advanceWall(ms) { wallMs += ms; },
  };
}

/** @param {string} state @param {string | null} [changedAt] @param {string} [nowIso] */
function obs(state, changedAt = new Date(BASE_MS).toISOString(), nowIso = new Date(BASE_MS).toISOString()) {
  return { state, changedAt, activeAt: changedAt, now: nowIso };
}

/** @param {string} state @param {any} [extra] */
function live(state, extra = {}) {
  return {
    kind: "live",
    seen: extra.seen ?? obs(state),
    fence: extra.fence ?? null,
    launch: extra.launch ?? null,
    mux: extra.mux ?? "rex",
  };
}

/** @param {string} [host] */
const gone = (host = "local") => ({ kind: "gone", host });

/** @param {string} name @param {any} [over] */
const lane = (name, over = {}) => ({ name, seenAgent: over.seenAgent ?? false, reached: over.reached ?? false });

/** @param {any} [over] */
const dOpts = (over = {}) => ({ targetStatus: over.targetStatus ?? "done", any: over.any ?? false, elapsedMs: over.elapsedMs ?? 5_000 });

/** @param {ReturnType<typeof createTestDriver>} driver @param {string} name @param {string} cwd */
function openAgent(driver, name, cwd) {
  return driver.open(null, {
    name, cwd,
    windows: [{ panes: [{ run: "stub-agent", agent: true }] }],
    mode: "window", focus: false,
  });
}

/** @param {string[]} args @param {string} cwd */
function git(args, cwd) {
  execFileSync("git", args, {
    cwd, stdio: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test User", GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User", GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

/** @param {{ driverWrap?: (d: ReturnType<typeof createTestDriver>) => any, onDriverFor?: (mux: string) => void, clock?: any, remoteIo?: any }} [fOpts] */
async function createFixture(fOpts = {}) {
  const root = await mkdtemp(join(tmpdir(), "lane-wait-"));
  tempDirs.push(root);
  const repo = join(root, "repo");
  git(["init", "-b", "main", repo], root);
  git(["commit", "--allow-empty", "-m", "init"], repo);

  const now = () => new Date(fOpts.clock ? fOpts.clock.wallNowMs() : BASE_MS);
  const rawDriver = createTestDriver({ id: "rex", now });
  const driver = fOpts.driverWrap ? fOpts.driverWrap(rawDriver) : rawDriver;
  let stdout = "";
  let stderr = "";

  const ctx = defaultContext({
    cwd: repo,
    home: join(root, "home"),
    dirs: { config: join(root, "config"), state: join(root, "state") },
    now,
    stdout: { write(chunk) { stdout += chunk; } },
    stderr: { write(chunk) { stderr += chunk; } },
    driverFor: async (mux) => { fOpts.onDriverFor?.(mux); return driver; },
    ioFor: async (host) => (host === "local" ? ctx.local : (fOpts.remoteIo ?? ctx.local)),
  });
  if (fOpts.clock) /** @type {any} */ (ctx)[WAIT_CLOCK] = fOpts.clock;

  /** @param {string} handle @param {any} [laneOpts] */
  async function addLane(handle, laneOpts = {}) {
    const wtPath = laneOpts.worktreePath ?? join(root, "repo__worktrees", handle);
    const branch = laneOpts.branch ?? `feat/${handle}`;
    git(["worktree", "add", "-b", branch, wtPath, "main"], repo);

    let session = laneOpts.session ?? null;
    if (laneOpts.openSession !== false && session === null) session = await openAgent(rawDriver, handle, wtPath);
    if (session !== null && laneOpts.observation !== undefined) rawDriver.setStatus(session, laneOpts.observation);

    /** @type {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Lane} */
    const record = {
      handle, project: laneOpts.project ?? "repo", host: laneOpts.host ?? "local", mux: laneOpts.mux ?? "rex",
      worktree: wtPath, branch, base: "main", agent: "claude", session, launch: laneOpts.launch ?? null,
      epoch: "test-epoch-1", extraWindows: [], mode: "window", target: null, parentSession: null,
      headless: false, homecoming: null, createdAt: new Date(BASE_MS).toISOString(),
    };
    await writeLane(record.host === "local" ? ctx.local : (fOpts.remoteIo ?? ctx.local), record);
    await writePointer(ctx, record);
    return { lane: record, worktree: wtPath, session };
  }

  /** @param {string[]} argv */
  async function runCli(argv) {
    stdout = "";
    stderr = "";
    const code = await main(argv, ctx);
    return { code, stdout, stderr };
  }

  return { root, repo, ctx, driver: rawDriver, addLane, runCli };
}

describe("decide table", () => {
  const t0 = new Date(BASE_MS);
  const t5 = new Date(BASE_MS + 5_000);
  const t35 = new Date(BASE_MS + 35_000);
  const prompted = { at: t0.toISOString(), prompted: true };
  const unknown35 = obs("unknown", null, t35.toISOString());
  const fence = { at: t0.toISOString(), state: /** @type {const} */ ("done"), changedAt: new Date(BASE_MS - 1_000).toISOString() };

  const rows = [
    {
      name: "exit 0: all lanes reached target (done + error->done)",
      carried: [lane("a"), lane("b")], pass: { a: live("done"), b: live("error") }, now: t5, opts: dOpts(),
      expect: { exit: { code: 0, text: "a: done (5s)\nb: done (5s)\n" }, output: "", carried: [lane("a", { seenAgent: true, reached: true }), lane("b", { seenAgent: true, reached: true })] },
    },
    {
      name: "exit 0: --any succeeds when one lane reaches target",
      carried: [lane("a"), lane("b")], pass: { a: live("working"), b: live("done") }, now: t5, opts: dOpts({ any: true }),
      expect: { exit: { code: 0, text: "b: done (5s)\n" }, output: "", carried: [lane("a", { seenAgent: true }), lane("b", { seenAgent: true, reached: true })] },
    },
    {
      name: "exit 0: --any prints only the first winner in CLI order when two lanes reach target",
      carried: [lane("a"), lane("b")], pass: { a: live("done"), b: live("done") }, now: t5, opts: dOpts({ any: true }),
      expect: { exit: { code: 0, text: "a: done (5s)\n" }, output: "", carried: [lane("a", { seenAgent: true, reached: true }), lane("b", { seenAgent: true })] },
    },
    {
      name: "exit 0: local worktree removed (seenAgent=true) -> merged",
      carried: [lane("a", { seenAgent: true })], pass: { a: gone("local") }, now: t5, opts: dOpts(),
      expect: { exit: { code: 0, text: "a: merged (5s)\n" }, output: "", carried: [lane("a", { seenAgent: true, reached: true })] },
    },
    {
      name: "exit 0: local worktree removed (seenAgent=false) -> merged",
      carried: [lane("a")], pass: { a: gone("local") }, now: t5, opts: dOpts(),
      expect: { exit: { code: 0, text: "a: merged (5s)\n" }, output: "", carried: [lane("a", { reached: true })] },
    },
    {
      name: "exit 0: remote worktree removed (seenAgent=true) -> removed",
      carried: [lane("r", { seenAgent: true })], pass: { r: gone("box") }, now: t5, opts: dOpts(),
      expect: { exit: { code: 0, text: "r: removed (5s)\n" }, output: "", carried: [lane("r", { seenAgent: true, reached: true })] },
    },
    {
      name: "exit 0: remote worktree removed (seenAgent=false) -> removed",
      carried: [lane("r")], pass: { r: gone("box") }, now: t5, opts: dOpts(),
      expect: { exit: { code: 0, text: "r: removed (5s)\n" }, output: "", carried: [lane("r", { reached: true })] },
    },
    {
      name: "exit 3: agent exited after seenAgent=true",
      carried: [lane("a", { seenAgent: true })], pass: { a: { kind: "no_agent" } }, now: t5, opts: dOpts(),
      expect: { exit: { code: 3, text: "a: agent exited unexpectedly\n" }, output: "", carried: [lane("a", { seenAgent: true })] },
    },
    {
      name: "never exits 3 when seenAgent=false and no_agent",
      carried: [lane("a")], pass: { a: { kind: "no_agent" } }, now: t5, opts: dOpts(),
      expect: { exit: null, output: "", carried: [lane("a")] },
    },
    {
      name: "exit 4: prompted agent stalled past 30s grace",
      carried: [lane("a")], pass: { a: live("unknown", { seen: unknown35, launch: prompted }) }, now: t35, opts: dOpts({ elapsedMs: 35_000 }),
      expect: {
        exit: { code: 4, text: "a: stalled: no status hook 30s after launch. Run `lane capture a` to see its screen, and answer any prompt with `lane send a`.\n" },
        output: "", carried: [lane("a", { seenAgent: true })],
      },
    },
    {
      name: "--any: reached wins over stalled in same pass",
      carried: [lane("a"), lane("b")], pass: { a: live("unknown", { seen: unknown35, launch: prompted }), b: live("done") }, now: t35, opts: dOpts({ any: true, elapsedMs: 35_000 }),
      expect: { exit: { code: 0, text: "b: done (35s)\n" }, output: "", carried: [lane("a", { seenAgent: true }), lane("b", { seenAgent: true, reached: true })] },
    },
    {
      name: "--any: reached wins over exited in same pass",
      carried: [lane("a", { seenAgent: true }), lane("b")], pass: { a: { kind: "no_agent" }, b: live("done") }, now: t5, opts: dOpts({ any: true }),
      expect: { exit: { code: 0, text: "b: done (5s)\n" }, output: "", carried: [lane("a", { seenAgent: true }), lane("b", { seenAgent: true, reached: true })] },
    },
    {
      name: "without --any: A reaches done while B is still working",
      carried: [lane("a"), lane("b")], pass: { a: live("done"), b: live("working") }, now: t5, opts: dOpts(),
      expect: { exit: null, output: "a: done (5s)\n", carried: [lane("a", { seenAgent: true, reached: true }), lane("b", { seenAgent: true })] },
    },
    {
      name: "sent fence blocks stale done before 120s",
      carried: [lane("a")], pass: { a: live("done", { seen: obs("done", fence.changedAt, new Date(BASE_MS + 60_000).toISOString()), fence }) },
      now: new Date(BASE_MS + 60_000), opts: dOpts({ elapsedMs: 60_000 }),
      expect: { exit: null, output: "", carried: [lane("a", { seenAgent: true })] },
    },
    {
      name: "sent fence admits newer changedAt",
      carried: [lane("a")], pass: { a: live("done", { seen: obs("done", new Date(BASE_MS + 2_000).toISOString(), t5.toISOString()), fence }) },
      now: t5, opts: dOpts(),
      expect: { exit: { code: 0, text: "a: done (5s)\n" }, output: "", carried: [lane("a", { seenAgent: true, reached: true })] },
    },
    {
      name: "sent fence lapses at 120s",
      carried: [lane("a")], pass: { a: live("done", { seen: obs("done", fence.changedAt, new Date(BASE_MS + 120_000).toISOString()), fence }) },
      now: new Date(BASE_MS + 120_000), opts: dOpts({ elapsedMs: 120_000 }),
      expect: { exit: { code: 0, text: "a: done (2m 00s)\n" }, output: "", carried: [lane("a", { seenAgent: true, reached: true })] },
    },
    {
      name: "tmux lane never stalls past 30s grace even with prompted launch",
      carried: [lane("t")], pass: { t: live("unknown", { seen: unknown35, launch: prompted, mux: "tmux" }) },
      now: t35, opts: dOpts({ elapsedMs: 35_000 }),
      expect: { exit: null, output: "", carried: [lane("t", { seenAgent: true })] },
    },
    {
      name: "unreachable host keeps carried state and never triggers exit 3 or gone",
      carried: [lane("r", { seenAgent: true })], pass: { r: { kind: "unreachable" } }, now: t35, opts: dOpts({ elapsedMs: 35_000 }),
      expect: { exit: null, output: "", carried: [lane("r", { seenAgent: true })] },
    },
    {
      name: "exit 3 precedes exit 4 when both occur without --any",
      carried: [lane("s"), lane("e", { seenAgent: true })], pass: { s: live("unknown", { seen: unknown35, launch: prompted }), e: { kind: "no_agent" } },
      now: t35, opts: dOpts({ elapsedMs: 35_000 }),
      expect: { exit: { code: 3, text: "e: agent exited unexpectedly\n" }, output: "", carried: [lane("s", { seenAgent: true }), lane("e", { seenAgent: true })] },
    },
    {
      name: "target status waiting matches blocked driver state",
      carried: [lane("w")], pass: { w: live("blocked") }, now: t5, opts: dOpts({ targetStatus: "waiting" }),
      expect: { exit: { code: 0, text: "w: waiting (5s)\n" }, output: "", carried: [lane("w", { seenAgent: true, reached: true })] },
    },
  ];

  for (const row of rows) {
    test(row.name, () => {
      const res = decide(row.carried, row.pass, row.now, row.opts);
      expect(res.exit).toEqual(row.expect.exit);
      expect(res.output).toBe(row.expect.output);
      expect(res.carried).toEqual(row.expect.carried);
    });
  }
});

describe("runLoop", () => {
  test("times out with --timeout 0 immediately without reading", async () => {
    const fake = createFakeClock();
    let reads = 0;
    let stderr = "";
    const code = await runLoop(
      [lane("a"), lane("b")],
      async () => { reads++; return {}; },
      { clock: fake.clock, stderr: { write(t) { stderr += t; } }, targetStatus: "done", any: false, timeoutMs: 0 },
    );
    expect(code).toBe(1);
    expect(reads).toBe(0);
    expect(stderr).toBe("Timeout waiting for: a, b\n");
  });

  test("sleeps full 2000ms tick even when remaining timeout is shorter, and lists remaining in CLI order", async () => {
    const fake = createFakeClock();
    let stderr = "";
    const code = await runLoop(
      [lane("first"), lane("done-one"), lane("last")],
      async () => ({ first: live("working"), "done-one": live("done"), last: live("working") }),
      { clock: fake.clock, stderr: { write(t) { stderr += t; } }, targetStatus: "done", any: false, timeoutMs: 1_000 },
    );
    expect(code).toBe(1);
    expect(fake.sleeps).toEqual([POLL_INTERVAL_MS.wait]);
    expect(stderr).toBe("done-one: done (0s)\nTimeout waiting for: first, last\n");
  });

  test("exact deadline elapsed === timeoutMs gets a pass; elapsed > timeoutMs times out", async () => {
    const fake = createFakeClock();
    /** @type {number[]} */
    const passAt = [];
    let stderr = "";
    const code = await runLoop(
      [lane("a")],
      async () => { passAt.push(fake.clock.nowMs()); return { a: live("working") }; },
      { clock: fake.clock, stderr: { write(t) { stderr += t; } }, targetStatus: "done", any: false, timeoutMs: 4_000 },
    );
    expect(code).toBe(1);
    expect(passAt).toEqual([0, 2_000, 4_000]);
    expect(fake.sleeps).toEqual([2_000, 2_000, 2_000]);
    expect(stderr).toBe("Timeout waiting for: a\n");
  });

  test("wall clock jump during wait does not distort printed monotonic elapsed time", async () => {
    const fake = createFakeClock();
    let round = 0;
    let stderr = "";
    const code = await runLoop(
      [lane("a")],
      async () => {
        round++;
        if (round === 1) { fake.advanceWall(600_000); return { a: live("working") }; }
        return { a: live("done") };
      },
      { clock: fake.clock, stderr: { write(t) { stderr += t; } }, targetStatus: "done", any: false, timeoutMs: 10_000 },
    );
    expect(code).toBe(0);
    expect(stderr).toBe("a: done (2s)\n");
  });

  test("paces passes >= 2000ms apart and makes <= 6 rounds for 15 lanes over 10s", async () => {
    const fake = createFakeClock();
    const lanes = Array.from({ length: 15 }, (_, i) => lane(`lane-${i}`));
    /** @type {number[]} */
    const passStarts = [];
    let stderr = "";
    const code = await runLoop(
      lanes,
      async (st) => {
        passStarts.push(fake.clock.nowMs());
        fake.advance(50);
        return Object.fromEntries(st.map((l) => [l.name, live("working")]));
      },
      { clock: fake.clock, stderr: { write(t) { stderr += t; } }, targetStatus: "done", any: false, timeoutMs: 10_000 },
    );
    expect(code).toBe(1);
    expect(passStarts.length).toBeLessThanOrEqual(6);
    for (let i = 1; i < passStarts.length; i++) {
      expect(passStarts[i] - passStarts[i - 1]).toBeGreaterThanOrEqual(POLL_INTERVAL_MS.wait);
    }
    expect(stderr).toContain("Timeout waiting for: lane-0");
  });

  test("never overlaps async reads and emits intermediate progress before final exit", async () => {
    const fake = createFakeClock();
    let active = 0;
    let maxActive = 0;
    let round = 0;
    /** @type {string[]} */
    const chunks = [];
    const code = await runLoop(
      [lane("a"), lane("b")],
      async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await Promise.resolve();
        round++;
        const pass = round === 1 ? { a: live("done"), b: live("working") } : { b: live("done") };
        active--;
        return pass;
      },
      { clock: fake.clock, stderr: { write(t) { chunks.push(t); } }, targetStatus: "done", any: false, timeoutMs: 10_000 },
    );
    expect(code).toBe(0);
    expect(maxActive).toBe(1);
    expect(chunks).toEqual(["a: done (0s)\n", "b: done (2s)\n"]);
  });
});

describe("lane wait integration", () => {
  test("CLI validation: invalid --status, notFound, ambiguous, invalid --timeout, missing args, unknown flag", async () => {
    const fx = await createFixture();
    await fx.addLane("alpha", { branch: "feat/alpha", observation: { state: "done" } });

    expect(await fx.runCli(["wait", "--status", "bogus", "alpha"])).toEqual({
      code: 1, stdout: "", stderr: "Error: Invalid status 'bogus'. Must be: working, waiting, done\n",
    });

    const missing = await fx.runCli(["wait", "does-not-exist"]);
    expect(missing.code).toBe(1);
    expect(missing.stdout).toBe("");
    expect(missing.stderr).toContain("Error:");

    await fx.addLane("dup", { project: "proj-a", branch: "feat/dup-a", observation: { state: "done" } });
    await fx.addLane("dup", { project: "proj-b", branch: "feat/dup-b", worktreePath: join(fx.root, "repo__worktrees", "dup-b"), observation: { state: "done" } });
    const ambig = await fx.runCli(["wait", "dup"]);
    expect(ambig.code).toBe(1);
    expect(ambig.stdout).toBe("");
    expect(ambig.stderr).toContain("Error:");

    for (const argv of [
      ["wait", "--timeout", "-1", "alpha"],
      ["wait", "--timeout", "abc", "alpha"],
      ["wait", "--timeout", "99999999999999999", "alpha"],
      ["wait"],
      ["wait", "--nope", "alpha"],
    ]) {
      const res = await fx.runCli(argv);
      expect(res.code).toBe(2);
      expect(res.stdout).toBe("");
    }

    expect(await fx.runCli(["wait", "alpha", "alpha"])).toEqual({ code: 0, stdout: "", stderr: "alpha: done (0s)\n" });
  });

  test("batches 15 lanes via statusMany (<= 6 calls over 10s), skips bystanders, stops querying reached lanes", async () => {
    const fake = createFakeClock();
    /** @type {string[][]} */
    const batchCalls = [];
    let statusCalls = 0;

    const fx = await createFixture({
      clock: fake.clock,
      driverWrap: (raw) => ({
        ...raw,
        async status(s) { statusCalls++; return raw.status(s); },
        async statusMany(sessions) {
          batchCalls.push([...sessions]);
          const map = new Map();
          for (const s of sessions) map.set(s, await raw.status(s));
          if (batchCalls.length === 2) {
            raw.setStatus(sessions[0], { state: "done" });
            map.set(sessions[0], await raw.status(sessions[0]));
          }
          return map;
        },
      }),
    });

    const bystander = await fx.addLane("bystander", { observation: { state: "working" } });
    const names = [];
    for (let i = 0; i < 15; i++) {
      names.push(`w-${i}`);
      await fx.addLane(`w-${i}`, { observation: { state: "working" } });
    }

    const res = await fx.runCli(["wait", "--timeout", "10", ...names]);
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(statusCalls).toBe(0);
    expect(batchCalls.length).toBeLessThanOrEqual(6);
    expect(batchCalls.every((c) => !c.includes(/** @type {string} */ (bystander.session)))).toBe(true);
    expect(batchCalls[0].length).toBe(15);
    expect(batchCalls[2].length).toBe(14);
  }, 15_000);

  test("falls back to sequential driver.status only for session keys omitted by statusMany", async () => {
    const fake = createFakeClock();
    /** @type {string[]} */
    const fallbackSessions = [];
    const fx = await createFixture({
      clock: fake.clock,
      driverWrap: (raw) => ({
        ...raw,
        async status(s) { fallbackSessions.push(s); return raw.status(s); },
        async statusMany(sessions) { return new Map([[sessions[0], await raw.status(sessions[0])]]); },
      }),
    });

    const a = await fx.addLane("a", { observation: { state: "done" } });
    const b = await fx.addLane("b", { observation: { state: "done" } });
    const res = await fx.runCli(["wait", "a", "b"]);
    expect(res.code).toBe(0);
    expect(fallbackSessions).toEqual([/** @type {string} */ (b.session)]);
    expect(fallbackSessions).not.toContain(/** @type {string} */ (a.session));
  });

  test("falls back to sequential non-overlapping driver.status when statusMany is absent (<= 90 calls)", async () => {
    const fake = createFakeClock();
    let statusCalls = 0;
    let active = 0;
    let maxActive = 0;

    const fx = await createFixture({
      clock: fake.clock,
      driverWrap: (raw) => {
        const wrapped = { ...raw };
        delete wrapped.statusMany;
        wrapped.status = async (s) => {
          statusCalls++;
          active++;
          maxActive = Math.max(maxActive, active);
          await Promise.resolve();
          const result = await raw.status(s);
          active--;
          return result;
        };
        return wrapped;
      },
    });

    const names = [];
    for (let i = 0; i < 15; i++) {
      names.push(`s-${i}`);
      await fx.addLane(`s-${i}`, { observation: { state: "working" } });
    }

    const res = await fx.runCli(["wait", "--timeout", "10", ...names]);
    expect(res.code).toBe(1);
    expect(statusCalls).toBeLessThanOrEqual(90);
    expect(maxActive).toBe(1);
  }, 15_000);

  test("unreachable host during poll keeps waiting until recovery without falling back to status", async () => {
    const fake = createFakeClock();
    let round = 0;
    let statusFallbackCalls = 0;
    const fx = await createFixture({
      clock: fake.clock,
      driverWrap: (raw) => ({
        ...raw,
        async status(s) { statusFallbackCalls++; return raw.status(s); },
        async statusMany(sessions) {
          round++;
          if (round === 1) return new Map(sessions.map((s) => [s, obs("working")]));
          if (round === 2) throw new Error("ssh transport lost");
          return new Map(sessions.map((s) => [s, obs("done")]));
        },
      }),
    });

    await fx.addLane("flaky", { observation: { state: "working" } });
    const res = await fx.runCli(["wait", "--timeout", "10", "flaky"]);
    expect(res.code).toBe(0);
    expect(statusFallbackCalls).toBe(0);
    expect(res.stderr).toBe("flaky: done (4s)\n");
  });

  test("mid-wait sent.json update blocks stale done on pass 2 (no fence caching)", async () => {
    /** @type {((n: number) => Promise<void>) | null} */
    let onSleep = null;
    const fake = createFakeClock(BASE_MS, async (n) => { if (onSleep) await onSleep(n); });
    const fx = await createFixture({ clock: fake.clock });
    const staleAt = new Date(BASE_MS - 1_000).toISOString();
    const created = await fx.addLane("fenced", { observation: { state: "working", changedAt: staleAt } });
    onSleep = async (n) => {
      if (n === 1) {
        await writeSent(fx.ctx.local, created.worktree, { at: new Date(BASE_MS + 2_000).toISOString(), state: "done", changedAt: staleAt });
        fx.driver.setStatus(/** @type {string} */ (created.session), { state: "done", changedAt: staleAt });
      } else if (n === 2) {
        fx.driver.setStatus(/** @type {string} */ (created.session), { state: "done", changedAt: new Date(BASE_MS + 4_000).toISOString() });
      }
    };
    expect(await fx.runCli(["wait", "--timeout", "10", "fenced"])).toEqual({ code: 0, stdout: "", stderr: "fenced: done (4s)\n" });
  });

  test("replacement session after seenAgent=true is discovered via readLane instead of false exit 3", async () => {
    /** @type {((n: number) => Promise<void>) | null} */
    let onSleep = null;
    const fake = createFakeClock(BASE_MS, async (n) => { if (onSleep) await onSleep(n); });
    const fx = await createFixture({ clock: fake.clock });
    const created = await fx.addLane("restarted", { observation: { state: "working" } });
    onSleep = async (n) => {
      if (n !== 1) return;
      await fx.driver.close(/** @type {string} */ (created.session));
      const nextSession = await openAgent(fx.driver, "restarted-2", created.worktree);
      fx.driver.setStatus(nextSession, { state: "done" });
      await writeLane(fx.ctx.local, { ...created.lane, session: nextSession });
    };
    expect(await fx.runCli(["wait", "--timeout", "10", "restarted"])).toEqual({ code: 0, stdout: "", stderr: "restarted: done (2s)\n" });
  });

  test("multiple newly attached lanes batch via statusMany without calling status", async () => {
    /** @type {string[][]} */
    const batchCalls = [];
    let statusCalls = 0;
    /** @type {((n: number) => Promise<void>) | null} */
    let onSleep = null;
    const fake = createFakeClock(BASE_MS, async (n) => { if (onSleep) await onSleep(n); });
    const fx = await createFixture({
      clock: fake.clock,
      driverWrap: (raw) => ({
        ...raw,
        async status(s) { statusCalls++; return raw.status(s); },
        async statusMany(sessions) {
          batchCalls.push([...sessions]);
          const map = new Map();
          for (const s of sessions) map.set(s, await raw.status(s));
          return map;
        },
      }),
    });
    const a = await fx.addLane("late-a", { openSession: false, session: null });
    const b = await fx.addLane("late-b", { openSession: false, session: null });
    onSleep = async (n) => {
      if (n !== 1) return;
      for (const item of [a, b]) {
        const s = await openAgent(fx.driver, item.lane.handle, item.worktree);
        fx.driver.setStatus(s, { state: "done" });
        await writeLane(fx.ctx.local, { ...item.lane, session: s });
      }
    };
    const res = await fx.runCli(["wait", "--timeout", "10", "late-a", "late-b"]);
    expect(res.code).toBe(0);
    expect(statusCalls).toBe(0);
    expect(batchCalls.some((c) => c.length === 2)).toBe(true);
  });

  test("mid-wait mux update (rex->tmux prevents stall; tmux->rex detects stall)", async () => {
    for (const [fromMux, toMux, wantCode] of [["rex", "tmux", 1], ["tmux", "rex", 4]]) {
      /** @type {((n: number) => Promise<void>) | null} */
      let onSleep = null;
      const fake = createFakeClock(BASE_MS, async (n) => { if (onSleep) await onSleep(n); });
      const fx = await createFixture({ clock: fake.clock });
      const created = await fx.addLane("flip", { mux: fromMux, openSession: false, session: null });
      onSleep = async (n) => {
        if (n !== 1) return;
        const s = await openAgent(fx.driver, "flip", created.worktree);
        fx.driver.setStatus(s, { state: "unknown", changedAt: null });
        await writeLane(fx.ctx.local, {
          ...created.lane,
          mux: /** @type {"rex" | "tmux"} */ (toMux),
          session: s,
          launch: { at: new Date(BASE_MS - 40_000).toISOString(), prompted: true },
        });
      };
      expect((await fx.runCli(["wait", "--timeout", "2", "flip"])).code).toBe(wantCode);
    }
  });

  test("agent reporting working on pass 1 then unknown past 30s does not falsely stall", async () => {
    /** @type {((n: number) => Promise<void>) | null} */
    let onSleep = null;
    const fake = createFakeClock(BASE_MS, async (n) => { if (onSleep) await onSleep(n); });
    const fx = await createFixture({ clock: fake.clock });
    const created = await fx.addLane("hooked", {
      launch: { at: new Date(BASE_MS - 40_000).toISOString(), prompted: true },
      observation: { state: "working" },
    });
    onSleep = async (n) => {
      if (n === 1) fx.driver.setStatus(/** @type {string} */ (created.session), { state: "unknown", changedAt: null });
    };
    const res = await fx.runCli(["wait", "--timeout", "2", "hooked"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toBe("Timeout waiting for: hooked\n");
  });

  test("slow target resolution consuming timeout budget times out immediately on loop entry", async () => {
    const fake = createFakeClock();
    let statusCalls = 0;
    const fx = await createFixture({
      clock: fake.clock,
      onDriverFor: () => fake.advance(5_000),
      driverWrap: (raw) => ({
        ...raw,
        async status(s) { statusCalls++; return raw.status(s); },
        async statusMany(sessions) { statusCalls++; return new Map(sessions.map((s) => [s, obs("done")])); },
      }),
    });
    await fx.addLane("slow-lookup", { observation: { state: "done" } });
    expect(await fx.runCli(["wait", "--timeout", "3", "slow-lookup"])).toEqual({
      code: 1, stdout: "", stderr: "Timeout waiting for: slow-lookup\n",
    });
    expect(statusCalls).toBe(0);
  });

  test("worktree removed mid-wait exits 0 with merged (local) and removed (remote)", async () => {
    /** @type {((n: number) => Promise<void>) | null} */
    let onLocalSleep = null;
    const fakeLocal = createFakeClock(BASE_MS, async (n) => { if (onLocalSleep) await onLocalSleep(n); });
    const fxLocal = await createFixture({ clock: fakeLocal.clock });
    const localLane = await fxLocal.addLane("gone-local", { observation: { state: "working" } });
    onLocalSleep = async (n) => {
      if (n !== 1) return;
      await fxLocal.driver.close(/** @type {string} */ (localLane.session));
      await rm(localLane.worktree, { recursive: true, force: true });
    };
    expect(await fxLocal.runCli(["wait", "--timeout", "10", "gone-local"])).toEqual({
      code: 0, stdout: "", stderr: "gone-local: merged (2s)\n",
    });

    let remoteMissing = false;
    /** @type {((n: number) => Promise<void>) | null} */
    let onRemoteSleep = null;
    const fakeRemote = createFakeClock(BASE_MS, async (n) => { if (onRemoteSleep) await onRemoteSleep(n); });
    const fxRemote = await createFixture({
      clock: fakeRemote.clock,
      remoteIo: {
        os: "linux",
        exec: async (argv, opts) => (remoteMissing && argv[0] === "node" ? { code: 0, stdout: "missing\n", stderr: "" } : fxRemote.ctx.local.exec(argv, opts)),
        put: (a, b) => fxRemote.ctx.local.put(a, b),
        read: (p) => fxRemote.ctx.local.read(p),
        shellArgv: (t) => fxRemote.ctx.local.shellArgv(t),
      },
    });
    const remoteLane = await fxRemote.addLane("gone-remote", { host: "box", observation: { state: "working" } });
    onRemoteSleep = async (n) => {
      if (n !== 1) return;
      await fxRemote.driver.close(/** @type {string} */ (remoteLane.session));
      remoteMissing = true;
    };
    expect(await fxRemote.runCli(["wait", "--timeout", "10", "gone-remote"])).toEqual({
      code: 0, stdout: "", stderr: "gone-remote: removed (2s)\n",
    });
  });

  test("partial host rebinding on ioFor failure leaves runtime intact for recovery", async () => {
    /** @type {((n: number) => Promise<void>) | null} */
    let onSleep = null;
    const fake = createFakeClock(BASE_MS, async (n) => { if (onSleep) await onSleep(n); });
    const fx = await createFixture({ clock: fake.clock });
    const { lane, worktree } = await fx.addLane("rebind-lane", { openSession: false });
    const newDriver = createTestDriver({ id: "tuios", now: () => new Date(fake.clock.wallNowMs()) });
    const newSession = await openAgent(newDriver, "rebind-lane", worktree);
    newDriver.setStatus(newSession, { state: "done" });
    onSleep = async (n) => {
      if (n === 1) await writeLane(fx.ctx.local, { ...lane, host: "box", mux: "tuios", session: newSession });
    };

    const origDriverFor = fx.ctx.driverFor;
    const origIoFor = fx.ctx.ioFor;
    let ioCalls = 0;
    fx.ctx.driverFor = async (mux) => (mux === "tuios" ? newDriver : origDriverFor(mux));
    fx.ctx.ioFor = async (host, mux) => {
      if (host === "box" && mux === "tuios") {
        ioCalls++;
        if (ioCalls === 1) throw new Error("transient ioFor failure");
        return fx.ctx.local;
      }
      return origIoFor(host, mux);
    };
    const res = await fx.runCli(["wait", "--timeout", "10", "rebind-lane"]);
    expect(res).toEqual({ code: 0, stdout: "", stderr: "rebind-lane: done (4s)\n" });
    expect(ioCalls).toBe(2);
  });

  test("failed readSent does not clear rt.launch so later stall still exits 4", async () => {
    const fake = createFakeClock(BASE_MS + 35_000);
    let pass = 0;
    const fx = await createFixture({
      clock: fake.clock,
      driverWrap: (raw) => ({
        ...raw,
        async statusMany(sessions) {
          pass++;
          const ts = new Date(BASE_MS + 35_000).toISOString();
          const o = pass === 1
            ? { state: "working", changedAt: ts, activeAt: ts, now: ts }
            : { state: "unknown", changedAt: null, activeAt: null, now: ts };
          return new Map(sessions.map((s) => [s, o]));
        },
      }),
    });
    await fx.addLane("fence-fail-stall", {
      launch: { at: new Date(BASE_MS).toISOString(), prompted: true },
      observation: { state: "working" },
    });
    const origRead = fx.ctx.local.read;
    let failSentOnce = true;
    fx.ctx.local.read = async (p) => {
      if (failSentOnce && p.endsWith("sent.json")) {
        failSentOnce = false;
        throw new Error("transient readSent failure");
      }
      return origRead(p);
    };
    const res = await fx.runCli(["wait", "--timeout", "10", "fence-fail-stall"]);
    expect(res.code).toBe(4);
    expect(res.stderr).toContain("fence-fail-stall: stalled:");
  });

  test("headless record host change from local to remote updates host and reports removed", async () => {
    let remoteMissing = false;
    let remoteInspectCalls = 0;
    /** @type {((n: number) => Promise<void>) | null} */
    let onSleep = null;
    const fake = createFakeClock(BASE_MS, async (n) => { if (onSleep) await onSleep(n); });
    const fx = await createFixture({
      clock: fake.clock,
      remoteIo: {
        os: "linux",
        exec: async (argv, opts) => {
          if (argv[0] === "node") {
            remoteInspectCalls++;
            return { code: 0, stdout: remoteMissing ? "missing\n" : "nonempty\n", stderr: "" };
          }
          return fx.ctx.local.exec(argv, opts);
        },
        put: (a, b) => fx.ctx.local.put(a, b),
        read: (p) => fx.ctx.local.read(p),
        shellArgv: (t) => fx.ctx.local.shellArgv(t),
      },
    });
    const { lane } = await fx.addLane("headless-moved", { openSession: false });
    onSleep = async (n) => {
      if (n === 1) await writeLane(fx.ctx.local, { ...lane, host: "box", session: null });
      if (n === 2) remoteMissing = true;
    };
    const res = await fx.runCli(["wait", "--timeout", "10", "headless-moved"]);
    expect(res).toEqual({ code: 0, stdout: "", stderr: "headless-moved: removed (4s)\n" });
    expect(remoteInspectCalls).toBeGreaterThanOrEqual(2);
  });

  test("tools/lane-parity/cases/wait.mjs passes loadCases policy validation", async () => {
    const casesPath = new URL("../tools/lane-parity/cases/wait.mjs", import.meta.url).pathname;
    const cases = await loadCases(casesPath);
    expect(cases.length).toBe(5);
    expect(cases.every((c) => c.command === "wait")).toBe(true);
  });
});
