import { describe, expect, test } from "bun:test";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { LaneError } from "../plugins/pstack/skills/lane/scripts/lib/errors.mjs";
import {
  FENCE_LAPSE_MS,
  FIRST_HOOK_GRACE_MS,
  POLL_INTERVAL_MS,
  SEND_STALL_MS,
  fenceAdmits,
  fenceLapsed,
  formatElapsed,
  laneStatus,
  sameSecond,
  sleepToNextSecond,
  waitFor,
} from "../plugins/pstack/skills/lane/scripts/lib/status.mjs";

const T0_MS = Date.parse("2026-06-01T12:00:00.000Z");

/**
 * @param {number} offsetMs
 * @returns {string}
 */
function isoAt(offsetMs) {
  return new Date(T0_MS + offsetMs).toISOString();
}

/**
 * @param {number} offsetMs
 * @returns {Date}
 */
function dateAt(offsetMs) {
  return new Date(T0_MS + offsetMs);
}

/**
 * @param {Partial<import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").AgentObservation>} overrides
 * @returns {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").AgentObservation}
 */
function obs(overrides = {}) {
  return {
    state: "unknown",
    changedAt: null,
    activeAt: null,
    now: isoAt(0),
    ...overrides,
  };
}

/**
 * @param {{ status?: import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").LaneDriver["status"], watch?: import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").LaneDriver["watch"] }} overrides
 * @returns {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").LaneDriver}
 */
function stubDriver(overrides) {
  return /** @type {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").LaneDriver} */ (
    /** @type {unknown} */ (overrides)
  );
}

/**
 * @param {ReturnType<typeof createTestDriver>} driver
 * @param {{ atShell?: boolean, host?: string | null }} [opts]
 */
async function openAgentSession(driver, opts = {}) {
  const host = opts.host ?? null;
  const pane = opts.atShell ? { agent: true } : { agent: true, run: "agent" };
  return driver.open(host, {
    name: "lane-status-test",
    cwd: "/tmp",
    windows: [{ panes: [pane] }],
    mode: "window",
    focus: false,
  });
}

/**
 * @param {() => unknown} fn
 * @param {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").ErrorKind} kind
 */
function expectLaneError(fn, kind = "error") {
  let caught;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(LaneError);
  expect(caught?.kind).toBe(kind);
}

/**
 * @param {() => Promise<unknown>} fn
 * @param {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").ErrorKind} kind
 */
async function expectAsyncLaneError(fn, kind = "error") {
  let caught;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(LaneError);
  expect(caught?.kind).toBe(kind);
}

describe("exported constants", () => {
  test("document parity timeouts and frozen poll intervals", () => {
    expect(FIRST_HOOK_GRACE_MS).toBe(30_000);
    expect(SEND_STALL_MS).toBe(5_000);
    expect(FENCE_LAPSE_MS).toBe(120_000);
    expect(Object.isFrozen(POLL_INTERVAL_MS)).toBe(true);
    expect(POLL_INTERVAL_MS).toEqual({ send: 250, wait: 2000 });
  });
});

describe("laneStatus", () => {
  test("maps all six DriverState values", () => {
    const now = dateAt(0);
    expect(laneStatus(obs({ state: "working", changedAt: isoAt(0) }), null, now)).toBe("working");
    expect(laneStatus(obs({ state: "blocked", changedAt: isoAt(0) }), null, now)).toBe("waiting");
    expect(laneStatus(obs({ state: "done", changedAt: isoAt(0) }), null, now)).toBe("done");
    expect(laneStatus(obs({ state: "error", changedAt: isoAt(0) }), null, now)).toBe("done");
    expect(laneStatus(obs({ state: "idle", changedAt: isoAt(0) }), null, now)).toBeNull();
    expect(laneStatus(obs({ state: "unknown", changedAt: null }), null, now)).toBeNull();
  });

  test("stalls prompted launches with no reported state at or after 30s", () => {
    const launch = { at: isoAt(0), prompted: true };

    expect(laneStatus(obs({ state: "unknown", changedAt: null }), launch, dateAt(29_999))).toBeNull();
    expect(laneStatus(obs({ state: "unknown", changedAt: null }), launch, dateAt(30_000))).toBe("stalled");
    expect(laneStatus(obs({ state: "idle", changedAt: null }), launch, dateAt(30_000))).toBe("stalled");
    expect(laneStatus(obs({ state: "unknown", changedAt: null }), launch, dateAt(60_000))).toBe("stalled");
  });

  test("never stalls when launch is null, unprompted, or agent has reported state", () => {
    const pastGrace = dateAt(60_000);

    expect(laneStatus(obs({ state: "unknown", changedAt: null }), null, pastGrace)).toBeNull();
    expect(laneStatus(obs({ state: "unknown", changedAt: null }), { at: isoAt(0), prompted: false }, pastGrace)).toBeNull();
    expect(laneStatus(obs({ state: "idle", changedAt: isoAt(5_000) }), { at: isoAt(0), prompted: true }, pastGrace)).toBeNull();
    expect(laneStatus(obs({ state: "unknown", changedAt: isoAt(5_000) }), { at: isoAt(0), prompted: true }, pastGrace)).toBeNull();
    expect(laneStatus(obs({ state: "working", changedAt: null }), { at: isoAt(0), prompted: true }, pastGrace)).toBe("working");
    expect(laneStatus(obs({ state: "error", changedAt: null }), { at: isoAt(0), prompted: true }, pastGrace)).toBe("done");
  });

  test("uses only the controller clock for launch grace, ignoring skewed host clocks", () => {
    const launch = { at: isoAt(0), prompted: true };
    const futureHostObs = obs({ state: "unknown", changedAt: null, now: isoAt(3_600_000) });
    const pastHostObs = obs({ state: "unknown", changedAt: null, now: isoAt(-3_600_000) });

    expect(laneStatus(futureHostObs, launch, dateAt(10_000))).toBeNull();
    expect(laneStatus(pastHostObs, launch, dateAt(30_000))).toBe("stalled");
  });
});

