import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { getEventListeners } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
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
  waitForMany,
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
 * @typedef {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").AgentObservation} AgentObservation
 * @typedef {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").LaneDriver} LaneDriver
 * @typedef {(sessions: string[]) => Promise<Map<string, AgentObservation | null> | Record<string, AgentObservation | null>>} StatusManyFn
 */

/**
 * @param {{ status?: LaneDriver["status"], watch?: LaneDriver["watch"], statusMany?: StatusManyFn }} overrides
 * @returns {LaneDriver & { statusMany?: StatusManyFn }}
 */
function stubDriver(overrides) {
  return /** @type {LaneDriver & { statusMany?: StatusManyFn }} */ (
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
      timeoutMs: 100,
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

  test("regression(F1): never decides reached on fence lapse from stale cached status", async () => {
    const startMs = Date.now();
    const fence = {
      at: new Date(startMs - 119_800).toISOString(),
      state: /** @type {const} */ ("done"),
      changedAt: new Date(startMs - 120_000).toISOString(),
    };
    let currentObs = obs({
      state: "done",
      changedAt: new Date(startMs - 120_000).toISOString(),
      now: new Date(startMs).toISOString(),
    });
    let statusCalls = 0;

    const pollOnlyDriver = stubDriver({
      async status() {
        statusCalls++;
        return { ...currentObs, now: new Date().toISOString() };
      },
    });

    setTimeout(() => {
      const nowIso = new Date().toISOString();
      currentObs = obs({ state: "working", changedAt: nowIso, now: nowIso });
    }, 50);

    const result = await waitFor(pollOnlyDriver, "s-f1-lapse", {
      until: ["done"],
      fence,
      mode: "wait",
      launch: null,
      timeoutMs: 2_500,
    });

    expect(result).toEqual({ outcome: "timeout" });
    expect(statusCalls).toBeGreaterThanOrEqual(2);
  });

  test("regression(F1): never decides stalled on 30s launch grace from stale cached status", async () => {
    const startMs = Date.now();
    const launch = { at: new Date(startMs - 29_800).toISOString(), prompted: true };
    let currentObs = obs({
      state: "unknown",
      changedAt: null,
      now: new Date(startMs).toISOString(),
    });
    let statusCalls = 0;

    const pollOnlyDriver = stubDriver({
      async status() {
        statusCalls++;
        return { ...currentObs, now: new Date().toISOString() };
      },
    });

    setTimeout(() => {
      const nowIso = new Date().toISOString();
      currentObs = obs({ state: "working", changedAt: nowIso, now: nowIso });
    }, 50);

    const result = await waitFor(pollOnlyDriver, "s-f1-grace", {
      until: ["done"],
      fence: null,
      mode: "wait",
      launch,
      pollIntervalMs: 350,
      timeoutMs: 600,
    });

    expect(result).toEqual({ outcome: "timeout" });
    expect(statusCalls).toBeGreaterThanOrEqual(2);
  });

  test("regression(F1): never decides 5s send stall from stale cached observation without fresh read", async () => {
    let clockOffsetMs = 0;
    const now = () => dateAt(clockOffsetMs);
    const fence = { at: isoAt(0), state: /** @type {const} */ ("done"), changedAt: isoAt(-5_000) };
    let currentObs = obs({ state: "done", changedAt: isoAt(-5_000), now: isoAt(0) });
    let statusCalls = 0;

    const pollOnlyDriver = stubDriver({
      async status() {
        statusCalls++;
        if (statusCalls === 2) {
          clockOffsetMs = 4_900;
          setTimeout(() => {
            clockOffsetMs = 5_050;
            currentObs = obs({ state: "working", changedAt: isoAt(4_950), now: isoAt(5_050) });
          }, 30);
          return obs({ state: "done", changedAt: isoAt(-5_000), now: isoAt(4_900) });
        }
        if (statusCalls === 4) {
          clockOffsetMs = 5_200;
          return obs({ state: "done", changedAt: isoAt(5_200), now: isoAt(5_200) });
        }
        return { ...currentObs, now: isoAt(clockOffsetMs) };
      },
    });

    const result = await waitFor(pollOnlyDriver, "s-f1-send-stall", {
      until: ["done"],
      fence,
      mode: "send",
      launch: null,
      now,
      pollIntervalMs: 300,
      timeoutMs: 10_000,
    });

    expect(result).toEqual({ outcome: "reached", status: "done" });
    expect(statusCalls).toBe(4);
  });

  test("regression(F2): discards stale in-flight status null when watch delivered newer observation", async () => {
    /** @type {((seen: AgentObservation | null) => void) | null} */
    let emitWatch = null;

    const raceDriver = stubDriver({
      status() {
        return new Promise((resolve) => {
          setTimeout(() => resolve(null), 60);
        });
      },
      watch(_session, onChange, signal) {
        emitWatch = onChange;
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve());
        });
      },
    });

    const waitPromise = waitFor(raceDriver, "s-f2-race", {
      until: ["done"],
      fence: null,
      mode: "wait",
      launch: null,
      pollIntervalMs: 500,
      timeoutMs: 1_000,
    });

    setTimeout(() => {
      emitWatch?.(obs({ state: "working", changedAt: isoAt(1_000), now: isoAt(1_000) }));
    }, 20);
    setTimeout(() => {
      emitWatch?.(obs({ state: "done", changedAt: isoAt(2_000), now: isoAt(2_000) }));
    }, 90);

    expect(await waitPromise).toEqual({ outcome: "reached", status: "done" });
  });

  test("regression(F3): honors timeoutMs while driver.status is slow or hung in wait and send modes", async () => {
    const slowDoneDriver = stubDriver({
      status() {
        return new Promise((resolve) => {
          setTimeout(() => {
            resolve(obs({ state: "done", changedAt: isoAt(1_000), now: isoAt(1_000) }));
          }, 150);
        });
      },
    });

    const hungDriver = stubDriver({
      status() {
        return new Promise(() => {});
      },
    });

    const tWait = Date.now();
    const waitResult = await waitFor(slowDoneDriver, "s-f3-wait", {
      until: ["done"],
      fence: null,
      mode: "wait",
      launch: null,
      timeoutMs: 40,
    });
    expect(waitResult).toEqual({ outcome: "timeout" });
    expect(Date.now() - tWait).toBeLessThan(120);

    const tSend = Date.now();
    const sendResult = await waitFor(slowDoneDriver, "s-f3-send", {
      until: ["done"],
      fence: null,
      mode: "send",
      launch: null,
      timeoutMs: 40,
    });
    expect(sendResult).toEqual({ outcome: "timeout" });
    expect(Date.now() - tSend).toBeLessThan(120);

    const tHung = Date.now();
    const hungResult = await waitFor(hungDriver, "s-f3-hung", {
      until: ["done"],
      fence: null,
      mode: "wait",
      launch: null,
      timeoutMs: 40,
    });
    expect(hungResult).toEqual({ outcome: "timeout" });
    expect(Date.now() - tHung).toBeLessThan(120);
  });
});

/**
 * @param {ReturnType<typeof createTestDriver>} inner
 * @param {{ withBatch: boolean }} opts
 */
