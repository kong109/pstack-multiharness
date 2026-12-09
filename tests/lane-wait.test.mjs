import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { main } from "../plugins/pstack/skills/lane/scripts/lib/cli.mjs";
import { WAIT_CLOCK, decide, runLoop } from "../plugins/pstack/skills/lane/scripts/lib/commands/wait.mjs";
import { defaultContext } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { writeLane, writePointer } from "../plugins/pstack/skills/lane/scripts/lib/lanes.mjs";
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

function createFakeClock(startWallMs = BASE_MS) {
  let monoMs = 0;
  let wallMs = startWallMs;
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
      },
    },
    /** @param {number} ms */
    advance(ms) {
      monoMs += ms;
      wallMs += ms;
    },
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
  };
}

/** @param {string} name @param {any} [over] */
function lane(name, over = {}) {
  return {
    name,
    host: over.host ?? "local",
    mux: over.mux ?? "rex",
    seenAgent: over.seenAgent ?? false,
    reached: over.reached ?? false,
  };
}

/** @param {any[]} lanes @param {any} [over] */
function carried(lanes, over = {}) {
  return {
    targetStatus: over.targetStatus ?? "done",
    any: over.any ?? false,
    startMs: over.startMs ?? BASE_MS,
    lanes,
  };
}

/** @param {string[]} args @param {string} cwd */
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

