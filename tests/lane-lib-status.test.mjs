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
 * @typedef {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").AgentObservation} AgentObservation
 * @typedef {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").LaneDriver} LaneDriver
 */

/**
 * @param {{ status?: LaneDriver["status"], watch?: LaneDriver["watch"] }} overrides
 * @returns {LaneDriver}
 */
function stubDriver(overrides) {
  return /** @type {LaneDriver} */ (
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

  test("treats watch null as a wake signal and reads gone from driver.status (send mode)", async () => {
    let watchAborted = false;
    let statusCalls = 0;

    const customDriver = stubDriver({
      async status() {
        statusCalls++;
        return null;
      },
      watch(_session, onChange, signal) {
        onChange(null);
        return new Promise((resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              watchAborted = true;
              resolve();
            },
            { once: true },
          );
        });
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
    expect(watchAborted).toBe(true);
    expect(statusCalls).toBe(1);
  });

  test("keeps watching after watch null before seenAgent in wait mode and reads done from status", async () => {
    let watchAborted = false;
    let statusCalls = 0;

    const customDriver = stubDriver({
      async status() {
        statusCalls++;
        if (statusCalls === 1) return null;
        return obs({ state: "done", changedAt: isoAt(2_000), now: isoAt(2_000) });
      },
      watch(_session, onChange, signal) {
        onChange(null);
        return new Promise((resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              watchAborted = true;
              resolve();
            },
            { once: true },
          );
        });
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
    expect(watchAborted).toBe(true);
    expect(statusCalls).toBe(2);
  });

  test("wakes immediately on watch null after seenAgent in wait mode and confirms gone via status", async () => {
    let watchAborted = false;
    let statusCalls = 0;
    let exited = false;

    const customDriver = stubDriver({
      async status() {
        statusCalls++;
        if (exited) return null;
        return obs({ state: "working", changedAt: isoAt(0), now: isoAt(0) });
      },
      watch(_session, onChange, signal) {
        return new Promise((resolve) => {
          const timer = setTimeout(() => {
            exited = true;
            onChange(null);
          }, 20);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              watchAborted = true;
              resolve();
            },
            { once: true },
          );
        });
      },
    });

    const result = await waitFor(customDriver, "s-1", {
      until: ["done"],
      fence: null,
      mode: "wait",
      launch: null,
      pollIntervalMs: 2_000,
      timeoutMs: 1_000,
    });

    expect(result).toEqual({ outcome: "gone" });
    expect(watchAborted).toBe(true);
    expect(statusCalls).toBe(2);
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

  test("regression(F2): re-reads immediately after an in-flight status finishes when watch fired during the read", async () => {
    /** @type {((seen: AgentObservation | null) => void) | null} */
    let emitWatch = null;
    let statusCalls = 0;
    /** @type {() => void} */
    let releaseRead1 = () => {};
    const read1Gate = new Promise((resolve) => {
      releaseRead1 = () => resolve(undefined);
    });
    /** @type {() => void} */
    let onRead1Started = () => {};
    const read1Started = new Promise((resolve) => {
      onRead1Started = () => resolve(undefined);
    });

    const raceDriver = stubDriver({
      async status() {
        statusCalls++;
        if (statusCalls === 1) {
          onRead1Started();
          await read1Gate;
          return null;
        }
        return obs({ state: "done", changedAt: isoAt(2_000), now: isoAt(2_000) });
      },
      watch(_session, onChange, signal) {
        emitWatch = onChange;
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    });

    const waitPromise = waitFor(raceDriver, "s-f2-race", {
      until: ["done"],
      fence: null,
      mode: "wait",
      launch: null,
      pollIntervalMs: 5_000,
      timeoutMs: 1_000,
    });

    await read1Started;
    emitWatch?.(obs({ state: "done", changedAt: isoAt(2_000), now: isoAt(2_000) }));
    releaseRead1();

    expect(await waitPromise).toEqual({ outcome: "reached", status: "done" });
    expect(statusCalls).toBe(2);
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

  test("ignores a late watch observation arriving after a newer poll and serializes status reads", async () => {
    let clockOffsetMs = 29_000;
    const now = () => dateAt(clockOffsetMs);
    /** @type {((seen: AgentObservation | null) => void) | null} */
    let emitWatch = null;
    let statusCalls = 0;
    let inFlightReads = 0;
    let maxInFlightReads = 0;
    /** @type {() => void} */
    let onRead1Done = () => {};
    const read1Done = new Promise((resolve) => {
      onRead1Done = () => resolve(undefined);
    });
    /** @type {() => void} */
    let onRead2Done = () => {};
    const read2Done = new Promise((resolve) => {
      onRead2Done = () => resolve(undefined);
    });

    const driver = stubDriver({
      async status() {
        statusCalls++;
        inFlightReads++;
        maxInFlightReads = Math.max(maxInFlightReads, inFlightReads);
        try {
          if (statusCalls === 1) {
            queueMicrotask(onRead1Done);
            return obs({ state: "working", changedAt: isoAt(2_000), now: isoAt(2_000) });
          }
          if (statusCalls === 2) {
            queueMicrotask(onRead2Done);
            return obs({ state: "working", changedAt: isoAt(2_000), now: isoAt(30_000) });
          }
          return obs({ state: "done", changedAt: isoAt(31_000), now: isoAt(31_000) });
        } finally {
          inFlightReads--;
        }
      },
      watch(_session, onChange, signal) {
        emitWatch = onChange;
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    });

    const waitPromise = waitFor(driver, "s-late-watch", {
      until: ["done"],
      fence: null,
      mode: "wait",
      launch: { at: isoAt(0), prompted: true },
      now,
      pollIntervalMs: 5_000,
      timeoutMs: 1_000,
    });

    await read1Done;
    await Promise.resolve();
    await Promise.resolve();
    clockOffsetMs = 30_000;
    emitWatch?.(obs({ state: "unknown", changedAt: null, now: isoAt(0) }));

    await Promise.race([read2Done, waitPromise]);
    await Promise.resolve();
    await Promise.resolve();
    clockOffsetMs = 31_000;
    emitWatch?.(null);

    const result = await waitPromise;
    expect(result).toEqual({ outcome: "reached", status: "done" });
    expect(statusCalls).toBe(3);
    expect(maxInFlightReads).toBe(1);
  });

  test("restarts driver.watch after a watch stops and wakes on the restarted watch", async () => {
    let clockOffsetMs = 0;
    const now = () => dateAt(clockOffsetMs);
    let watchCalls = 0;
    let statusCalls = 0;
    /** @type {((seen: AgentObservation | null) => void) | null} */
    let emitWatch2 = null;
    /** @type {() => void} */
    let onWatch2Started = () => {};
    const watch2Started = new Promise((resolve) => {
      onWatch2Started = () => resolve(undefined);
    });
    /** @type {() => void} */
    let onRead1Done = () => {};
    const read1Done = new Promise((resolve) => {
      onRead1Done = () => resolve(undefined);
    });

    const driver = stubDriver({
      async status() {
        statusCalls++;
        if (statusCalls === 1) {
          queueMicrotask(onRead1Done);
          return obs({ state: "working", changedAt: isoAt(0), now: isoAt(0) });
        }
        return obs({ state: "done", changedAt: isoAt(1_000), now: isoAt(1_000) });
      },
      watch(_session, onChange, signal) {
        watchCalls++;
        if (watchCalls === 1) {
          return Promise.resolve();
        }
        emitWatch2 = onChange;
        onWatch2Started();
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    });

    const waitPromise = waitFor(driver, "s-watch-restart", {
      until: ["done"],
      fence: null,
      mode: "wait",
      launch: null,
      now,
      pollIntervalMs: 10_000,
      timeoutMs: 2_000,
    });

    await read1Done;
    await Promise.race([watch2Started, waitPromise]);
    if (emitWatch2 !== null) {
      clockOffsetMs = 1_000;
      emitWatch2(obs({ state: "done", changedAt: isoAt(1_000), now: isoAt(1_000) }));
    }

    const result = await waitPromise;
    expect(result).toEqual({ outcome: "reached", status: "done" });
    expect(watchCalls).toBeGreaterThanOrEqual(2);
    expect(statusCalls).toBe(2);
  });

  test("backs off watch restarts when a watch emits an event and stops repeatedly without spinning status", async () => {
    /** @type {number[]} */
    const watchStartTimes = [];
    let statusCalls = 0;

    const driver = stubDriver({
      async status() {
        statusCalls++;
        return null;
      },
      watch(_session, onChange) {
        watchStartTimes.push(performance.now());
        onChange(null);
        return Promise.resolve();
      },
    });

    const result = await waitFor(driver, "s-watch-backoff", {
      until: ["done"],
      fence: null,
      mode: "wait",
      launch: null,
      pollIntervalMs: 160,
      timeoutMs: 320,
    });

    expect(result).toEqual({ outcome: "timeout" });
    expect(watchStartTimes.length).toBeGreaterThanOrEqual(4);
    expect(watchStartTimes.length).toBeLessThanOrEqual(8);
    expect(statusCalls).toBeLessThanOrEqual(10);
    const gaps = watchStartTimes.slice(1).map((ts, idx) => ts - watchStartTimes[idx]);
    expect(Math.max(...gaps)).toBeGreaterThanOrEqual(50);
  });

  test("discards stale in-flight status (gone, stalled, or reached) when watch fires during the read", async () => {
    /**
     * @param {{
     *   mode: "send" | "wait",
     *   launch: { at: string, prompted: boolean } | null,
     *   now: () => Date,
     *   staleRead: AgentObservation | null,
     *   freshRead: AgentObservation,
     *   timeoutMs?: number,
     * }} cfg
     */
    const runCase = async (cfg) => {
      /** @type {((seen: AgentObservation | null) => void) | null} */
      let emitWatch = null;
      let statusCalls = 0;
      /** @type {() => void} */
      let onRead1Started = () => {};
      const read1Started = new Promise((resolve) => {
        onRead1Started = () => resolve(undefined);
      });
      /** @type {() => void} */
      let releaseRead1 = () => {};
      const read1Gate = new Promise((resolve) => {
        releaseRead1 = () => resolve(undefined);
      });

      const driver = stubDriver({
        async status() {
          statusCalls++;
          if (statusCalls === 1) {
            onRead1Started();
            await read1Gate;
            return cfg.staleRead;
          }
          return cfg.freshRead;
        },
        watch(_session, onChange, signal) {
          emitWatch = onChange;
          return new Promise((resolve) => {
            signal.addEventListener("abort", () => resolve(), { once: true });
          });
        },
      });

      const waitPromise = waitFor(driver, "s-stale-inflight", {
        until: ["done"],
        fence: null,
        mode: cfg.mode,
        launch: cfg.launch,
        now: cfg.now,
        pollIntervalMs: 500,
        timeoutMs: cfg.timeoutMs ?? 1_000,
      });

      await read1Started;
      emitWatch?.(obs({ state: "working", changedAt: isoAt(1_000), now: isoAt(1_000) }));
      releaseRead1();

      const result = await waitPromise;
      return { result, statusCalls };
    };

    const goneCase = await runCase({
      mode: "send",
      launch: null,
      now: () => dateAt(1_000),
      staleRead: null,
      freshRead: obs({ state: "done", changedAt: isoAt(2_000), now: isoAt(2_000) }),
    });
    expect(goneCase.result).toEqual({ outcome: "reached", status: "done" });
    expect(goneCase.statusCalls).toBe(2);

    const stalledCase = await runCase({
      mode: "wait",
      launch: { at: isoAt(0), prompted: true },
      now: () => dateAt(30_000),
      staleRead: obs({ state: "unknown", changedAt: null, now: isoAt(0) }),
      freshRead: obs({ state: "done", changedAt: isoAt(30_000), now: isoAt(30_000) }),
    });
    expect(stalledCase.result).toEqual({ outcome: "reached", status: "done" });
    expect(stalledCase.statusCalls).toBe(2);

    const reachedCase = await runCase({
      mode: "wait",
      launch: null,
      now: () => dateAt(1_000),
      staleRead: obs({ state: "done", changedAt: isoAt(0), now: isoAt(0) }),
      freshRead: obs({ state: "working", changedAt: isoAt(1_000), now: isoAt(1_000) }),
      timeoutMs: 80,
    });
    expect(reachedCase.result).toEqual({ outcome: "timeout" });
    expect(reachedCase.statusCalls).toBe(2);
  });

  test("does not starve under continuous watch notifications during every status read", async () => {
    /** @type {((seen: AgentObservation | null) => void) | null} */
    let emitWatch = null;
    let statusCalls = 0;

    const driver = stubDriver({
      async status() {
        statusCalls++;
        emitWatch?.(obs({ state: "done", changedAt: isoAt(1_000), now: isoAt(1_000 + statusCalls) }));
        return obs({ state: "done", changedAt: isoAt(1_000), now: isoAt(1_000 + statusCalls) });
      },
      watch(_session, onChange, signal) {
        emitWatch = onChange;
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    });

    const result = await waitFor(driver, "s-continuous-watch", {
      until: ["done"],
      fence: null,
      mode: "send",
      launch: null,
      pollIntervalMs: 500,
      timeoutMs: 150,
    });

    expect(result).toEqual({ outcome: "reached", status: "done" });
    expect(statusCalls).toBe(2);
  });

  test("preserves seenAgent when a stale non-null read is discarded before a subsequent null (wait mode)", async () => {
    const driver = createTestDriver({ now: () => dateAt(0) });
    const session = await openAgentSession(driver);
    driver.enqueueStatus(session, [
      { state: "working", changedAt: isoAt(1_000), now: isoAt(1_000) },
      null,
    ]);

    const result = await waitFor(driver, session, {
      until: ["done"],
      fence: null,
      mode: "wait",
      launch: null,
      pollIntervalMs: 10,
      timeoutMs: 150,
    });

    expect(result).toEqual({ outcome: "gone" });
  });
});

describe("wait-loop edge cases", () => {
  const until = [/** @type {const} */ ("done")];

  /** @param {LaneDriver} driver @param {Pick<Parameters<typeof waitFor>[2], "pollIntervalMs" | "timeoutMs" | "signal">} options */
  const wait = (driver, options) =>
    waitFor(driver, "lane", { mode: "wait", fence: null, launch: null, until, ...options });

  test("waitFor keeps polling and times out across a backward clock step", async () => {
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

  test("waitFor bounds a hung read with zero timeout", async () => {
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

  test("waitFor rejects sub-millisecond timeout and poll intervals", async () => {
    const driver = stubDriver({ async status() { return obs({ state: "done" }); } });
    await expectAsyncLaneError(() => wait(driver, { timeoutMs: 0.00001 }));
    await expectAsyncLaneError(() => wait(driver, { pollIntervalMs: 0.00001 }));
  });

  test("waitFor accepts a newer read after a watch event in the same round", async () => {
    /** @type {((seen: AgentObservation) => void) | undefined} */
    let emit;
    const driver = stubDriver({
      async watch(_session, onChange) { emit = onChange; },
      async status() {
        const notify = emit;
        emit = undefined;
        notify?.(obs({ state: "working", now: isoAt(0) }));
        return obs({ state: "done", now: isoAt(1) });
      },
    });
    const result = await wait(driver, { pollIntervalMs: 1_000, timeoutMs: 100 });
    expect(result.outcome).toBe("reached");
  });
});