function createCountingDriver(inner, { withBatch }) {
  const counts = {
    status: 0,
    statusMany: 0,
    watch: 0,
    find: 0,
    alive: 0,
    capture: 0,
    exec: 0,
    open: 0,
    send: 0,
    keys: 0,
    rename: 0,
    focus: 0,
    close: 0,
    split: 0,
    adopt: 0,
    available: 0,
    epoch: 0,
    put: 0,
    isCurrent: 0,
  };
  /** @type {Array<{ session: string, ts: number }>} */
  const statusCalls = [];
  /** @type {Array<{ sessions: string[], ts: number }>} */
  const statusManyCalls = [];
  /** @type {string[]} */
  const watchSessions = [];

  /** @type {Record<string, unknown>} */
  const extra = {};
  if (withBatch) {
    /** @type {StatusManyFn} */
    extra.statusMany = async (sessions) => {
      counts.statusMany++;
      statusManyCalls.push({ sessions: [...sessions], ts: Date.now() });
      /** @type {Map<string, AgentObservation | null>} */
      const batch = new Map();
      for (const session of sessions) {
        batch.set(session, await inner.status(session));
      }
      return batch;
    };
  }

  /** @type {LaneDriver & { statusMany?: StatusManyFn }} */
  const proxy = /** @type {LaneDriver & { statusMany?: StatusManyFn }} */ (
    new Proxy(inner, {
      get(target, prop, receiver) {
        if (prop === "statusMany") {
          return withBatch ? extra.statusMany : undefined;
        }
        if (prop === "status") {
          /** @type {LaneDriver["status"]} */
          return async (session) => {
            counts.status++;
            statusCalls.push({ session, ts: Date.now() });
            return target.status(session);
          };
        }
        if (prop === "watch") {
          /** @type {LaneDriver["watch"]} */
          return (session, onChange, signal) => {
            counts.watch++;
            watchSessions.push(session);
            return target.watch(session, onChange, signal);
          };
        }
        if (typeof prop === "string" && Object.hasOwn(counts, prop)) {
          const fn = Reflect.get(target, prop, receiver);
          if (typeof fn === "function") {
            return (/** @type {unknown[]} */ ...args) => {
              counts[/** @type {keyof typeof counts} */ (prop)]++;
              return fn.apply(target, args);
            };
          }
        }
        return Reflect.get(target, prop, receiver);
      },
    })
  );

  return { driver: proxy, counts, statusCalls, statusManyCalls, watchSessions };
}