/** @param {{ driverWrap?: (d: ReturnType<typeof createTestDriver>) => any, clock?: any, remoteIo?: any }} [opts] */
async function createFixture(opts = {}) {
  const root = await mkdtemp(join(tmpdir(), "lane-wait-"));
  tempDirs.push(root);
  const repo = join(root, "repo");
  git(["init", "-b", "main", repo], root);
  git(["commit", "--allow-empty", "-m", "init"], repo);

  const now = () => new Date(opts.clock ? opts.clock.wallNowMs() : BASE_MS);
  const rawDriver = createTestDriver({ id: "rex", now });
  const driver = opts.driverWrap ? opts.driverWrap(rawDriver) : rawDriver;
  let stdout = "";
  let stderr = "";

  const ctx = defaultContext({
    cwd: repo,
    home: join(root, "home"),
    dirs: { config: join(root, "config"), state: join(root, "state") },
    now,
    stdout: { write(chunk) { stdout += chunk; } },
    stderr: { write(chunk) { stderr += chunk; } },
    driverFor: async () => driver,
    ioFor: async (host) => (host === "local" ? ctx.local : (opts.remoteIo ?? ctx.local)),
  });
  if (opts.clock) /** @type {any} */ (ctx)[WAIT_CLOCK] = opts.clock;

  /** @param {string} handle @param {any} [laneOpts] */
  async function addLane(handle, laneOpts = {}) {
    const wtPath = laneOpts.worktreePath ?? join(root, "repo__worktrees", handle);
    const branch = laneOpts.branch ?? `feat/${handle}`;
    git(["worktree", "add", "-b", branch, wtPath, "main"], repo);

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
    const record = {
      handle,
      project: laneOpts.project ?? "repo",
      host: laneOpts.host ?? "local",
      mux: laneOpts.mux ?? "rex",
      worktree: wtPath,
      branch,
      base: "main",
      agent: "claude",
      session,
      launch: laneOpts.launch ?? null,
      epoch: "test-epoch-1",
      extraWindows: [],
      mode: "window",
      target: null,
      parentSession: null,
      headless: false,
      homecoming: null,
      createdAt: new Date(BASE_MS).toISOString(),
    };

    await writeLane(record.host === "local" ? ctx.local : (opts.remoteIo ?? ctx.local), record);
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
  const fence = {
    at: t0.toISOString(),
    state: /** @type {const} */ ("done"),
    changedAt: new Date(BASE_MS - 1_000).toISOString(),
  };

  const rows = [
    {
      name: "exit 0: all lanes reached target (done + error->done)",
      carried: carried([lane("a"), lane("b")]),
      pass: { a: live("done"), b: live("error") },
      now: t5,
      expect: {
        exit: { code: 0, text: "a: done (5s)\nb: done (5s)\n" },
        output: "",
        lanes: [lane("a", { seenAgent: true, reached: true }), lane("b", { seenAgent: true, reached: true })],
      },
    },
    {
      name: "exit 0: --any succeeds when one lane reaches target",
      carried: carried([lane("a"), lane("b")], { any: true }),
      pass: { a: live("working"), b: live("done") },
      now: t5,
      expect: {
        exit: { code: 0, text: "b: done (5s)\n" },
        output: "",
        lanes: [lane("a", { seenAgent: true }), lane("b", { seenAgent: true, reached: true })],
      },
    },
    {
      name: "exit 0: local worktree removed (seenAgent=true) -> merged",
      carried: carried([lane("a", { seenAgent: true })]),
      pass: { a: { kind: "gone" } },
      now: t5,
      expect: {
        exit: { code: 0, text: "a: merged (5s)\n" },
        output: "",
        lanes: [lane("a", { seenAgent: true, reached: true })],
      },
    },
    {
      name: "exit 0: local worktree removed (seenAgent=false) -> merged",
      carried: carried([lane("a")]),
      pass: { a: { kind: "gone" } },
      now: t5,
      expect: {
        exit: { code: 0, text: "a: merged (5s)\n" },
        output: "",
        lanes: [lane("a", { reached: true })],
      },
    },
    {
      name: "exit 0: remote worktree removed (seenAgent=true) -> removed",
      carried: carried([lane("r", { host: "box", seenAgent: true })]),
      pass: { r: { kind: "gone" } },
      now: t5,
      expect: {
        exit: { code: 0, text: "r: removed (5s)\n" },
        output: "",
        lanes: [lane("r", { host: "box", seenAgent: true, reached: true })],
      },
    },
    {
      name: "exit 0: remote worktree removed (seenAgent=false) -> removed",
      carried: carried([lane("r", { host: "box" })]),
      pass: { r: { kind: "gone" } },
      now: t5,
      expect: {
        exit: { code: 0, text: "r: removed (5s)\n" },
        output: "",
        lanes: [lane("r", { host: "box", reached: true })],
      },
    },
    {
      name: "exit 3: agent exited after seenAgent=true",
      carried: carried([lane("a", { seenAgent: true })]),
      pass: { a: { kind: "no_agent" } },
      now: t5,
      expect: {
        exit: { code: 3, text: "a: agent exited unexpectedly\n" },
        output: "",
        lanes: [lane("a", { seenAgent: true })],
      },
    },
    {
      name: "never exits 3 when seenAgent=false and no_agent",
      carried: carried([lane("a")]),
      pass: { a: { kind: "no_agent" } },
      now: t5,
      expect: { exit: null, output: "", lanes: [lane("a")] },
    },
    {
      name: "exit 4: prompted agent stalled past 30s grace",
      carried: carried([lane("a")]),
      pass: { a: live("unknown", { seen: unknown35, launch: prompted }) },
      now: t35,
      expect: {
        exit: {
          code: 4,
          text: "a: stalled: no status hook 30s after launch. Run `lane capture a` to see its screen, and answer any prompt with `lane send a`.\n",
        },
        output: "",
        lanes: [lane("a", { seenAgent: true })],
      },
    },
    {
      name: "--any: reached wins over stalled in same pass",
      carried: carried([lane("a"), lane("b")], { any: true }),
      pass: { a: live("unknown", { seen: unknown35, launch: prompted }), b: live("done") },
      now: t35,
      expect: {
        exit: { code: 0, text: "b: done (35s)\n" },
        output: "",
        lanes: [lane("a", { seenAgent: true }), lane("b", { seenAgent: true, reached: true })],
      },
    },
    {
      name: "--any: reached wins over exited in same pass",
      carried: carried([lane("a", { seenAgent: true }), lane("b")], { any: true }),
      pass: { a: { kind: "no_agent" }, b: live("done") },
      now: t5,
      expect: {
        exit: { code: 0, text: "b: done (5s)\n" },
        output: "",
        lanes: [lane("a", { seenAgent: true }), lane("b", { seenAgent: true, reached: true })],
      },
    },
    {
      name: "without --any: A reaches done while B is still working",
      carried: carried([lane("a"), lane("b")]),
      pass: { a: live("done"), b: live("working") },
      now: t5,
      expect: {
        exit: null,
        output: "a: done (5s)\n",
        lanes: [lane("a", { seenAgent: true, reached: true }), lane("b", { seenAgent: true })],
      },
    },
    {
      name: "sent fence blocks stale done before 120s",
      carried: carried([lane("a")]),
      pass: { a: live("done", { seen: obs("done", fence.changedAt, new Date(BASE_MS + 60_000).toISOString()), fence }) },
      now: new Date(BASE_MS + 60_000),
      expect: { exit: null, output: "", lanes: [lane("a", { seenAgent: true })] },
    },
    {
      name: "sent fence admits newer changedAt",
      carried: carried([lane("a")]),
      pass: { a: live("done", { seen: obs("done", new Date(BASE_MS + 2_000).toISOString(), t5.toISOString()), fence }) },
      now: t5,
      expect: {
        exit: { code: 0, text: "a: done (5s)\n" },
        output: "",
        lanes: [lane("a", { seenAgent: true, reached: true })],
      },
    },
    {
      name: "sent fence lapses at 120s",
      carried: carried([lane("a")]),
      pass: { a: live("done", { seen: obs("done", fence.changedAt, new Date(BASE_MS + 120_000).toISOString()), fence }) },
      now: new Date(BASE_MS + 120_000),
      expect: {
        exit: { code: 0, text: "a: done (2m 00s)\n" },
        output: "",
        lanes: [lane("a", { seenAgent: true, reached: true })],
      },
    },
    {
      name: "tmux lane never stalls past 30s grace even with prompted launch",
      carried: carried([lane("t", { mux: "tmux" })]),
      pass: { t: live("unknown", { seen: unknown35, launch: prompted }) },
      now: t35,
      expect: { exit: null, output: "", lanes: [lane("t", { mux: "tmux", seenAgent: true })] },
    },
    {
      name: "unreachable host keeps carried state and never triggers exit 3 or gone",
      carried: carried([lane("r", { host: "box", seenAgent: true })]),
      pass: { r: { kind: "unreachable" } },
      now: t35,
      expect: { exit: null, output: "", lanes: [lane("r", { host: "box", seenAgent: true })] },
    },
    {
      name: "exit 3 precedes exit 4 when both occur without --any",
      carried: carried([lane("s"), lane("e", { seenAgent: true })]),
      pass: { s: live("unknown", { seen: unknown35, launch: prompted }), e: { kind: "no_agent" } },
      now: t35,
      expect: {
        exit: { code: 3, text: "e: agent exited unexpectedly\n" },
        output: "",
        lanes: [lane("s", { seenAgent: true }), lane("e", { seenAgent: true })],
      },
    },
    {
      name: "target status waiting matches blocked driver state",
      carried: carried([lane("w")], { targetStatus: "waiting" }),
      pass: { w: live("blocked") },
      now: t5,
      expect: {
        exit: { code: 0, text: "w: waiting (5s)\n" },
        output: "",
        lanes: [lane("w", { seenAgent: true, reached: true })],
      },
    },
  ];

  for (const row of rows) {
    test(row.name, () => {
      const res = decide(row.carried, row.pass, row.now);
      expect(res.exit).toEqual(row.expect.exit);
      expect(res.output).toBe(row.expect.output);
      expect(res.carried.lanes).toEqual(row.expect.lanes);
    });
  }
});