describe("fenceAdmits, fenceLapsed, sameSecond, and sleepToNextSecond", () => {
  test("fenceAdmits handles null fence, null baseline, and unmapped states", () => {
    const noBaseline = { at: isoAt(0), state: null, changedAt: null };

    expect(fenceAdmits(null, obs({ state: "done", changedAt: isoAt(0) }))).toBe(true);
    expect(fenceAdmits(null, obs({ state: "working", changedAt: null }))).toBe(true);
    expect(fenceAdmits(null, obs({ state: "idle", changedAt: isoAt(10_000) }))).toBe(false);
    expect(fenceAdmits(null, obs({ state: "unknown", changedAt: isoAt(10_000) }))).toBe(false);

    expect(fenceAdmits(noBaseline, obs({ state: "blocked", changedAt: isoAt(0) }))).toBe(true);
    expect(fenceAdmits(noBaseline, obs({ state: "error", changedAt: null }))).toBe(true);
    expect(fenceAdmits(noBaseline, obs({ state: "idle", changedAt: isoAt(10_000) }))).toBe(false);
  });

  test("fenceAdmits uses >= for working baselines and > for other baselines at whole-second resolution", () => {
    const workingFence = { at: isoAt(0), state: "working", changedAt: "2026-06-01T12:00:10.900Z" };
    expect(fenceAdmits(workingFence, obs({ state: "done", changedAt: "2026-06-01T12:00:09.999Z" }))).toBe(false);
    expect(fenceAdmits(workingFence, obs({ state: "done", changedAt: "2026-06-01T12:00:10.100Z" }))).toBe(true);
    expect(fenceAdmits(workingFence, obs({ state: "done", changedAt: "2026-06-01T12:00:11.000Z" }))).toBe(true);
    expect(fenceAdmits(workingFence, obs({ state: "done", changedAt: null }))).toBe(false);

    for (const baselineState of /** @type {const} */ (["done", "blocked", "error", "idle", "unknown", null])) {
      const fence = { at: isoAt(0), state: baselineState, changedAt: "2026-06-01T12:00:10.100Z" };
      expect(fenceAdmits(fence, obs({ state: "done", changedAt: "2026-06-01T12:00:09.999Z" }))).toBe(false);
      expect(fenceAdmits(fence, obs({ state: "done", changedAt: "2026-06-01T12:00:10.999Z" }))).toBe(false);
      expect(fenceAdmits(fence, obs({ state: "done", changedAt: "2026-06-01T12:00:11.000Z" }))).toBe(true);
      expect(fenceAdmits(fence, obs({ state: "done", changedAt: null }))).toBe(false);
      expect(fenceAdmits(fence, obs({ state: "idle", changedAt: "2026-06-01T12:00:15.000Z" }))).toBe(false);
    }
  });

  test("fenceLapsed checks controller clock at 120s boundary", () => {
    const fence = { at: isoAt(0), state: "done", changedAt: isoAt(0) };

    expect(fenceLapsed(null, dateAt(200_000))).toBe(false);
    expect(fenceLapsed(fence, dateAt(119_999))).toBe(false);
    expect(fenceLapsed(fence, dateAt(120_000))).toBe(true);
    expect(fenceLapsed(fence, dateAt(240_000))).toBe(true);
  });

  test("sameSecond checks done/error/blocked at whole host seconds only", () => {
    expect(sameSecond(null)).toBe(false);

    for (const state of /** @type {const} */ (["done", "error", "blocked"])) {
      expect(
        sameSecond(obs({ state, changedAt: "2026-06-01T12:00:10.050Z", now: "2026-06-01T12:00:10.950Z" })),
      ).toBe(true);
      expect(
        sameSecond(obs({ state, changedAt: "2026-06-01T12:00:11.000Z", now: "2026-06-01T12:00:10.950Z" })),
      ).toBe(true);
      expect(
        sameSecond(obs({ state, changedAt: "2026-06-01T12:00:09.999Z", now: "2026-06-01T12:00:10.000Z" })),
      ).toBe(false);
      expect(sameSecond(obs({ state, changedAt: null, now: "2026-06-01T12:00:10.000Z" }))).toBe(false);
    }

    for (const state of /** @type {const} */ (["working", "idle", "unknown"])) {
      expect(
        sameSecond(obs({ state, changedAt: "2026-06-01T12:00:10.500Z", now: "2026-06-01T12:00:10.500Z" })),
      ).toBe(false);
    }
  });

  test("sleepToNextSecond handles pre-aborted signal, mid-sleep abort, and boundary timing", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const tPre = Date.now();
    await sleepToNextSecond({ signal: preAborted.signal, now: () => new Date(T0_MS) });
    expect(Date.now() - tPre).toBeLessThan(50);

    const tBoundary = Date.now();
    await sleepToNextSecond({ now: () => new Date(T0_MS + 940) });
    const elapsedBoundary = Date.now() - tBoundary;
    expect(elapsedBoundary).toBeGreaterThanOrEqual(40);
    expect(elapsedBoundary).toBeLessThan(300);

    const midAc = new AbortController();
    let settled = false;
    const exactSecondSleep = sleepToNextSecond({
      signal: midAc.signal,
      now: () => new Date(T0_MS),
    }).then(() => {
      settled = true;
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(settled).toBe(false);
    const tAbort = Date.now();
    midAc.abort();
    await exactSecondSleep;
    expect(settled).toBe(true);
    expect(Date.now() - tAbort).toBeLessThan(50);
  });
});

describe("formatElapsed", () => {
  test("formats coarse and precise durations across all ranges", () => {
    /** @type {Array<[number, string, string]>} */
    const cases = [
      [0, "0s", "0s"],
      [30_000, "30s", "30s"],
      [45_000, "45s", "45s"],
      [59_000, "59s", "59s"],
      [60_000, "1m", "1m 00s"],
      [65_000, "1m", "1m 05s"],
      [150_000, "2m", "2m 30s"],
      [3_599_000, "59m", "59m 59s"],
      [3_600_000, "1h", "1h 00m"],
      [3_660_000, "1h 1m", "1h 01m"],
      [3_661_000, "1h 1m", "1h 01m"],
      [5_400_000, "1h 30m", "1h 30m"],
      [7_200_000, "2h", "2h 00m"],
      [7_260_000, "2h 1m", "2h 01m"],
      [86_400_000, "24h", "24h 00m"],
    ];

    for (const [ms, coarse, precise] of cases) {
      expect(formatElapsed(ms, "coarse")).toBe(coarse);
      expect(formatElapsed(ms, "precise")).toBe(precise);
    }
  });

  test("truncates sub-second remainders and clamps negative values to 0s", () => {
    expect(formatElapsed(999, "coarse")).toBe("0s");
    expect(formatElapsed(59_999, "precise")).toBe("59s");
    expect(formatElapsed(3_599_999, "coarse")).toBe("59m");
    expect(formatElapsed(3_599_999, "precise")).toBe("59m 59s");
    expect(formatElapsed(-1, "coarse")).toBe("0s");
    expect(formatElapsed(-60_000, "precise")).toBe("0s");
  });

  test("throws LaneError on invalid style or non-finite ms", () => {
    expectLaneError(() => formatElapsed(1000, /** @type {any} */ ("short")));
    expectLaneError(() => formatElapsed(Number.NaN, "coarse"));
    expectLaneError(() => formatElapsed(Number.POSITIVE_INFINITY, "precise"));
    expectLaneError(() => formatElapsed(Number.NEGATIVE_INFINITY, "coarse"));
    expectLaneError(() => formatElapsed(/** @type {any} */ ("1000"), "coarse"));
  });
});

describe("waitFor", () => {
  test("delivers transitions immediately via driver.watch without waiting for the 2s wait poll", async () => {
    const driver = createTestDriver({ now: () => dateAt(0) });
    const session = await openAgentSession(driver);
    driver.setStatus(session, { state: "working", changedAt: isoAt(0), now: isoAt(0) });

    const start = Date.now();
    const waitPromise = waitFor(driver, session, {
      until: ["done"],
      fence: null,
      mode: "wait",
      launch: null,
      timeoutMs: 5_000,
    });

    setTimeout(() => {
      driver.setStatus(session, { state: "done", changedAt: isoAt(1_000), now: isoAt(1_000) });
    }, 30);

    const result = await waitPromise;
    expect(result).toEqual({ outcome: "reached", status: "done" });
    expect(Date.now() - start).toBeLessThan(400);
  });

  test("aborts watch synchronously on null and never calls watch again (send mode)", async () => {
    let watchCalls = 0;
    let abortedSynchronously = false;
    let statusCalls = 0;

    const customDriver = stubDriver({
      async status() {
        statusCalls++;
        return obs({ state: "working", changedAt: isoAt(0), now: isoAt(0) });
      },
      async watch(_session, onChange, signal) {
        watchCalls++;
        onChange(null);
        abortedSynchronously = signal.aborted;
      },
    });

    const result = await waitFor(customDriver, "s-1", {
      until: ["done"],
      fence: null,
      mode: "send",
      launch: null,
      timeoutMs: 1_000,
    });

    expect(result).toEqual({ outcome: "gone" });
    expect(abortedSynchronously).toBe(true);
    expect(watchCalls).toBe(1);
    expect(statusCalls).toBe(0);
  });

  test("aborts watch synchronously on null before seenAgent in wait mode and falls back to status polling", async () => {
    let watchCalls = 0;
    let abortedSynchronously = false;
    let statusCalls = 0;

    const customDriver = stubDriver({
      async status() {
        statusCalls++;
        if (statusCalls === 1) return null;
        return obs({ state: "done", changedAt: isoAt(2_000), now: isoAt(2_000) });
      },
      async watch(_session, onChange, signal) {
        watchCalls++;
        onChange(null);
        abortedSynchronously = signal.aborted;
      },
    });

    const result = await waitFor(customDriver, "s-1", {
      until: ["done"],
      fence: null,
      mode: "wait",
      launch: null,
      pollIntervalMs: 10,
      timeoutMs: 1_000,
    });

    expect(result).toEqual({ outcome: "reached", status: "done" });
    expect(abortedSynchronously).toBe(true);
    expect(watchCalls).toBe(1);
    expect(statusCalls).toBe(2);
  });

  test("aborts watch synchronously on null after seenAgent in wait mode and returns gone", async () => {
    let watchCalls = 0;
    let abortedSynchronously = false;

    const customDriver = stubDriver({
      async status() {
        return obs({ state: "working", changedAt: isoAt(0), now: isoAt(0) });
      },
      watch(_session, onChange, signal) {
        watchCalls++;
        return new Promise((resolve) => {
          setTimeout(() => {
            onChange(null);
            abortedSynchronously = signal.aborted;
            resolve();
          }, 20);
        });
      },
    });

    const result = await waitFor(customDriver, "s-1", {
      until: ["done"],
      fence: null,
      mode: "wait",
      launch: null,
      pollIntervalMs: 200,
      timeoutMs: 1_000,
    });

    expect(result).toEqual({ outcome: "gone" });
    expect(abortedSynchronously).toBe(true);
    expect(watchCalls).toBe(1);
  });

  test("falls back to polling driver.status when watch is missing, throws, rejects, or ignores abort", async () => {
    const makeStatusPoller = () => {
      let calls = 0;
      return async () => {
        calls++;
        if (calls < 2) return obs({ state: "working", changedAt: isoAt(0), now: isoAt(0) });
        return obs({ state: "blocked", changedAt: isoAt(1_000), now: isoAt(1_000) });
      };
    };

    const noWatchResult = await waitFor(
      stubDriver({ status: makeStatusPoller() }),
      "s-no-watch",
      { until: ["waiting"], fence: null, mode: "wait", launch: null, pollIntervalMs: 10, timeoutMs: 1_000 },
    );
    expect(noWatchResult).toEqual({ outcome: "reached", status: "waiting" });

    const syncThrowResult = await waitFor(
      stubDriver({
        status: makeStatusPoller(),
        watch() {
          throw new Error("watch unsupported");
        },
      }),
      "s-sync-throw",
      { until: ["waiting"], fence: null, mode: "wait", launch: null, pollIntervalMs: 10, timeoutMs: 1_000 },
    );
    expect(syncThrowResult).toEqual({ outcome: "reached", status: "waiting" });

    const asyncRejectResult = await waitFor(
      stubDriver({
        status: makeStatusPoller(),
        async watch() {
          throw new Error("watch stream disconnected");
        },
      }),
      "s-async-reject",
      { until: ["waiting"], fence: null, mode: "wait", launch: null, pollIntervalMs: 10, timeoutMs: 1_000 },
    );
    expect(asyncRejectResult).toEqual({ outcome: "reached", status: "waiting" });

    const hungWatchResult = await waitFor(
      stubDriver({
        status: makeStatusPoller(),
        watch() {
          return new Promise(() => {});
        },
      }),
      "s-hung-watch",
      { until: ["waiting"], fence: null, mode: "wait", launch: null, pollIntervalMs: 10, timeoutMs: 1_000 },
    );
    expect(hungWatchResult).toEqual({ outcome: "reached", status: "waiting" });
  });

  test("works with createTestDriver().enqueueStatus sequences and maps error -> done", async () => {
    const driver = createTestDriver({ now: () => dateAt(0) });
    const session = await openAgentSession(driver);
    driver.enqueueStatus(session, [
      { state: "working", changedAt: isoAt(1_000), now: isoAt(1_000) },
      { state: "idle", changedAt: isoAt(2_000), now: isoAt(2_000) },
      { state: "error", changedAt: isoAt(3_000), now: isoAt(3_000) },
    ]);

    const result = await waitFor(driver, session, {
      until: ["done"],
      fence: null,
      mode: "wait",
      launch: null,
      pollIntervalMs: 10,
      timeoutMs: 1_000,
    });

    expect(result).toEqual({ outcome: "reached", status: "done" });
  });

  test("fence rejects same-second done for done baseline and admits next-second done", async () => {
    const driver = createTestDriver({ now: () => dateAt(0) });
    const session = await openAgentSession(driver);
    const fence = { at: isoAt(0), state: /** @type {const} */ ("done"), changedAt: isoAt(10_000) };
    driver.enqueueStatus(session, [
      { state: "done", changedAt: isoAt(10_500), now: isoAt(10_500) },
      { state: "done", changedAt: isoAt(11_000), now: isoAt(11_000) },
    ]);

    const result = await waitFor(driver, session, {
      until: ["done"],
      fence,
      mode: "send",
      launch: null,
      pollIntervalMs: 10,
      timeoutMs: 1_000,
    });
    expect(result).toEqual({ outcome: "reached", status: "done" });
  });

  test("fence admits same-second done when baseline is working", async () => {
    const driver = createTestDriver({ now: () => dateAt(0) });
    const session = await openAgentSession(driver);
    const fence = { at: isoAt(0), state: /** @type {const} */ ("working"), changedAt: isoAt(10_900) };
    driver.setStatus(session, { state: "done", changedAt: isoAt(10_100), now: isoAt(10_100) });

    const result = await waitFor(driver, session, {
      until: ["done"],
      fence,
      mode: "send",
      launch: null,
      timeoutMs: 1_000,
    });
    expect(result).toEqual({ outcome: "reached", status: "done" });
  });

  test("lapses fence at 120s in wait mode", async () => {
    let clockOffsetMs = 119_000;
    const now = () => dateAt(clockOffsetMs);
    const driver = createTestDriver({ now });
    const session = await openAgentSession(driver);
    driver.setStatus(session, { state: "done", changedAt: isoAt(0), now: isoAt(0) });
    const fence = { at: isoAt(0), state: /** @type {const} */ ("done"), changedAt: isoAt(0) };

    const waitPromise = waitFor(driver, session, {
      until: ["done"],
      fence,
      mode: "wait",
      launch: null,
      now,
      pollIntervalMs: 10,
      timeoutMs: 10_000,
    });

    setTimeout(() => {
      clockOffsetMs = 120_000;
    }, 25);

    expect(await waitPromise).toEqual({ outcome: "reached", status: "done" });
  });

  test("never lapses fence past 120s in send mode", async () => {
    let clockOffsetMs = 125_000;
    const now = () => dateAt(clockOffsetMs);
    const driver = createTestDriver({ now });
    const session = await openAgentSession(driver);
    driver.setStatus(session, { state: "done", changedAt: isoAt(5_000), now: isoAt(5_000) });
    const fence = { at: isoAt(0), state: /** @type {const} */ ("working"), changedAt: isoAt(10_000) };

    const waitPromise = waitFor(driver, session, {
      until: ["done"],
      fence,
      mode: "send",
      launch: null,
      now,
      pollIntervalMs: 10,
      timeoutMs: 5_000,
    });

    setTimeout(() => {
      clockOffsetMs = 130_000;
    }, 25);

    expect(await waitPromise).toEqual({ outcome: "timeout" });
  });

  test("stalls on 30s launch grace when crossing 30s in wait mode", async () => {
    let clockOffsetMs = 29_000;
    const now = () => dateAt(clockOffsetMs);
    const driver = createTestDriver({ now });
    const session = await openAgentSession(driver);

    const waitPromise = waitFor(driver, session, {
      until: ["done"],
      fence: null,
      mode: "wait",
      launch: { at: isoAt(0), prompted: true },
      now,
      pollIntervalMs: 10,
      timeoutMs: 10_000,
    });

    setTimeout(() => {
      clockOffsetMs = 30_000;
    }, 25);

    expect(await waitPromise).toEqual({ outcome: "stalled" });
  });

  test("does not apply 30s launch grace stall in send mode", async () => {
    let clockOffsetMs = 60_000;
    const now = () => dateAt(clockOffsetMs);
    const driver = createTestDriver({ now });
    const session = await openAgentSession(driver);

    const waitPromise = waitFor(driver, session, {
      until: ["done"],
      fence: { at: isoAt(59_000), state: "working", changedAt: isoAt(59_000) },
      mode: "send",
      launch: { at: isoAt(0), prompted: true },
      now,
      pollIntervalMs: 10,
      timeoutMs: 1_000,
    });

    setTimeout(() => {
      clockOffsetMs = 61_000;
    }, 25);

    expect(await waitPromise).toEqual({ outcome: "timeout" });
  });

  test("stalls in send mode 5s after first observation when baseline is not working", async () => {
    let clockOffsetMs = 0;
    const now = () => dateAt(clockOffsetMs);
    const driver = createTestDriver({ now });
    const session = await openAgentSession(driver);
    driver.setStatus(session, { state: "done", changedAt: isoAt(0), now: isoAt(0) });

    const waitPromise = waitFor(driver, session, {
      until: ["done", "waiting"],
      fence: { at: isoAt(0), state: "done", changedAt: isoAt(0) },
      mode: "send",
      launch: null,
      now,
      pollIntervalMs: 10,
      timeoutMs: 30_000,
    });

    setTimeout(() => {
      clockOffsetMs = 4_999;
    }, 15);
    setTimeout(() => {
      clockOffsetMs = 5_000;
    }, 35);

    expect(await waitPromise).toEqual({ outcome: "stalled" });
  });

  test("does not trigger 5s send stall when baseline is working", async () => {
    let clockOffsetMs = 0;
    const now = () => dateAt(clockOffsetMs);
    const driver = createTestDriver({ now });
    const session = await openAgentSession(driver);
    driver.setStatus(session, { state: "working", changedAt: isoAt(0), now: isoAt(0) });

    const waitPromise = waitFor(driver, session, {
      until: ["done"],
      fence: { at: isoAt(0), state: "working", changedAt: isoAt(0) },
      mode: "send",
      launch: null,
      now,
      pollIntervalMs: 10,
      timeoutMs: 10_000,
    });

    setTimeout(() => {
      clockOffsetMs = 7_000;
    }, 20);
    setTimeout(() => {
      driver.setStatus(session, { state: "done", changedAt: isoAt(8_000), now: isoAt(8_000) });
    }, 40);

    expect(await waitPromise).toEqual({ outcome: "reached", status: "done" });
  });

  test("clears 5s send stall window once any admitted status arrives", async () => {
    let clockOffsetMs = 0;
    const now = () => dateAt(clockOffsetMs);
    const driver = createTestDriver({ now });
    const session = await openAgentSession(driver);
    driver.setStatus(session, { state: "done", changedAt: isoAt(0), now: isoAt(0) });

    const waitPromise = waitFor(driver, session, {
      until: ["done"],
      fence: { at: isoAt(0), state: "done", changedAt: isoAt(0) },
      mode: "send",
      launch: null,
      now,
      pollIntervalMs: 10,
      timeoutMs: 20_000,
    });

    setTimeout(() => {
      clockOffsetMs = 2_000;
      driver.setStatus(session, { state: "working", changedAt: isoAt(2_000), now: isoAt(2_000) });
    }, 20);
    setTimeout(() => {
      clockOffsetMs = 10_000;
    }, 40);
    setTimeout(() => {
      clockOffsetMs = 12_000;
      driver.setStatus(session, { state: "done", changedAt: isoAt(12_000), now: isoAt(12_000) });
    }, 60);

    expect(await waitPromise).toEqual({ outcome: "reached", status: "done" });
  });

  test("does not count unobserved throws toward send seenSince", async () => {
    let clockOffsetMs = 0;
    const now = () => dateAt(clockOffsetMs);
    let statusCalls = 0;

    const customDriver = stubDriver({
      async status() {
        statusCalls++;
        if (statusCalls === 1) {
          throw new LaneError("error", "host unreachable");
        }
        if (statusCalls === 2) {
          clockOffsetMs = 6_000;
          return obs({ state: "done", changedAt: isoAt(0), now: isoAt(6_000) });
        }
        if (statusCalls === 3) {
          clockOffsetMs = 10_000;
          return obs({ state: "done", changedAt: isoAt(0), now: isoAt(10_000) });
        }
        clockOffsetMs = 10_500;
        return obs({ state: "done", changedAt: isoAt(10_500), now: isoAt(10_500) });
      },
    });

    const result = await waitFor(customDriver, "s-throw-first", {
      until: ["done"],
      fence: { at: isoAt(0), state: "done", changedAt: isoAt(0) },
      mode: "send",
      launch: null,
      now,
      pollIntervalMs: 10,
      timeoutMs: 20_000,
    });

    expect(result).toEqual({ outcome: "reached", status: "done" });
    expect(statusCalls).toBe(4);
  });

  test("still triggers 5s send stall during throws when seenSince was set before throws", async () => {
    let clockOffsetMs = 0;
    const now = () => dateAt(clockOffsetMs);
    let statusCalls = 0;

    const customDriver = stubDriver({
      async status() {
        statusCalls++;
        if (statusCalls === 1) {
          return obs({ state: "done", changedAt: isoAt(0), now: isoAt(0) });
        }
        clockOffsetMs = 5_000;
        throw new LaneError("error", "host unreachable");
      },
    });

    const result = await waitFor(customDriver, "s-seen-then-throw", {
      until: ["done"],
      fence: { at: isoAt(0), state: "done", changedAt: isoAt(0) },
      mode: "send",
      launch: null,
      now,
      pollIntervalMs: 10,
      timeoutMs: 20_000,
    });

    expect(result).toEqual({ outcome: "stalled" });
  });

  test("returns gone immediately on null in send mode", async () => {
    const driver = createTestDriver({ now: () => dateAt(0) });
    const session = await openAgentSession(driver, { atShell: true });
    const result = await waitFor(driver, session, {
      until: ["done"],
      fence: null,
      mode: "send",
      launch: null,
      timeoutMs: 1_000,
    });
    expect(result).toEqual({ outcome: "gone" });
  });

  test("waits through initial null in wait mode until agent appears and reaches target", async () => {
    const driver = createTestDriver({ now: () => dateAt(0) });
    const session = await openAgentSession(driver, { atShell: true });
    driver.enqueueStatus(session, [
      null,
      { state: "working", changedAt: isoAt(1_000), now: isoAt(1_000) },
      { state: "done", changedAt: isoAt(2_000), now: isoAt(2_000) },
    ]);

    const result = await waitFor(driver, session, {
      until: ["done"],
      fence: null,
      mode: "wait",
      launch: null,
      pollIntervalMs: 10,
      timeoutMs: 1_000,
    });
    expect(result).toEqual({ outcome: "reached", status: "done" });
  });

  test("returns gone in wait mode when agent disappears after being seen", async () => {
    const driver = createTestDriver({ now: () => dateAt(0) });
    const session = await openAgentSession(driver);
    driver.setStatus(session, { state: "working", changedAt: isoAt(0), now: isoAt(0) });

    const waitPromise = waitFor(driver, session, {
      until: ["done"],
      fence: null,
      mode: "wait",
      launch: null,
      pollIntervalMs: 20,
      timeoutMs: 1_000,
    });

    setTimeout(() => {
      driver.exitProgram(session);
    }, 25);

    expect(await waitPromise).toEqual({ outcome: "gone" });
  });

  test("recovers in wait mode after driver throws without stalling from stale data", async () => {
    let clockOffsetMs = 0;
    const now = () => dateAt(clockOffsetMs);
    let statusCalls = 0;

    const customDriver = stubDriver({
      async status() {
        statusCalls++;
        if (statusCalls === 1) {
          return obs({ state: "unknown", changedAt: null, now: isoAt(0) });
        }
        if (statusCalls === 2) {
          clockOffsetMs = 35_000;
          throw new LaneError("error", "host unreachable");
        }
        clockOffsetMs = 36_000;
        return obs({ state: "done", changedAt: isoAt(36_000), now: isoAt(36_000) });
      },
    });

    const result = await waitFor(customDriver, "s-wait-recover", {
      until: ["done"],
      fence: null,
      mode: "wait",
      launch: { at: isoAt(0), prompted: true },
      now,
      pollIntervalMs: 10,
      timeoutMs: 60_000,
    });
    expect(result).toEqual({ outcome: "reached", status: "done" });
  });

  test("times out in wait mode when host remains unreachable", async () => {
    const driver = createTestDriver({ now: () => dateAt(0) });
    const session = await openAgentSession(driver, { host: "remote-a" });
    driver.setUnreachable("remote-a", true);

    const result = await waitFor(driver, session, {
      until: ["done"],
      fence: null,
      mode: "wait",
      launch: null,
      pollIntervalMs: 10,
      timeoutMs: 40,
    });
    expect(result).toEqual({ outcome: "timeout" });
  });

  test("recovers in send mode after driver throws without returning gone", async () => {
    const driver = createTestDriver({ now: () => dateAt(0) });
    const session = await openAgentSession(driver, { host: "remote-b" });
    driver.setUnreachable("remote-b", true);

    const waitPromise = waitFor(driver, session, {
      until: ["done"],
      fence: null,
      mode: "send",
      launch: null,
      pollIntervalMs: 15,
      timeoutMs: 1_000,
    });

    setTimeout(() => {
      driver.setUnreachable("remote-b", false);
      driver.setStatus(session, { state: "done", changedAt: isoAt(1_000), now: isoAt(1_000) });
    }, 35);

    expect(await waitPromise).toEqual({ outcome: "reached", status: "done" });
  });

  test("honors precedence (reached > stalled > timeout) and timeoutMs === 0", async () => {
    const driver = createTestDriver({ now: () => dateAt(60_000) });
    const session = await openAgentSession(driver);

    driver.setStatus(session, { state: "done", changedAt: isoAt(1_000), now: isoAt(60_000) });
    expect(
      await waitFor(driver, session, {
        until: ["done"],
        fence: null,
        mode: "wait",
        launch: { at: isoAt(0), prompted: true },
        now: () => dateAt(60_000),
        timeoutMs: 0,
      }),
    ).toEqual({ outcome: "reached", status: "done" });

    driver.setStatus(session, { state: "unknown", changedAt: null, now: isoAt(60_000) });
    expect(
      await waitFor(driver, session, {
        until: ["done"],
        fence: null,
        mode: "wait",
        launch: { at: isoAt(0), prompted: true },
        now: () => dateAt(60_000),
        timeoutMs: 0,
      }),
    ).toEqual({ outcome: "stalled" });

    driver.setStatus(session, { state: "working", changedAt: isoAt(1_000), now: isoAt(60_000) });
    expect(
      await waitFor(driver, session, {
        until: ["done"],
        fence: null,
        mode: "wait",
        launch: null,
        now: () => dateAt(60_000),
        timeoutMs: 0,
      }),
    ).toEqual({ outcome: "timeout" });

    let sendClockMs = 0;
    let sendCalls = 0;
    const tieStallTimeoutDriver = stubDriver({
      async status() {
        sendCalls++;
        if (sendCalls === 1) return obs({ state: "done", changedAt: isoAt(0), now: isoAt(0) });
        sendClockMs = 5_000;
        return obs({ state: "done", changedAt: isoAt(0), now: isoAt(5_000) });
      },
    });
    expect(
      await waitFor(tieStallTimeoutDriver, "s-tie-stall", {
        until: ["done"],
        fence: { at: isoAt(0), state: "done", changedAt: isoAt(0) },
        mode: "send",
        launch: null,
        now: () => dateAt(sendClockMs),
        pollIntervalMs: 10,
        timeoutMs: 5_000,
      }),
    ).toEqual({ outcome: "stalled" });

    let reachClockMs = 0;
    let reachCalls = 0;
    const tieReachStallDriver = stubDriver({
      async status() {
        reachCalls++;
        if (reachCalls === 1) return obs({ state: "done", changedAt: isoAt(0), now: isoAt(0) });
        reachClockMs = 5_000;
        return obs({ state: "done", changedAt: isoAt(5_000), now: isoAt(5_000) });
      },
    });
    expect(
      await waitFor(tieReachStallDriver, "s-tie-reach", {
        until: ["done"],
        fence: { at: isoAt(0), state: "done", changedAt: isoAt(0) },
        mode: "send",
        launch: null,
        now: () => dateAt(reachClockMs),
        pollIntervalMs: 10,
        timeoutMs: 5_000,
      }),
    ).toEqual({ outcome: "reached", status: "done" });
  });

  test("uses default poll intervals (~250ms for send, ~2000ms for wait)", async () => {
    let sendPolls = 0;
    let waitPolls = 0;

    const sendDriver = stubDriver({
      async status() {
        sendPolls++;
        return obs({ state: "working", changedAt: isoAt(0), now: isoAt(0) });
      },
    });
    const waitDriver = stubDriver({
      async status() {
        waitPolls++;
        return obs({ state: "working", changedAt: isoAt(0), now: isoAt(0) });
      },
    });

    const [sendResult, waitResult] = await Promise.all([
      waitFor(sendDriver, "s-send", {
        until: ["done"],
        fence: { at: isoAt(0), state: "working", changedAt: isoAt(0) },
        mode: "send",
        launch: null,
        timeoutMs: 600,
      }),
      waitFor(waitDriver, "s-wait", {
        until: ["done"],
        fence: null,
        mode: "wait",
        launch: null,
        timeoutMs: 600,
      }),
    ]);

    expect(sendResult).toEqual({ outcome: "timeout" });
    expect(waitResult).toEqual({ outcome: "timeout" });
    expect(sendPolls).toBeGreaterThanOrEqual(2);
    expect(waitPolls).toBe(1);
  });

  test("handles external AbortSignal cleanly both before entry and mid-wait", async () => {
    let preWatchCalls = 0;
    let preStatusCalls = 0;
    const preAc = new AbortController();
    preAc.abort();

    const preResult = await waitFor(
      stubDriver({
        async status() {
          preStatusCalls++;
          return null;
        },
        async watch() {
          preWatchCalls++;
        },
      }),
      "s-pre-abort",
      {
        until: ["done"],
        fence: null,
        mode: "wait",
        launch: null,
        signal: preAc.signal,
      },
    );
    expect(preResult).toEqual({ outcome: "timeout" });
    expect(preWatchCalls).toBe(0);
    expect(preStatusCalls).toBe(0);

    let watchSignalAborted = false;
    const midAc = new AbortController();
    const midDriver = stubDriver({
      async status() {
        return obs({ state: "working", changedAt: isoAt(0), now: isoAt(0) });
      },
      watch(_session, _onChange, signal) {
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            watchSignalAborted = true;
            resolve();
          });
        });
      },
    });

    const start = Date.now();
    const waitPromise = waitFor(midDriver, "s-mid-abort", {
      until: ["done"],
      fence: null,
      mode: "wait",
      launch: null,
      signal: midAc.signal,
    });

    setTimeout(() => midAc.abort(), 25);
    const midResult = await waitPromise;
    expect(midResult).toEqual({ outcome: "timeout" });
    expect(watchSignalAborted).toBe(true);
    expect(Date.now() - start).toBeLessThan(300);
  });

  test("validates mode, until, and timeoutMs at the boundary", async () => {
    const driver = createTestDriver();
    const session = await openAgentSession(driver);

    await expectAsyncLaneError(() =>
      waitFor(driver, session, {
        until: ["done"],
        fence: null,
        mode: /** @type {any} */ ("poll"),
        launch: null,
      }),
    );

    await expectAsyncLaneError(() =>
      waitFor(driver, session, {
        until: [],
        fence: null,
        mode: "wait",
        launch: null,
      }),
    );

    await expectAsyncLaneError(() =>
      waitFor(driver, session, {
        until: /** @type {any} */ (["stalled"]),
        fence: null,
        mode: "wait",
        launch: null,
      }),
    );

    await expectAsyncLaneError(() =>
      waitFor(driver, session, {
        until: /** @type {any} */ ("done"),
        fence: null,
        mode: "wait",
        launch: null,
      }),
    );

    await expectAsyncLaneError(() =>
      waitFor(driver, session, {
        until: ["done"],
        fence: null,
        mode: "wait",
        launch: null,
        timeoutMs: -1,
      }),
    );

    await expectAsyncLaneError(() =>
      waitFor(driver, session, {
        until: ["done"],
        fence: null,
        mode: "wait",
        launch: null,
        timeoutMs: Number.NaN,
      }),
    );

    await expectAsyncLaneError(() =>
      waitFor(driver, session, {
        until: ["done"],
        fence: null,
        mode: "wait",
        launch: null,
        timeoutMs: Number.POSITIVE_INFINITY,
      }),
    );
  });
});