describe("waitForMany", () => {
  test(
    "paces 15-lane waits at >=2s over 10s with zero bystander queries (per-lane and batch)",
    async () => {
      const setupGroup = async (/** @type {boolean} */ withBatch) => {
        const inner = createTestDriver({ now: () => dateAt(0) });
        /** @type {string[]} */
        const targetSessions = [];
        for (let i = 0; i < 15; i++) {
          const session = await openAgentSession(inner);
          inner.setStatus(session, { state: "working", changedAt: isoAt(0), now: isoAt(0) });
          targetSessions.push(session);
        }
        /** @type {Set<string>} */
        const bystanderSessions = new Set();
        for (let i = 0; i < 5; i++) {
          const session = await openAgentSession(inner);
          inner.setStatus(session, { state: "working", changedAt: isoAt(0), now: isoAt(0) });
          bystanderSessions.add(session);
        }

        const counting = createCountingDriver(inner, { withBatch });
        const targets = targetSessions.map((session, i) => ({
          key: `lane-${i}`,
          driver: counting.driver,
          session,
          fence: null,
          launch: null,
        }));

        return { counting, targets, targetSet: new Set(targetSessions), bystanderSessions };
      };

      const [perLane, batch] = await Promise.all([setupGroup(false), setupGroup(true)]);

      const [perLaneResult, batchResult] = await Promise.all([
        waitForMany(perLane.targets, {
          until: ["waiting"],
          any: true,
          timeoutMs: 10_000,
        }),
        waitForMany(batch.targets, {
          until: ["waiting"],
          any: true,
          timeoutMs: 10_000,
        }),
      ]);

      expect(perLaneResult.outcome).toBe("timeout");
      expect(perLaneResult.results.size).toBe(15);
      for (const target of perLane.targets) {
        expect(perLaneResult.results.get(target.key)).toEqual({ outcome: "timeout" });
      }
      expect(perLane.counting.counts.status).toBeGreaterThanOrEqual(60);
      expect(perLane.counting.counts.status).toBeLessThanOrEqual(90);
      expect(perLane.counting.counts.status % 15).toBe(0);
      expect(perLane.counting.counts.watch).toBe(15);
      expect(perLane.counting.counts.find).toBe(0);
      expect(perLane.counting.counts.alive).toBe(0);
      expect(perLane.counting.counts.capture).toBe(0);
      expect(perLane.counting.counts.exec).toBe(0);
      for (const call of perLane.counting.statusCalls) {
        expect(perLane.targetSet.has(call.session)).toBe(true);
        expect(perLane.bystanderSessions.has(call.session)).toBe(false);
      }
      for (const session of perLane.counting.watchSessions) {
        expect(perLane.targetSet.has(session)).toBe(true);
        expect(perLane.bystanderSessions.has(session)).toBe(false);
      }
      const perLaneRoundCount = perLane.counting.statusCalls.length / 15;
      expect(perLaneRoundCount).toBeGreaterThanOrEqual(4);
      expect(perLaneRoundCount).toBeLessThanOrEqual(6);
      for (let r = 1; r < perLaneRoundCount; r++) {
        const prevRoundEnd = perLane.counting.statusCalls[r * 15 - 1].ts;
        const currRoundStart = perLane.counting.statusCalls[r * 15].ts;
        expect(currRoundStart - prevRoundEnd).toBeGreaterThanOrEqual(1950);
      }

      expect(batchResult.outcome).toBe("timeout");
      expect(batchResult.results.size).toBe(15);
      for (const target of batch.targets) {
        expect(batchResult.results.get(target.key)).toEqual({ outcome: "timeout" });
      }
      expect(batch.counting.counts.statusMany).toBeGreaterThanOrEqual(4);
      expect(batch.counting.counts.statusMany).toBeLessThanOrEqual(6);
      expect(batch.counting.counts.status).toBe(0);
      expect(batch.counting.counts.watch).toBe(15);
      expect(batch.counting.counts.find).toBe(0);
      expect(batch.counting.counts.alive).toBe(0);
      expect(batch.counting.counts.capture).toBe(0);
      expect(batch.counting.counts.exec).toBe(0);
      for (const call of batch.counting.statusManyCalls) {
        expect(call.sessions.length).toBe(15);
        expect(new Set(call.sessions)).toEqual(batch.targetSet);
        for (const session of call.sessions) {
          expect(batch.bystanderSessions.has(session)).toBe(false);
        }
      }
      for (const session of batch.counting.watchSessions) {
        expect(batch.targetSet.has(session)).toBe(true);
        expect(batch.bystanderSessions.has(session)).toBe(false);
      }
      for (let r = 1; r < batch.counting.statusManyCalls.length; r++) {
        const gap = batch.counting.statusManyCalls[r].ts - batch.counting.statusManyCalls[r - 1].ts;
        expect(gap).toBeGreaterThanOrEqual(1950);
      }
    },
    20_000,
  );

  test("returns immediately on first reached target under any: true and aborts sibling watches", async () => {
    /** @type {Map<string, boolean>} */
    const watchAborted = new Map();
    /** @type {Map<string, (seen: AgentObservation | null) => void>} */
    const emitters = new Map();

    const driver = stubDriver({
      async status() {
        return obs({ state: "working", changedAt: isoAt(0), now: isoAt(0) });
      },
      watch(session, onChange, signal) {
        watchAborted.set(session, false);
        emitters.set(session, onChange);
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            watchAborted.set(session, true);
            resolve();
          });
        });
      },
    });

    /** @type {Array<{ key: string, outcome: unknown }>} */
    const reported = [];
    const waitPromise = waitForMany(
      [
        { key: "alpha", driver, session: "s-alpha", fence: null, launch: null },
        { key: "beta", driver, session: "s-beta", fence: null, launch: null },
        { key: "gamma", driver, session: "s-gamma", fence: null, launch: null },
      ],
      {
        until: ["waiting"],
        any: true,
        pollIntervalMs: 500,
        timeoutMs: 2_000,
        onTargetOutcome(key, outcome) {
          reported.push({ key, outcome });
        },
      },
    );

    setTimeout(() => {
      emitters.get("s-beta")?.(obs({ state: "blocked", changedAt: isoAt(1_000), now: isoAt(1_000) }));
    }, 20);

    const result = await waitPromise;
    expect(result.outcome).toBe("reached");
    expect(result.key).toBe("beta");
    expect(result.results.get("beta")).toEqual({ outcome: "reached", status: "waiting" });
    expect(reported).toEqual([{ key: "beta", outcome: { outcome: "reached", status: "waiting" } }]);
    expect(watchAborted.get("s-alpha")).toBe(true);
    expect(watchAborted.get("s-beta")).toBe(true);
    expect(watchAborted.get("s-gamma")).toBe(true);
  });

  test("waits for all lanes under any: false and drops reached lanes from subsequent statusMany rounds", async () => {
    /** @type {string[][]} */
    const queriedRounds = [];
    /** @type {Map<string, boolean>} */
    const watchAborted = new Map();
    let round = 0;

    const driver = stubDriver({
      async statusMany(sessions) {
        round++;
        queriedRounds.push([...sessions]);
        /** @type {Map<string, AgentObservation | null>} */
        const out = new Map();
        for (const session of sessions) {
          if (session === "s-1" && round >= 1) {
            out.set(session, obs({ state: "done", changedAt: isoAt(1_000), now: isoAt(1_000) }));
          } else if (session === "s-2" && round >= 2) {
            out.set(session, obs({ state: "blocked", changedAt: isoAt(2_000), now: isoAt(2_000) }));
          } else if (session === "s-3" && round >= 3) {
            out.set(session, obs({ state: "error", changedAt: isoAt(3_000), now: isoAt(3_000) }));
          } else {
            out.set(session, obs({ state: "working", changedAt: isoAt(0), now: isoAt(0) }));
          }
        }
        return out;
      },
      watch(session, _onChange, signal) {
        watchAborted.set(session, false);
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            watchAborted.set(session, true);
            resolve();
          });
        });
      },
    });

    /** @type {string[]} */
    const reachedOrder = [];
    /** @type {Record<string, boolean>} */
    const abortedAtReach = {};

    const result = await waitForMany(
      [
        { key: "k1", driver, session: "s-1", fence: null, launch: null },
        { key: "k2", driver, session: "s-2", fence: null, launch: null },
        { key: "k3", driver, session: "s-3", fence: null, launch: null },
      ],
      {
        until: ["done", "waiting"],
        any: false,
        pollIntervalMs: 10,
        timeoutMs: 1_000,
        onTargetOutcome(key) {
          reachedOrder.push(key);
          abortedAtReach[key] = Boolean(watchAborted.get(`s-${key.slice(1)}`));
        },
      },
    );

    expect(result.outcome).toBe("reached");
    expect(result.key).toBeUndefined();
    expect(result.results.get("k1")).toEqual({ outcome: "reached", status: "done" });
    expect(result.results.get("k2")).toEqual({ outcome: "reached", status: "waiting" });
    expect(result.results.get("k3")).toEqual({ outcome: "reached", status: "done" });
    expect(queriedRounds).toEqual([["s-1", "s-2", "s-3"], ["s-2", "s-3"], ["s-3"]]);
    expect(reachedOrder).toEqual(["k1", "k2", "k3"]);
    expect(abortedAtReach).toEqual({ k1: true, k2: true, k3: true });
  });

  test("prefers reached over stalled in the same pass under any: true and returns stalled when none reached", async () => {
    const launch = { at: isoAt(0), prompted: true };
    const now = () => dateAt(35_000);

    const mixedDriver = stubDriver({
      async statusMany() {
        return {
          "s-stalled": obs({ state: "unknown", changedAt: null, now: isoAt(35_000) }),
          "s-done": obs({ state: "done", changedAt: isoAt(10_000), now: isoAt(35_000) }),
        };
      },
    });

    const reachedWins = await waitForMany(
      [
        { key: "first-stalled", driver: mixedDriver, session: "s-stalled", fence: null, launch },
        { key: "second-done", driver: mixedDriver, session: "s-done", fence: null, launch },
      ],
      {
        until: ["done"],
        any: true,
        now,
        pollIntervalMs: 10,
        timeoutMs: 1_000,
      },
    );
    expect(reachedWins.outcome).toBe("reached");
    expect(reachedWins.key).toBe("second-done");
    expect(reachedWins.results.get("second-done")).toEqual({ outcome: "reached", status: "done" });

    const allStalledOrWorkingDriver = stubDriver({
      async statusMany() {
        return {
          "s-working": obs({ state: "working", changedAt: isoAt(1_000), now: isoAt(35_000) }),
          "s-stalled": obs({ state: "unknown", changedAt: null, now: isoAt(35_000) }),
        };
      },
    });

    const stalledResult = await waitForMany(
      [
        { key: "working-lane", driver: allStalledOrWorkingDriver, session: "s-working", fence: null, launch },
        { key: "stalled-lane", driver: allStalledOrWorkingDriver, session: "s-stalled", fence: null, launch },
      ],
      {
        until: ["done"],
        any: true,
        now,
        pollIntervalMs: 10,
        timeoutMs: 1_000,
      },
    );
    expect(stalledResult.outcome).toBe("stalled");
    expect(stalledResult.key).toBe("stalled-lane");
    expect(stalledResult.results.get("stalled-lane")).toEqual({ outcome: "stalled" });
  });

  test("aborts watch synchronously on null, never re-subscribes watch, and returns gone only after seen in wait mode", async () => {
    /** @type {Record<string, number>} */
    const watchCounts = { "s-absent": 0, "s-alive": 0 };
    /** @type {Record<string, boolean>} */
    const abortedSync = { "s-absent": false, "s-alive": false };
    let pollCount = 0;

    const waitModeDriver = stubDriver({
      async statusMany(sessions) {
        pollCount++;
        /** @type {Record<string, AgentObservation | null>} */
        const out = {};
        for (const session of sessions) {
          if (session === "s-absent") {
            out[session] =
              pollCount < 3
                ? null
                : obs({ state: "done", changedAt: isoAt(2_000), now: isoAt(2_000) });
          } else {
            out[session] = obs({ state: "working", changedAt: isoAt(0), now: isoAt(0) });
          }
        }
        return out;
      },
      async watch(session, onChange, signal) {
        watchCounts[session] = (watchCounts[session] ?? 0) + 1;
        if (session === "s-absent") {
          onChange(null);
          abortedSync[session] = signal.aborted;
        }
      },
    });

    const waitRecovered = await waitForMany(
      [
        { key: "absent-first", driver: waitModeDriver, session: "s-absent", fence: null, launch: null },
        { key: "still-working", driver: waitModeDriver, session: "s-alive", fence: null, launch: null },
      ],
      {
        until: ["done"],
        any: true,
        mode: "wait",
        pollIntervalMs: 10,
        timeoutMs: 1_000,
      },
    );
    expect(waitRecovered.outcome).toBe("reached");
    expect(waitRecovered.key).toBe("absent-first");
    expect(abortedSync["s-absent"]).toBe(true);
    expect(watchCounts["s-absent"]).toBe(1);
    expect(watchCounts["s-alive"]).toBe(1);

    let goneWatchCalls = 0;
    let goneAbortedSync = false;
    const goneAfterSeenDriver = stubDriver({
      async status() {
        return obs({ state: "working", changedAt: isoAt(0), now: isoAt(0) });
      },
      watch(session, onChange, signal) {
        if (session === "s-exit") {
          goneWatchCalls++;
          return new Promise((resolve) => {
            setTimeout(() => {
              onChange(null);
              goneAbortedSync = signal.aborted;
              resolve();
            }, 20);
          });
        }
        return new Promise(() => {});
      },
    });

    const goneResult = await waitForMany(
      [
        { key: "exiting", driver: goneAfterSeenDriver, session: "s-exit", fence: null, launch: null },
        { key: "steady", driver: goneAfterSeenDriver, session: "s-steady", fence: null, launch: null },
      ],
      {
        until: ["done"],
        any: true,
        mode: "wait",
        pollIntervalMs: 200,
        timeoutMs: 1_000,
      },
    );
    expect(goneResult.outcome).toBe("gone");
    expect(goneResult.key).toBe("exiting");
    expect(goneResult.results.get("exiting")).toEqual({ outcome: "gone" });
    expect(goneAbortedSync).toBe(true);
    expect(goneWatchCalls).toBe(1);
  });

  test("handles Map and plain-object statusMany results, missing keys as null, and statusMany throws without gone", async () => {
    let calls = 0;
    const flakyBatchDriver = stubDriver({
      async statusMany() {
        calls++;
        if (calls === 1) {
          throw new LaneError("error", "temporary rpc failure");
        }
        if (calls === 2) {
          return /** @type {Record<string, AgentObservation | null>} */ (/** @type {unknown} */ (null));
        }
        if (calls === 3) {
          return { "s-a": obs({ state: "working", changedAt: isoAt(1_000), now: isoAt(1_000) }) };
        }
        return new Map([
          ["s-a", obs({ state: "working", changedAt: isoAt(1_000), now: isoAt(2_000) })],
          ["s-b", obs({ state: "done", changedAt: isoAt(2_000), now: isoAt(2_000) })],
        ]);
      },
    });

    const result = await waitForMany(
      [
        { key: "a", driver: flakyBatchDriver, session: "s-a", fence: null, launch: null },
        { key: "b", driver: flakyBatchDriver, session: "s-b", fence: null, launch: null },
      ],
      {
        until: ["done"],
        any: true,
        mode: "wait",
        pollIntervalMs: 10,
        timeoutMs: 1_000,
      },
    );
    expect(result.outcome).toBe("reached");
    expect(result.key).toBe("b");
    expect(calls).toBe(4);

    let sendCalls = 0;
    const sendFlakyDriver = stubDriver({
      async statusMany() {
        sendCalls++;
        if (sendCalls === 1) {
          throw new LaneError("error", "host unreachable");
        }
        return {
          "s-send": obs({ state: "done", changedAt: isoAt(2_000), now: isoAt(2_000) }),
        };
      },
    });

    const sendResult = await waitForMany(
      [{ key: "only", driver: sendFlakyDriver, session: "s-send", fence: null, launch: null }],
      {
        until: ["done"],
        mode: "send",
        pollIntervalMs: 10,
        timeoutMs: 1_000,
      },
    );
    expect(sendResult.outcome).toBe("reached");
    expect(sendCalls).toBe(2);
  });

  test("does not trigger extra polls when non-terminal watch events arrive before pollIntervalMs", async () => {
    let statusManyCalls = 0;
    /** @type {((seen: AgentObservation | null) => void) | null} */
    let emitWatch = null;

    const driver = stubDriver({
      async statusMany() {
        statusManyCalls++;
        return { "s-1": obs({ state: "working", changedAt: isoAt(0), now: isoAt(0) }) };
      },
      watch(_session, onChange, signal) {
        emitWatch = onChange;
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve());
        });
      },
    });

    const waitPromise = waitForMany(
      [{ key: "k1", driver, session: "s-1", fence: null, launch: null }],
      {
        until: ["done"],
        pollIntervalMs: 400,
        timeoutMs: 220,
      },
    );

    for (const delay of [20, 40, 60, 80, 100]) {
      setTimeout(() => {
        emitWatch?.(obs({ state: "working", changedAt: isoAt(0), now: isoAt(delay) }));
      }, delay);
    }

    const result = await waitPromise;
    expect(result.outcome).toBe("timeout");
    expect(statusManyCalls).toBe(1);
  });

  test("handles external AbortSignal before entry and mid-wait", async () => {
    let preCalls = 0;
    const preAc = new AbortController();
    preAc.abort();

    const preDriver = stubDriver({
      async status() {
        preCalls++;
        return null;
      },
      async statusMany() {
        preCalls++;
        return {};
      },
      async watch() {
        preCalls++;
      },
    });

    const preResult = await waitForMany(
      [
        { key: "k1", driver: preDriver, session: "s-1", fence: null, launch: null },
        { key: "k2", driver: preDriver, session: "s-2", fence: null, launch: null },
      ],
      {
        until: ["done"],
        signal: preAc.signal,
      },
    );
    expect(preResult.outcome).toBe("timeout");
    expect(preResult.results.get("k1")).toEqual({ outcome: "timeout" });
    expect(preResult.results.get("k2")).toEqual({ outcome: "timeout" });
    expect(preCalls).toBe(0);

    /** @type {Map<string, boolean>} */
    const aborted = new Map();
    const midAc = new AbortController();
    const midDriver = stubDriver({
      async statusMany() {
        return {
          "s-1": obs({ state: "done", changedAt: isoAt(1_000), now: isoAt(1_000) }),
          "s-2": obs({ state: "working", changedAt: isoAt(0), now: isoAt(1_000) }),
        };
      },
      watch(session, _onChange, signal) {
        aborted.set(session, false);
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            aborted.set(session, true);
            resolve();
          });
        });
      },
    });

    const waitPromise = waitForMany(
      [
        { key: "k1", driver: midDriver, session: "s-1", fence: null, launch: null },
        { key: "k2", driver: midDriver, session: "s-2", fence: null, launch: null },
      ],
      {
        until: ["done"],
        any: false,
        pollIntervalMs: 500,
        signal: midAc.signal,
      },
    );

    setTimeout(() => midAc.abort(), 25);
    const midResult = await waitPromise;
    expect(midResult.outcome).toBe("timeout");
    expect(midResult.results.get("k1")).toEqual({ outcome: "reached", status: "done" });
    expect(midResult.results.get("k2")).toEqual({ outcome: "timeout" });
    expect(aborted.get("s-1")).toBe(true);
    expect(aborted.get("s-2")).toBe(true);
  });

  test("validates targets and options at the boundary", async () => {
    const driver = createTestDriver();
    const session = await openAgentSession(driver);
    const validTarget = { key: "k1", driver, session, fence: null, launch: null };

    await expectAsyncLaneError(() => waitForMany([], { until: ["done"] }));
    await expectAsyncLaneError(() => waitForMany(/** @type {any} */ (null), { until: ["done"] }));
    await expectAsyncLaneError(() =>
      waitForMany([validTarget, { ...validTarget }], { until: ["done"] }),
    );
    await expectAsyncLaneError(() =>
      waitForMany([{ ...validTarget, key: "" }], { until: ["done"] }),
    );
    await expectAsyncLaneError(() =>
      waitForMany([{ ...validTarget, session: "" }], { until: ["done"] }),
    );
    await expectAsyncLaneError(() =>
      waitForMany([{ ...validTarget, driver: /** @type {any} */ (null) }], { until: ["done"] }),
    );
    await expectAsyncLaneError(() =>
      waitForMany([validTarget], { until: ["done"], mode: /** @type {any} */ ("poll") }),
    );
    await expectAsyncLaneError(() =>
      waitForMany([validTarget], { until: [] }),
    );
    await expectAsyncLaneError(() =>
      waitForMany([validTarget], { until: /** @type {any} */ (["stalled"]) }),
    );
    await expectAsyncLaneError(() =>
      waitForMany([validTarget], { until: ["done"], timeoutMs: -1 }),
    );
    await expectAsyncLaneError(() =>
      waitForMany([validTarget], { until: ["done"], any: /** @type {any} */ ("yes") }),
    );
    await expectAsyncLaneError(() =>
      waitForMany([validTarget], { until: ["done"], onTargetOutcome: /** @type {any} */ ("cb") }),
    );
  });

  test("regression(F1): waitForMany never decides fence lapse or launch grace from stale lastSeen", async () => {
    const lapseStartMs = Date.now();
    const lapseFence = {
      at: new Date(lapseStartMs - 119_800).toISOString(),
      state: /** @type {const} */ ("done"),
      changedAt: new Date(lapseStartMs - 120_000).toISOString(),
    };
    let lapseObs = obs({
      state: "done",
      changedAt: new Date(lapseStartMs - 120_000).toISOString(),
      now: new Date(lapseStartMs).toISOString(),
    });
    let lapsePolls = 0;

    const lapseDriver = stubDriver({
      async status() {
        lapsePolls++;
        return { ...lapseObs, now: new Date().toISOString() };
      },
    });

    setTimeout(() => {
      const nowIso = new Date().toISOString();
      lapseObs = obs({ state: "working", changedAt: nowIso, now: nowIso });
    }, 50);

    const lapseResult = await waitForMany(
      [{ key: "k-lapse", driver: lapseDriver, session: "s-lapse", fence: lapseFence, launch: null }],
      {
        until: ["done"],
        mode: "wait",
        pollIntervalMs: 350,
        timeoutMs: 600,
      },
    );
    expect(lapseResult.outcome).toBe("timeout");
    expect(lapsePolls).toBeGreaterThanOrEqual(2);

    const graceStartMs = Date.now();
    const graceLaunch = { at: new Date(graceStartMs - 29_800).toISOString(), prompted: true };
    let graceObs = obs({
      state: "unknown",
      changedAt: null,
      now: new Date(graceStartMs).toISOString(),
    });
    let gracePolls = 0;

    const graceDriver = stubDriver({
      async status() {
        gracePolls++;
        return { ...graceObs, now: new Date().toISOString() };
      },
    });

    setTimeout(() => {
      const nowIso = new Date().toISOString();
      graceObs = obs({ state: "working", changedAt: nowIso, now: nowIso });
    }, 50);

    const graceResult = await waitForMany(
      [{ key: "k-grace", driver: graceDriver, session: "s-grace", fence: null, launch: graceLaunch }],
      {
        until: ["done"],
        mode: "wait",
        pollIntervalMs: 350,
        timeoutMs: 600,
      },
    );
    expect(graceResult.outcome).toBe("timeout");
    expect(gracePolls).toBeGreaterThanOrEqual(2);
  });

  test("regression(F2): waitForMany discards stale in-flight status and statusMany nulls after newer watch event", async () => {
    /** @type {((seen: AgentObservation | null) => void) | null} */
    let emitPerLane = null;
    const perLaneDriver = stubDriver({
      status() {
        return new Promise((resolve) => {
          setTimeout(() => resolve(null), 60);
        });
      },
      watch(_session, onChange, signal) {
        emitPerLane = onChange;
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve());
        });
      },
    });

    const perLanePromise = waitForMany(
      [{ key: "k-per-lane", driver: perLaneDriver, session: "s-per-lane", fence: null, launch: null }],
      {
        until: ["done"],
        mode: "wait",
        pollIntervalMs: 500,
        timeoutMs: 1_000,
      },
    );

    setTimeout(() => {
      emitPerLane?.(obs({ state: "working", changedAt: isoAt(1_000), now: isoAt(1_000) }));
    }, 20);
    setTimeout(() => {
      emitPerLane?.(obs({ state: "done", changedAt: isoAt(2_000), now: isoAt(2_000) }));
    }, 90);

    const perLaneResult = await perLanePromise;
    expect(perLaneResult.outcome).toBe("reached");
    expect(perLaneResult.results.get("k-per-lane")).toEqual({ outcome: "reached", status: "done" });

    /** @type {((seen: AgentObservation | null) => void) | null} */
    let emitBatch = null;
    const batchDriver = stubDriver({
      statusMany(sessions) {
        return new Promise((resolve) => {
          setTimeout(() => {
            /** @type {Record<string, AgentObservation | null>} */
            const out = {};
            for (const session of sessions) out[session] = null;
            resolve(out);
          }, 60);
        });
      },
      watch(_session, onChange, signal) {
        emitBatch = onChange;
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve());
        });
      },
    });

    const batchPromise = waitForMany(
      [{ key: "k-batch", driver: batchDriver, session: "s-batch", fence: null, launch: null }],
      {
        until: ["done"],
        mode: "wait",
        pollIntervalMs: 500,
        timeoutMs: 1_000,
      },
    );

    setTimeout(() => {
      emitBatch?.(obs({ state: "working", changedAt: isoAt(1_000), now: isoAt(1_000) }));
    }, 20);
    setTimeout(() => {
      emitBatch?.(obs({ state: "done", changedAt: isoAt(2_000), now: isoAt(2_000) }));
    }, 90);

    const batchResult = await batchPromise;
    expect(batchResult.outcome).toBe("reached");
    expect(batchResult.results.get("k-batch")).toEqual({ outcome: "reached", status: "done" });
  });

  test("regression(F3): waitForMany honors timeoutMs while status or statusMany is in flight", async () => {
    const slowStatusDriver = stubDriver({
      status() {
        return new Promise((resolve) => {
          setTimeout(() => {
            resolve(obs({ state: "done", changedAt: isoAt(1_000), now: isoAt(1_000) }));
          }, 150);
        });
      },
    });

    const tStatus = Date.now();
    const statusResult = await waitForMany(
      [{ key: "k-status", driver: slowStatusDriver, session: "s-status", fence: null, launch: null }],
      {
        until: ["done"],
        mode: "wait",
        timeoutMs: 40,
      },
    );
    expect(statusResult.outcome).toBe("timeout");
    expect(statusResult.results.get("k-status")).toEqual({ outcome: "timeout" });
    expect(Date.now() - tStatus).toBeLessThan(120);

    const slowBatchDriver = stubDriver({
      statusMany() {
        return new Promise((resolve) => {
          setTimeout(() => {
            resolve({ "s-batch": obs({ state: "done", changedAt: isoAt(1_000), now: isoAt(1_000) }) });
          }, 150);
        });
      },
    });

    const tBatch = Date.now();
    const batchResult = await waitForMany(
      [{ key: "k-batch", driver: slowBatchDriver, session: "s-batch", fence: null, launch: null }],
      {
        until: ["done"],
        mode: "send",
        timeoutMs: 40,
      },
    );
    expect(batchResult.outcome).toBe("timeout");
    expect(batchResult.results.get("k-batch")).toEqual({ outcome: "timeout" });
    expect(Date.now() - tBatch).toBeLessThan(120);
  });

  test("regression(F4): waitForMany any: true resolves fast reached lane without waiting for slow sibling driver", async () => {
    const fastDriver = stubDriver({
      async status() {
        return obs({ state: "done", changedAt: isoAt(1_000), now: isoAt(1_000) });
      },
    });
    const slowDriver = stubDriver({
      status() {
        return new Promise((resolve) => {
          setTimeout(() => {
            resolve(obs({ state: "working", changedAt: isoAt(0), now: isoAt(1_000) }));
          }, 200);
        });
      },
    });

    const tTwoDrivers = Date.now();
    const twoDriverResult = await waitForMany(
      [
        { key: "ready", driver: fastDriver, session: "s-ready", fence: null, launch: null },
        { key: "slow", driver: slowDriver, session: "s-slow", fence: null, launch: null },
      ],
      {
        until: ["done"],
        any: true,
        timeoutMs: 1_000,
      },
    );
    expect(twoDriverResult.outcome).toBe("reached");
    expect(twoDriverResult.key).toBe("ready");
    expect(twoDriverResult.results.get("ready")).toEqual({ outcome: "reached", status: "done" });
    expect(Date.now() - tTwoDrivers).toBeLessThan(50);

    const sharedDriver = stubDriver({
      status(session) {
        if (session === "s-ready") {
          return Promise.resolve(obs({ state: "done", changedAt: isoAt(1_000), now: isoAt(1_000) }));
        }
        return new Promise((resolve) => {
          setTimeout(() => {
            resolve(obs({ state: "working", changedAt: isoAt(0), now: isoAt(1_000) }));
          }, 200);
        });
      },
    });

    const tSharedDriver = Date.now();
    const sharedDriverResult = await waitForMany(
      [
        { key: "slow", driver: sharedDriver, session: "s-slow", fence: null, launch: null },
        { key: "ready", driver: sharedDriver, session: "s-ready", fence: null, launch: null },
      ],
      {
        until: ["done"],
        any: true,
        timeoutMs: 1_000,
      },
    );
    expect(sharedDriverResult.outcome).toBe("reached");
    expect(sharedDriverResult.key).toBe("ready");
    expect(sharedDriverResult.results.get("ready")).toEqual({ outcome: "reached", status: "done" });
    expect(Date.now() - tSharedDriver).toBeLessThan(50);
  });

  test("regression(F5): waitForMany send mode any: true prefers already-done lane over sync watch null in either order", async () => {
    const runOrder = async (/** @type {boolean} */ goneFirst) => {
      const inner = createTestDriver({ now: () => dateAt(0) });
      const doneSession = await openAgentSession(inner);
      inner.setStatus(doneSession, { state: "done", changedAt: isoAt(1_000), now: isoAt(1_000) });
      const goneSession = await openAgentSession(inner, { atShell: true });

      /** @type {Record<string, number>} */
      const watchCalls = {};
      /** @type {Record<string, boolean>} */
      const abortedSync = {};
      const spiedDriver = stubDriver({
        status: (session) => inner.status(session),
        watch(session, onChange, signal) {
          watchCalls[session] = (watchCalls[session] ?? 0) + 1;
          return inner.watch(
            session,
            (seen) => {
              onChange(seen);
              if (seen === null) {
                abortedSync[session] = signal.aborted;
              }
            },
            signal,
          );
        },
      });

      const doneTarget = { key: "done-lane", driver: spiedDriver, session: doneSession, fence: null, launch: null };
      const goneTarget = { key: "gone-lane", driver: spiedDriver, session: goneSession, fence: null, launch: null };
      const ordered = goneFirst ? [goneTarget, doneTarget] : [doneTarget, goneTarget];

      const result = await waitForMany(ordered, {
        until: ["done"],
        mode: "send",
        any: true,
        timeoutMs: 1_000,
      });

      expect(result.outcome).toBe("reached");
      expect(result.key).toBe("done-lane");
      expect(result.results.get("done-lane")).toEqual({ outcome: "reached", status: "done" });
      expect(abortedSync[goneSession]).toBe(true);
      expect(watchCalls[goneSession]).toBe(1);
    };

    await runOrder(false);
    await runOrder(true);
  });

  test("regression(R2-A1): timeoutMs 0 completes one real-latency read pass before deciding reached > stalled > timeout", async () => {
    /**
     * @param {AgentObservation | null} observation
     * @param {number} [delayMs]
     */
    const makeDelayedStatus = (observation, delayMs = 15) => {
      let reads = 0;
      const driver = stubDriver({
        status() {
          reads++;
          return new Promise((resolve) => {
            setTimeout(() => resolve(observation), delayMs);
          });
        },
      });
      return { driver, getReads: () => reads };
    };

    /**
     * @param {AgentObservation | null} observation
     * @param {number} [delayMs]
     */
    const makeDelayedBatch = (observation, delayMs = 15) => {
      let reads = 0;
      const driver = stubDriver({
        statusMany(sessions) {
          reads++;
          return new Promise((resolve) => {
            setTimeout(() => {
              /** @type {Record<string, AgentObservation | null>} */
              const out = {};
              for (const session of sessions) out[session] = observation;
              resolve(out);
            }, delayMs);
          });
        },
      });
      return { driver, getReads: () => reads };
    };

    const launchStalled = { at: new Date(Date.now() - 60_000).toISOString(), prompted: true };
    const doneObs = obs({ state: "done", changedAt: isoAt(1_000), now: isoAt(60_000) });
    const stalledObs = obs({ state: "unknown", changedAt: null, now: isoAt(60_000) });
    const workingObs = obs({ state: "working", changedAt: isoAt(1_000), now: isoAt(60_000) });

    const wfDone = makeDelayedStatus(doneObs, 300);
    expect(
      await waitFor(wfDone.driver, "s-done", {
        until: ["done"],
        fence: null,
        mode: "wait",
        launch: launchStalled,
        timeoutMs: 0,
      }),
    ).toEqual({ outcome: "reached", status: "done" });
    expect(wfDone.getReads()).toBe(1);

    const wfStalled = makeDelayedStatus(stalledObs);
    expect(
      await waitFor(wfStalled.driver, "s-stalled", {
        until: ["done"],
        fence: null,
        mode: "wait",
        launch: launchStalled,
        timeoutMs: 0,
      }),
    ).toEqual({ outcome: "stalled" });
    expect(wfStalled.getReads()).toBe(1);

    const wfWorking = makeDelayedStatus(workingObs);
    expect(
      await waitFor(wfWorking.driver, "s-working", {
        until: ["done"],
        fence: null,
        mode: "wait",
        launch: null,
        timeoutMs: 0,
      }),
    ).toEqual({ outcome: "timeout" });
    expect(wfWorking.getReads()).toBe(1);

    for (const makeDriver of [makeDelayedStatus, makeDelayedBatch]) {
      const manyDone = makeDriver(doneObs, 300);
      const doneRes = await waitForMany(
        [{ key: "k", driver: manyDone.driver, session: "s-done", fence: null, launch: launchStalled }],
        { until: ["done"], mode: "wait", timeoutMs: 0 },
      );
      expect(doneRes.outcome).toBe("reached");
      expect(doneRes.results.get("k")).toEqual({ outcome: "reached", status: "done" });
      expect(manyDone.getReads()).toBe(1);

      const manyStalled = makeDriver(stalledObs);
      const stalledRes = await waitForMany(
        [{ key: "k", driver: manyStalled.driver, session: "s-stalled", fence: null, launch: launchStalled }],
        { until: ["done"], mode: "wait", timeoutMs: 0 },
      );
      expect(stalledRes.outcome).toBe("stalled");
      expect(stalledRes.results.get("k")).toEqual({ outcome: "stalled" });
      expect(manyStalled.getReads()).toBe(1);

      const manyWorking = makeDriver(workingObs);
      const workingRes = await waitForMany(
        [{ key: "k", driver: manyWorking.driver, session: "s-working", fence: null, launch: null }],
        { until: ["done"], mode: "wait", timeoutMs: 0 },
      );
      expect(workingRes.outcome).toBe("timeout");
      expect(workingRes.results.get("k")).toEqual({ outcome: "timeout" });
      expect(manyWorking.getReads()).toBe(1);
    }

    const slowSingle = makeDelayedStatus(doneObs, 80);
    const tSingle = Date.now();
    const slowSingleRes = await waitFor(slowSingle.driver, "s-slow", {
      until: ["done"],
      fence: null,
      mode: "wait",
      launch: null,
      timeoutMs: 1,
    });
    expect(slowSingleRes).toEqual({ outcome: "timeout" });
    expect(Date.now() - tSingle).toBeLessThan(60);

    const slowMany = makeDelayedStatus(doneObs, 80);
    const tMany = Date.now();
    const slowManyRes = await waitForMany(
      [{ key: "k", driver: slowMany.driver, session: "s-slow", fence: null, launch: null }],
      { until: ["done"], mode: "wait", timeoutMs: 1 },
    );
    expect(slowManyRes.outcome).toBe("timeout");
    expect(slowManyRes.results.get("k")).toEqual({ outcome: "timeout" });
    expect(Date.now() - tMany).toBeLessThan(60);
  });

  test("regression(R2-A2): timeoutMs above 2147483647 keeps waiting without overflowing or printing to stderr", async () => {
    const workingDriver = stubDriver({
      async status() {
        return obs({ state: "working", changedAt: isoAt(0), now: isoAt(0) });
      },
    });

    for (const timeoutMs of [2_147_483_647, 2_147_483_648, 2_592_000_000]) {
      const acSingle = new AbortController();
      let singleSettled = false;
      const singlePromise = waitFor(workingDriver, "s-large", {
        until: ["done"],
        fence: null,
        mode: "wait",
        launch: null,
        pollIntervalMs: 500,
        timeoutMs,
        signal: acSingle.signal,
      }).then((res) => {
        singleSettled = true;
        return res;
      });

      const acMany = new AbortController();
      let manySettled = false;
      const manyPromise = waitForMany(
        [{ key: "k", driver: workingDriver, session: "s-large", fence: null, launch: null }],
        {
          until: ["done"],
          mode: "wait",
          pollIntervalMs: 500,
          timeoutMs,
          signal: acMany.signal,
        },
      ).then((res) => {
        manySettled = true;
        return res;
      });

      await new Promise((r) => setTimeout(r, 60));
      expect(singleSettled).toBe(false);
      expect(manySettled).toBe(false);

      acSingle.abort();
      acMany.abort();

      expect(await singlePromise).toEqual({ outcome: "timeout" });
      const manyResult = await manyPromise;
      expect(manyResult.outcome).toBe("timeout");
      expect(manyResult.results.get("k")).toEqual({ outcome: "timeout" });
    }

    const statusModuleUrl = new URL(
      "../plugins/pstack/skills/lane/scripts/lib/status.mjs",
      import.meta.url,
    ).href;
    const childScript = `
      const { waitFor, waitForMany } = await import(process.env.STATUS_MODULE_URL);
      const driver = {
        async status() {
          return { state: "working", changedAt: "2026-06-01T12:00:00.000Z", activeAt: null, now: "2026-06-01T12:00:00.000Z" };
        },
      };
      const ac = new AbortController();
      let singleDone = false;
      let manyDone = false;
      const p1 = waitFor(driver, "s1", {
        until: ["done"],
        fence: null,
        mode: "wait",
        launch: null,
        pollIntervalMs: 500,
        timeoutMs: 2_592_000_000,
        signal: ac.signal,
      }).then((r) => {
        singleDone = true;
        return r;
      });
      const p2 = waitForMany(
        [{ key: "k1", driver, session: "s1", fence: null, launch: null }],
        {
          until: ["done"],
          mode: "wait",
          pollIntervalMs: 500,
          timeoutMs: 2_592_000_000,
          signal: ac.signal,
        },
      ).then((r) => {
        manyDone = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 50));
      if (singleDone || manyDone) {
        process.exit(2);
      }
      ac.abort();
      const [r1, r2] = await Promise.all([p1, p2]);
      if (r1.outcome !== "timeout" || r2.outcome !== "timeout") {
        process.exit(3);
      }
    `;

    const child = spawnSync(process.execPath, ["-e", childScript], {
      encoding: "utf8",
      env: { ...process.env, STATUS_MODULE_URL: statusModuleUrl },
    });
    expect(child.status).toBe(0);
    expect(child.stderr).toBe("");
  });

  test("regression(R2-C5): waitForMany drops queued poll stalled/gone when a newer watch observation arrives before pass ends", async () => {
    /** @type {((seen: AgentObservation | null) => void) | null} */
    let emitWaitA = null;
    /** @type {((seen: AgentObservation | null) => void) | null} */
    let emitWaitB = null;
    const waitDriver = stubDriver({
      status(session) {
        if (session === "s-a") {
          return new Promise((resolve) => {
            setTimeout(() => {
              resolve(obs({ state: "unknown", changedAt: null, now: isoAt(31_000) }));
            }, 5);
          });
        }
        return new Promise((resolve) => {
          setTimeout(() => {
            resolve(obs({ state: "working", changedAt: isoAt(31_000), now: isoAt(31_000) }));
          }, 50);
        });
      },
      watch(session, onChange, signal) {
        if (session === "s-a") emitWaitA = onChange;
        if (session === "s-b") emitWaitB = onChange;
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve());
        });
      },
    });

    const waitPromise = waitForMany(
      [
        { key: "a", driver: waitDriver, session: "s-a", fence: null, launch: { at: isoAt(0), prompted: true } },
        { key: "b", driver: waitDriver, session: "s-b", fence: null, launch: null },
      ],
      {
        until: ["done"],
        mode: "wait",
        now: () => dateAt(31_000),
        pollIntervalMs: 500,
        timeoutMs: 1_000,
      },
    );

    setTimeout(() => {
      emitWaitA?.(obs({ state: "working", changedAt: isoAt(31_000), now: isoAt(31_000) }));
    }, 20);
    setTimeout(() => {
      emitWaitA?.(obs({ state: "done", changedAt: isoAt(32_000), now: isoAt(32_000) }));
      emitWaitB?.(obs({ state: "done", changedAt: isoAt(32_000), now: isoAt(32_000) }));
    }, 80);

    const waitResult = await waitPromise;
    expect(waitResult.outcome).toBe("reached");
    expect(waitResult.results.get("a")).toEqual({ outcome: "reached", status: "done" });
    expect(waitResult.results.get("b")).toEqual({ outcome: "reached", status: "done" });

    /** @type {((seen: AgentObservation | null) => void) | null} */
    let emitSendA = null;
    /** @type {((seen: AgentObservation | null) => void) | null} */
    let emitSendB = null;
    const sendDriver = stubDriver({
      status(session) {
        if (session === "s-a") {
          return new Promise((resolve) => {
            setTimeout(() => resolve(null), 5);
          });
        }
        return new Promise((resolve) => {
          setTimeout(() => {
            resolve(obs({ state: "working", changedAt: isoAt(1_000), now: isoAt(1_000) }));
          }, 50);
        });
      },
      watch(session, onChange, signal) {
        if (session === "s-a") emitSendA = onChange;
        if (session === "s-b") emitSendB = onChange;
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve());
        });
      },
    });

    const sendPromise = waitForMany(
      [
        { key: "a", driver: sendDriver, session: "s-a", fence: null, launch: null },
        { key: "b", driver: sendDriver, session: "s-b", fence: null, launch: null },
      ],
      {
        until: ["done"],
        mode: "send",
        pollIntervalMs: 500,
        timeoutMs: 1_000,
      },
    );

    setTimeout(() => {
      emitSendA?.(obs({ state: "working", changedAt: isoAt(1_000), now: isoAt(1_000) }));
    }, 20);
    setTimeout(() => {
      emitSendA?.(obs({ state: "done", changedAt: isoAt(2_000), now: isoAt(2_000) }));
      emitSendB?.(obs({ state: "done", changedAt: isoAt(2_000), now: isoAt(2_000) }));
    }, 80);

    const sendResult = await sendPromise;
    expect(sendResult.outcome).toBe("reached");
    expect(sendResult.results.get("a")).toEqual({ outcome: "reached", status: "done" });
    expect(sendResult.results.get("b")).toEqual({ outcome: "reached", status: "done" });
  });
});