describe("runLoop", () => {
  test("times out with --timeout 0 immediately without reading", async () => {
    const fake = createFakeClock();
    let reads = 0;
    let stderr = "";
    const code = await runLoop(
      carried([lane("a"), lane("b")]),
      async () => { reads++; return {}; },
      { clock: fake.clock, stderr: { write(t) { stderr += t; } }, timeoutMs: 0 },
    );
    expect(code).toBe(1);
    expect(reads).toBe(0);
    expect(stderr).toBe("Timeout waiting for: a, b\n");
  });

  test("times out with --timeout 1 and lists only remaining lanes in CLI order", async () => {
    const fake = createFakeClock();
    let stderr = "";
    const code = await runLoop(
      carried([lane("first"), lane("done-one"), lane("last")]),
      async () => ({ first: live("working"), "done-one": live("done"), last: live("working") }),
      { clock: fake.clock, stderr: { write(t) { stderr += t; } }, timeoutMs: 1_000 },
    );
    expect(code).toBe(1);
    expect(fake.sleeps).toEqual([1_000]);
    expect(stderr).toBe("done-one: done (0s)\nTimeout waiting for: first, last\n");
  });

  test("paces passes >= 2000ms apart and makes <= 6 rounds for 15 lanes over 10s", async () => {
    const fake = createFakeClock();
    const lanes = Array.from({ length: 15 }, (_, i) => lane(`lane-${i}`));
    /** @type {number[]} */
    const passStarts = [];
    let stderr = "";
    const code = await runLoop(
      carried(lanes),
      async (st) => {
        passStarts.push(fake.clock.nowMs());
        fake.advance(50);
        return Object.fromEntries(st.lanes.map((l) => [l.name, live("working")]));
      },
      { clock: fake.clock, stderr: { write(t) { stderr += t; } }, timeoutMs: 10_000 },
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
      carried([lane("a"), lane("b")]),
      async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await Promise.resolve();
        round++;
        const pass = round === 1 ? { a: live("done"), b: live("working") } : { b: live("done") };
        active--;
        return pass;
      },
      { clock: fake.clock, stderr: { write(t) { chunks.push(t); } }, timeoutMs: 10_000 },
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

    const badStatus = await fx.runCli(["wait", "--status", "bogus", "alpha"]);
    expect(badStatus).toEqual({
      code: 1,
      stdout: "",
      stderr: "Error: Invalid status 'bogus'. Must be: working, waiting, done\n",
    });

    const missing = await fx.runCli(["wait", "does-not-exist"]);
    expect(missing.code).toBe(1);
    expect(missing.stdout).toBe("");
    expect(missing.stderr).toContain("Error:");

    await fx.addLane("dup", { project: "proj-a", branch: "feat/dup-a", observation: { state: "done" } });
    await fx.addLane("dup", {
      project: "proj-b",
      branch: "feat/dup-b",
      worktreePath: join(fx.root, "repo__worktrees", "dup-b"),
      observation: { state: "done" },
    });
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

    const deduped = await fx.runCli(["wait", "alpha", "alpha"]);
    expect(deduped).toEqual({ code: 0, stdout: "", stderr: "alpha: done (0s)\n" });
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
  });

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
  });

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

  test("discovers mid-wait agent attachment via readLane when session starts null", async () => {
    const fake = createFakeClock();
    let sleeps = 0;
    /** @type {(() => Promise<void>) | null} */
    let onFirstSleep = null;
    const fx = await createFixture({
      clock: {
        nowMs: () => fake.clock.nowMs(),
        wallNowMs: () => fake.clock.wallNowMs(),
        sleep: async (ms) => {
          await fake.clock.sleep(ms);
          if (++sleeps === 1 && onFirstSleep) await onFirstSleep();
        },
      },
    });
    const created = await fx.addLane("late", { openSession: false, session: null });
    onFirstSleep = async () => {
      const session = await fx.driver.open(null, {
        name: "late",
        cwd: created.worktree,
        windows: [{ panes: [{ run: "stub-agent", agent: true }] }],
        mode: "window",
        focus: false,
      });
      fx.driver.setStatus(session, { state: "done" });
      await writeLane(fx.ctx.local, { ...created.lane, session });
    };

    const res = await fx.runCli(["wait", "--timeout", "10", "late"]);
    expect(res).toEqual({ code: 0, stdout: "", stderr: "late: done (2s)\n" });
  });

  test("worktree removed mid-wait exits 0 with merged (local) and removed (remote)", async () => {
    const fakeLocal = createFakeClock();
    let localSleeps = 0;
    /** @type {(() => Promise<void>) | null} */
    let onLocalSleep = null;
    const fxLocal = await createFixture({
      clock: {
        nowMs: () => fakeLocal.clock.nowMs(),
        wallNowMs: () => fakeLocal.clock.wallNowMs(),
        sleep: async (ms) => {
          await fakeLocal.clock.sleep(ms);
          if (++localSleeps === 1 && onLocalSleep) await onLocalSleep();
        },
      },
    });
    const localLane = await fxLocal.addLane("gone-local", { observation: { state: "working" } });
    onLocalSleep = async () => {
      await fxLocal.driver.close(/** @type {string} */ (localLane.session));
      await rm(localLane.worktree, { recursive: true, force: true });
    };
    const localRes = await fxLocal.runCli(["wait", "--timeout", "10", "gone-local"]);
    expect(localRes).toEqual({ code: 0, stdout: "", stderr: "gone-local: merged (2s)\n" });

    const fakeRemote = createFakeClock();
    let remoteMissing = false;
    let remoteSleeps = 0;
    const fxRemote = await createFixture({
      clock: {
        nowMs: () => fakeRemote.clock.nowMs(),
        wallNowMs: () => fakeRemote.clock.wallNowMs(),
        sleep: async (ms) => {
          await fakeRemote.clock.sleep(ms);
          if (++remoteSleeps === 1) {
            await fxRemote.driver.close(/** @type {string} */ (remoteLane.session));
            remoteMissing = true;
          }
        },
      },
      remoteIo: {
        os: "linux",
        exec: async (argv, opts) => {
          if (remoteMissing && argv[0] === "node") return { code: 0, stdout: "missing\n", stderr: "" };
          return fxRemote.ctx.local.exec(argv, opts);
        },
        put: (a, b) => fxRemote.ctx.local.put(a, b),
        read: (p) => fxRemote.ctx.local.read(p),
        shellArgv: (t) => fxRemote.ctx.local.shellArgv(t),
      },
    });
    const remoteLane = await fxRemote.addLane("gone-remote", { host: "box", observation: { state: "working" } });
    const remoteRes = await fxRemote.runCli(["wait", "--timeout", "10", "gone-remote"]);
    expect(remoteRes).toEqual({ code: 0, stdout: "", stderr: "gone-remote: removed (2s)\n" });
  });

  test("tools/lane-parity/cases/wait.mjs passes loadCases policy validation", async () => {
    const casesPath = new URL("../tools/lane-parity/cases/wait.mjs", import.meta.url).pathname;
    const cases = await loadCases(casesPath);
    expect(cases.length).toBe(5);
    expect(cases.every((c) => c.command === "wait")).toBe(true);
  });
});