describe("wait-loop edge cases", () => {
  const until = [/** @type {const} */ ("done")];

  /** @param {string} session @param {LaneDriver} driver */
  function target(session, driver) {
    return { key: session, session, driver, fence: null, launch: null };
  }

  for (const many of [false, true]) {
    const name = many ? "waitForMany" : "waitFor";
    /** @param {LaneDriver} driver @param {Pick<Parameters<typeof waitFor>[2], "pollIntervalMs" | "timeoutMs" | "signal">} options */
    const wait = (driver, options) => many
      ? waitForMany([target("lane", driver)], { until, ...options })
      : waitFor(driver, "lane", { mode: "wait", fence: null, launch: null, until, ...options });

    test(name + " keeps polling and times out across a backward clock step", async () => {
      const realNow = Date.now;
      const guard = AbortSignal.timeout(1_000);
      let offset = 0;
      let reads = 0;
      const driver = stubDriver({
        async status() {
          reads++;
          return obs({ state: "working" });
        },
      });
      Date.now = () => realNow() + offset;
      const step = setTimeout(() => { offset = -60_000; }, 0);
      try {
        const result = await wait(driver, { pollIntervalMs: 10, timeoutMs: 100, signal: guard });
        expect(result.outcome).toBe("timeout");
        expect(guard.aborted).toBe(false);
        expect(reads).toBeGreaterThan(1);
        expect(offset).toBe(-60_000);
      } finally {
        clearTimeout(step);
        Date.now = realNow;
      }
    });

    test(name + " bounds a hung read with zero timeout", async () => {
      const guard = AbortSignal.timeout(2_500);
      let reads = 0;
      const driver = stubDriver({
        status() {
          reads++;
          return new Promise(() => {});
        },
      });
      const result = await wait(driver, { timeoutMs: 0, signal: guard });
      expect(result.outcome).toBe("timeout");
      expect(guard.aborted).toBe(false);
      expect(reads).toBe(1);
    });

    test(name + " rejects sub-millisecond timeout and poll intervals", async () => {
      const driver = stubDriver({ async status() { return obs({ state: "done" }); } });
      await expectAsyncLaneError(() => wait(driver, { timeoutMs: 0.00001 }));
      await expectAsyncLaneError(() => wait(driver, { pollIntervalMs: 0.00001 }));
    });

    test(name + " accepts a newer read after a watch event in the same round", async () => {
      /** @type {((seen: AgentObservation) => void) | undefined} */
      let emit;
      const driver = stubDriver({
        async watch(_session, onChange) { emit = onChange; },
        async status() {
          emit?.(obs({ state: "working", now: isoAt(0) }));
          return obs({ state: "done", now: isoAt(1) });
        },
      });
      const result = await wait(driver, { pollIntervalMs: 1_000, timeoutMs: 100 });
      expect(result.outcome).toBe("reached");
    });
  }

  for (const any of [false, true]) {
    for (const terminal of ["gone", "stalled"]) {
      test(`waitForMany returns watched ${terminal} with a hung first round (any=${any})`, async () => {
        const watched = stubDriver({
          async watch(_session, onChange) {
            onChange(terminal === "gone" ? null : obs());
          },
          status() { return new Promise(() => {}); },
        });
        const hung = stubDriver({ status() { return new Promise(() => {}); } });
        const lane = {
          ...target("watched", watched),
          launch: { at: isoAt(0), prompted: true },
        };
        const result = await waitForMany([lane, target("hung", hung)], {
          mode: terminal === "gone" ? "send" : "wait",
          until,
          any,
          now: () => dateAt(FIRST_HOOK_GRACE_MS),
          timeoutMs: terminal === "gone" ? undefined : 30,
          signal: AbortSignal.timeout(2_500),
        });
        expect(result.outcome).toBe(terminal);
        expect(result.key).toBe("watched");
        expect(result.results.get("watched")).toEqual({ outcome: terminal });
      });
    }
  }

  for (const path of ["deadline", "grace", "partial success"]) {
    test(`waitForMany rejects and cleans up when onTargetOutcome throws on ${path}`, async () => {
      const failure = new Error("outcome callback failed");
      const signal = AbortSignal.timeout(2_500);
      /** @type {AbortSignal[]} */
      const siblingWatches = [];
      const driver = stubDriver({
        async watch(session, onChange, signal) {
          if (session === "hung") siblingWatches.push(signal);
          else if (path !== "partial success") onChange(null);
        },
        async status(session) {
          if (session === "reporting") return obs({ state: "done" });
          return new Promise(() => {});
        },
      });
      const wait = waitForMany([target("reporting", driver), target("hung", driver)], {
        until, mode: "send", any: path !== "partial success", signal,
        timeoutMs: path === "deadline" ? 30 : undefined,
        onTargetOutcome() { throw failure; },
      });
      await expect(wait).rejects.toBe(failure);
      expect(signal.aborted).toBe(false);
      expect(getEventListeners(signal, "abort")).toHaveLength(0);
      expect(siblingWatches.map(watch => watch.aborted)).toEqual([true]);
    });
  }

  test("waitForMany gives a later failure a fresh grace period after recovery", async () => {
    const driver = stubDriver({
      async watch(session, onChange) {
        if (session === "recovers") {
          onChange(obs());
          onChange(obs({ state: "working" }));
        } else if (session === "stalls") {
          await delay(600);
          onChange(obs());
        }
      },
      async status(session) {
        if (session === "ready") {
          await delay(1_250);
          return obs({ state: "done" });
        }
        return new Promise(() => {});
      },
    });
    const targets = ["recovers", "stalls", "ready"].map(session => ({
      ...target(session, driver),
      launch: { at: isoAt(0), prompted: true },
    }));
    const result = await waitForMany(targets, {
      until, any: true, now: () => dateAt(FIRST_HOOK_GRACE_MS), timeoutMs: 3_000,
    });
    expect(result.outcome).toBe("reached");
    expect(result.key).toBe("ready");
  });

  for (const { source, any, timeoutMs } of [
    { source: "poll", any: true, timeoutMs: 0 },
    { source: "poll", any: true, timeoutMs: 2_000 },
    { source: "poll", any: false, timeoutMs: 0 },
    { source: "watch", any: true, timeoutMs: 2_000 },
  ]) {
    test(`waitForMany allows a 300 ms sibling read after ${source} gone (any=${any}, timeout=${timeoutMs})`, async () => {
      const gone = stubDriver(source === "poll"
        ? { async status() { return null; } }
        : { async watch(_session, onChange) { onChange(null); } });
      const ready = stubDriver({
        async status() {
          await delay(300);
          return obs({ state: "done" });
        },
      });
      /** @type {string[]} */
      const callbacks = [];
      const result = await waitForMany([target("gone", gone), target("ready", ready)], {
        until, mode: "send", any, timeoutMs,
        onTargetOutcome(key) { callbacks.push(key); },
      });
      expect(result.outcome).toBe(any ? "reached" : "gone");
      expect(result.key).toBe(any ? "ready" : "gone");
      expect(result.results.get("ready")).toEqual({ outcome: "reached", status: "done" });
      expect(callbacks).toEqual(any ? ["ready"] : ["ready", "gone"]);
    });
  }

  test("waitForMany prefers a same-round reached over watch gone in a later round", async () => {
    let reads = 0;
    /** @type {((seen: null) => void) | undefined} */
    let emit;
    const driver = stubDriver({
      async watch(session, onChange) {
        if (session === "vanishing") emit = onChange;
      },
      async statusMany() {
        if (++reads === 2) emit?.(null);
        return {
          vanishing: obs({ state: "working" }),
          sibling: obs({ state: reads === 2 ? "done" : "working" }),
        };
      },
    });
    const result = await waitForMany([target("vanishing", driver), target("sibling", driver)], {
      until, any: true, pollIntervalMs: 10, timeoutMs: 500,
    });
    expect(result.outcome).toBe("reached");
    expect(result.key).toBe("sibling");
    expect(reads).toBe(2);
  });
});
