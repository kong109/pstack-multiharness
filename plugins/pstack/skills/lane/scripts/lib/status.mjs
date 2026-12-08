import { LaneError } from "./errors.mjs";

/**
 * @typedef {import("./types.mjs").AgentObservation} AgentObservation
 * @typedef {import("./types.mjs").DriverState} DriverState
 * @typedef {import("./types.mjs").Lane} Lane
 * @typedef {import("./types.mjs").LaneDriver} LaneDriver
 * @typedef {import("./types.mjs").SentTurn} SentTurn
 * @typedef {"working" | "waiting" | "done"} TargetStatus
 * @typedef {"working" | "waiting" | "done" | "stalled" | null} LaneStatus
 * @typedef {{ outcome: "reached", status: TargetStatus } | { outcome: "timeout" | "gone" | "stalled" }} WaitOutcome
 * @typedef {{ pollIntervalMs: number, fenceLapses: boolean, goneBeforeSeen: boolean, stallKind: "activity" | "launch" }} ModePolicy
 * @typedef {LaneDriver & {
 *   statusMany?: (sessions: string[]) => Promise<Map<string, AgentObservation | null> | Record<string, AgentObservation | null>>
 * }} BatchCapableLaneDriver
 * @typedef {{
 *   key: string,
 *   driver: BatchCapableLaneDriver,
 *   session: string,
 *   fence: SentTurn | null,
 *   launch: Lane["launch"],
 * }} WaitManyTarget
 * @typedef {{
 *   until: TargetStatus[],
 *   mode?: "wait" | "send",
 *   any?: boolean,
 *   timeoutMs?: number,
 *   signal?: AbortSignal,
 *   now?: () => Date,
 *   pollIntervalMs?: number,
 *   onTargetOutcome?: (key: string, outcome: WaitOutcome) => void,
 * }} WaitManyOptions
 * @typedef {{
 *   outcome: "reached" | "timeout" | "gone" | "stalled",
 *   key?: string,
 *   results: Map<string, WaitOutcome>,
 * }} WaitManyOutcome
 */

export const FIRST_HOOK_GRACE_MS = 30_000;
export const SEND_STALL_MS = 5_000;
export const FENCE_LAPSE_MS = 120_000;

const MAX_TIMEOUT_MS = 2_147_483_647;

/** @type {Readonly<{ send: 250, wait: 2000 }>} */
export const POLL_INTERVAL_MS = Object.freeze({
  send: 250,
  wait: 2000,
});

/** @type {Readonly<Record<string, TargetStatus>>} */
const DRIVER_STATE_TO_STATUS = Object.freeze(
  Object.assign(Object.create(null), {
    working: "working",
    blocked: "waiting",
    done: "done",
    error: "done",
  }),
);

/** @type {Readonly<Record<"send" | "wait", Readonly<ModePolicy>>>} */
const MODE_POLICY = Object.freeze({
  send: Object.freeze({
    pollIntervalMs: POLL_INTERVAL_MS.send,
    fenceLapses: false,
    goneBeforeSeen: true,
    stallKind: "activity",
  }),
  wait: Object.freeze({
    pollIntervalMs: POLL_INTERVAL_MS.wait,
    fenceLapses: true,
    goneBeforeSeen: false,
    stallKind: "launch",
  }),
});

/** @type {ReadonlySet<TargetStatus>} */
const TARGET_STATUSES = new Set(["working", "waiting", "done"]);

/** @returns {Date} */
function defaultNow() {
  return new Date();
}

/**
 * @param {number} timeoutMs
 * @param {() => void} onTimeout
 * @returns {() => void}
 */
function armDeadlineTimer(timeoutMs, onTimeout) {
  let cancelled = false;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  const startWallMs = Date.now();
  const targetWallMs = startWallMs + timeoutMs;

  /** @param {number} nowMs */
  const schedule = (nowMs) => {
    if (cancelled) return;
    const remaining = targetWallMs - nowMs;
    if (remaining <= 0) {
      timer = null;
      onTimeout();
      return;
    }
    const step = Math.min(remaining, MAX_TIMEOUT_MS);
    timer = setTimeout(() => {
      timer = null;
      schedule(Date.now());
    }, step);
  };

  schedule(startWallMs);

  return () => {
    cancelled = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
}

/**
 * @param {string | null | undefined} state
 * @returns {TargetStatus | null}
 */
function mapDriverState(state) {
  if (typeof state !== "string") return null;
  return DRIVER_STATE_TO_STATUS[state] ?? null;
}

/**
 * @param {string | null | undefined} iso
 * @returns {number | null}
 */
function parseTimestampMs(iso) {
  if (typeof iso !== "string") return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * @param {string | null | undefined} iso
 * @returns {number | null}
 */
function wholeSecs(iso) {
  const ms = parseTimestampMs(iso);
  return ms === null ? null : Math.floor(ms / 1000);
}

/**
 * Map a driver's agent observation and launch metadata to a lane status.
 *
 * @param {AgentObservation} seen
 * @param {Lane["launch"]} launch
 * @param {Date} now
 * @returns {LaneStatus}
 */
export function laneStatus(seen, launch, now) {
  const mapped = mapDriverState(seen?.state);
  if (mapped !== null) return mapped;
  if (seen == null || seen.changedAt !== null) return null;
  if (launch == null || launch.prompted !== true) return null;
  const launchMs = parseTimestampMs(launch.at);
  if (launchMs === null) return null;
  return now.getTime() - launchMs >= FIRST_HOOK_GRACE_MS ? "stalled" : null;
}

/**
 * Decide whether an observation clears a recorded turn fence.
 *
 * @param {SentTurn | null | undefined} fence
 * @param {AgentObservation | null | undefined} seen
 * @returns {boolean}
 */
export function fenceAdmits(fence, seen) {
  const mapped = mapDriverState(seen?.state);
  if (mapped === null) return false;
  if (fence == null || fence.changedAt == null) return true;

  const baselineSec = wholeSecs(fence.changedAt);
  const seenSec = wholeSecs(seen?.changedAt);
  if (baselineSec === null || seenSec === null) return false;

  return fence.state === "working" ? seenSec >= baselineSec : seenSec > baselineSec;
}

/**
 * Decide whether a recorded turn fence has lapsed on the controller clock.
 *
 * @param {SentTurn | null | undefined} fence
 * @param {Date} now
 * @returns {boolean}
 */
export function fenceLapsed(fence, now) {
  if (fence == null) return false;
  const atMs = parseTimestampMs(fence.at);
  if (atMs === null) return false;
  return now.getTime() - atMs >= FENCE_LAPSE_MS;
}

/**
 * Check whether an observation's done/waiting transition happened in the current host second.
 *
 * @param {AgentObservation | null | undefined} seen
 * @returns {boolean}
 */
export function sameSecond(seen) {
  if (seen == null) return false;
  const mapped = mapDriverState(seen.state);
  if (mapped !== "done" && mapped !== "waiting") return false;

  const changedSec = wholeSecs(seen.changedAt);
  const nowSec = wholeSecs(seen.now);
  if (changedSec === null || nowSec === null) return false;
  return changedSec >= nowSec;
}

/**
 * Format an elapsed millisecond duration in `"coarse"` or `"precise"` style.
 *
 * @param {number} ms
 * @param {"coarse" | "precise"} style
 * @returns {string}
 */
export function formatElapsed(ms, style) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) {
    throw new LaneError("error", "formatElapsed requires a finite number of milliseconds");
  }
  if (style !== "coarse" && style !== "precise") {
    throw new LaneError("error", `invalid elapsed format style: ${String(style)}`);
  }

  const secs = Math.floor(Math.max(0, ms) / 1000);
  if (secs < 60) return `${secs}s`;

  if (secs < 3600) {
    const mins = Math.floor(secs / 60);
    if (style === "coarse") return `${mins}m`;
    const remSecs = secs % 60;
    return `${mins}m ${String(remSecs).padStart(2, "0")}s`;
  }

  const hours = Math.floor(secs / 3600);
  const remMins = Math.floor((secs % 3600) / 60);
  if (style === "coarse") {
    return remMins === 0 ? `${hours}h` : `${hours}h ${remMins}m`;
  }
  return `${hours}h ${String(remMins).padStart(2, "0")}m`;
}

/**
 * Sleep until the next whole second boundary, resolving early if `signal` aborts.
 *
 * @param {{ signal?: AbortSignal, now?: () => Date }} [opts]
 * @returns {Promise<void>}
 */
export function sleepToNextSecond(opts = {}) {
  const signal = opts?.signal;
  if (signal?.aborted) return Promise.resolve();

  const now = opts?.now ?? defaultNow;
  const nowMs = now().getTime();
  const waitMs = 1000 - (((nowMs % 1000) + 1000) % 1000);

  return new Promise((resolve) => {
    let done = false;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let timer = null;

    const finish = () => {
      if (done) return;
      done = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      signal?.removeEventListener("abort", finish);
      resolve();
    };

    signal?.addEventListener("abort", finish, { once: true });
    timer = setTimeout(finish, waitMs);
  });
}

/**
 * @param {{
 *   until: TargetStatus[],
 *   fence: SentTurn | null,
 *   mode: "send" | "wait",
 *   launch: Lane["launch"],
 *   timeoutMs?: number,
 *   signal?: AbortSignal,
 *   now?: () => Date,
 *   pollIntervalMs?: number,
 * }} opts
 * @param {string} [fnName]
 */
function parseWaitOptions(opts, fnName = "waitFor") {
  if (opts == null || typeof opts !== "object") {
    throw new LaneError("error", `${fnName} requires an options object`);
  }
  if (opts.mode !== "send" && opts.mode !== "wait") {
    throw new LaneError("error", `invalid ${fnName} mode: ${String(opts.mode)}`);
  }
  if (!Array.isArray(opts.until) || opts.until.length === 0) {
    throw new LaneError("error", `${fnName} requires a non-empty until array`);
  }
  /** @type {Set<TargetStatus>} */
  const untilSet = new Set();
  for (const status of opts.until) {
    if (!TARGET_STATUSES.has(status)) {
      throw new LaneError("error", `invalid ${fnName} target status: ${String(status)}`);
    }
    untilSet.add(status);
  }
  if (
    opts.timeoutMs !== undefined &&
    (typeof opts.timeoutMs !== "number" || !Number.isFinite(opts.timeoutMs) || opts.timeoutMs < 0)
  ) {
    throw new LaneError("error", `${fnName} timeoutMs must be a finite number >= 0`);
  }
  if (
    opts.pollIntervalMs !== undefined &&
    (typeof opts.pollIntervalMs !== "number" || !Number.isFinite(opts.pollIntervalMs) || opts.pollIntervalMs <= 0)
  ) {
    throw new LaneError("error", `${fnName} pollIntervalMs must be a finite number > 0`);
  }
  if (opts.now !== undefined && typeof opts.now !== "function") {
    throw new LaneError("error", `${fnName} now must be a function`);
  }

  const policy = MODE_POLICY[opts.mode];
  return {
    policy,
    untilSet,
    fence: opts.fence ?? null,
    launch: opts.launch ?? null,
    timeoutMs: opts.timeoutMs,
    signal: opts.signal,
    now: opts.now ?? defaultNow,
    pollIntervalMs: opts.pollIntervalMs ?? policy.pollIntervalMs,
  };
}

/**
 * @param {{
 *   policy: Readonly<ModePolicy>,
 *   untilSet: ReadonlySet<TargetStatus>,
 *   fence: SentTurn | null,
 *   launch: Lane["launch"],
 *   startMs: number,
 *   timeoutMs: number | undefined,
 * }} config
 */
function createWaitMachine(config) {
  const { policy, untilSet, fence, launch, startMs, timeoutMs } = config;
  const deadlineMs = timeoutMs !== undefined ? startMs + timeoutMs : null;

  let seenAgent = false;
  let active = fence?.state === "working";
  /** @type {number | null} */
  let seenSinceMs = null;

  /**
   * @param {Date} nowDate
   * @returns {boolean}
   */
  function isTimedOut(nowDate) {
    return deadlineMs !== null && nowDate.getTime() >= deadlineMs;
  }

  /**
   * @param {AgentObservation | null} seen
   * @param {Date} nowDate
   * @param {boolean} checkTimeout
   * @returns {WaitOutcome | null}
   */
  function evaluate(seen, nowDate, checkTimeout) {
    const nowMs = nowDate.getTime();

    if (seen !== null) {
      const effectiveFence = fence !== null && policy.fenceLapses && fenceLapsed(fence, nowDate) ? null : fence;
      const mapped = mapDriverState(seen.state);
      if (mapped !== null && fenceAdmits(effectiveFence, seen)) {
        active = true;
        if (untilSet.has(mapped)) {
          return { outcome: "reached", status: mapped };
        }
      }

      if (policy.stallKind === "launch" && laneStatus(seen, launch, nowDate) === "stalled") {
        return { outcome: "stalled" };
      }
    }

    if (policy.stallKind === "activity" && !active && seenSinceMs !== null && nowMs - seenSinceMs >= SEND_STALL_MS) {
      return { outcome: "stalled" };
    }

    if (checkTimeout && isTimedOut(nowDate)) {
      return { outcome: "timeout" };
    }

    return null;
  }

  return {
    /**
     * @param {AgentObservation | null} seen
     * @param {Date} nowDate
     * @param {boolean} checkTimeout
     * @returns {WaitOutcome | null}
     */
    onObservation(seen, nowDate, checkTimeout) {
      if (seen === null) {
        if (policy.goneBeforeSeen || seenAgent) {
          return { outcome: "gone" };
        }
        return evaluate(null, nowDate, checkTimeout);
      }

      seenAgent = true;
      if (seenSinceMs === null) {
        seenSinceMs = nowDate.getTime();
      }
      return evaluate(seen, nowDate, checkTimeout);
    },

    /**
     * @param {Date} nowDate
     * @param {boolean} checkTimeout
     * @returns {WaitOutcome | null}
     */
    onUnobserved(nowDate, checkTimeout) {
      return evaluate(null, nowDate, checkTimeout);
    },

    isTimedOut,
  };
}

/**
 * Wait for a single session to reach one of `opts.until` or terminate.
 *
 * @param {LaneDriver} driver
 * @param {string} session
 * @param {{
 *   until: TargetStatus[],
 *   fence: SentTurn | null,
 *   mode: "send" | "wait",
 *   launch: Lane["launch"],
 *   timeoutMs?: number,
 *   signal?: AbortSignal,
 *   now?: () => Date,
 *   pollIntervalMs?: number,
 * }} opts
 * @returns {Promise<WaitOutcome>}
 */
export async function waitFor(driver, session, opts) {
  const parsed = parseWaitOptions(opts);
  if (parsed.signal?.aborted) {
    return { outcome: "timeout" };
  }

  const { now, pollIntervalMs, signal, timeoutMs } = parsed;
  const startMs = now().getTime();
  const deadlineMs = timeoutMs !== undefined ? startMs + timeoutMs : null;
  const machine = createWaitMachine({
    policy: parsed.policy,
    untilSet: parsed.untilSet,
    fence: parsed.fence,
    launch: parsed.launch,
    startMs,
    timeoutMs,
  });

  return new Promise((resolve) => {
    let settled = false;
    let watchSeq = 0;
    const watchAc = new AbortController();
    /** @type {(() => void) | null} */
    let cancelTimeout = null;
    /** @type {(() => void) | null} */
    let cancelSleep = null;
    /** @type {(() => void) | null} */
    let wakeSleep = null;

    const clearSleep = () => {
      if (cancelSleep !== null) {
        cancelSleep();
        cancelSleep = null;
      }
      if (wakeSleep !== null) {
        const wake = wakeSleep;
        wakeSleep = null;
        wake();
      }
    };

    /** @param {WaitOutcome} outcome */
    const settle = (outcome) => {
      if (settled) return;
      settled = true;
      if (cancelTimeout !== null) {
        cancelTimeout();
        cancelTimeout = null;
      }
      watchAc.abort();
      signal?.removeEventListener("abort", onExternalAbort);
      clearSleep();
      resolve(outcome);
    };

    const onExternalAbort = () => settle({ outcome: "timeout" });

    /** @param {number} delayMs */
    const sleepFor = (delayMs) =>
      new Promise((wake) => {
        if (settled) {
          wake(undefined);
          return;
        }
        wakeSleep = () => wake(undefined);
        cancelSleep = armDeadlineTimer(delayMs, () => {
          cancelSleep = null;
          const finish = wakeSleep;
          wakeSleep = null;
          finish?.();
        });
      });

    /**
     * @param {Date} evalNow
     * @returns {boolean}
     */
    const pastDeadline = (evalNow) =>
      deadlineMs !== null && timeoutMs !== undefined && timeoutMs > 0 && evalNow.getTime() > deadlineMs;

    if (timeoutMs !== undefined && timeoutMs > 0) {
      cancelTimeout = armDeadlineTimer(timeoutMs, () => {
        cancelTimeout = null;
        settle({ outcome: "timeout" });
      });
    }

    signal?.addEventListener("abort", onExternalAbort, { once: true });

    /** @param {AgentObservation | null} seen */
    const onWatchChange = (seen) => {
      if (settled || watchAc.signal.aborted) return;
      watchSeq++;
      if (seen === null) {
        watchAc.abort();
      }
      const evalNow = now();
      if (pastDeadline(evalNow)) {
        settle({ outcome: "timeout" });
        return;
      }
      const outcome = machine.onObservation(seen, evalNow, false);
      if (outcome !== null) {
        settle(outcome);
      }
    };

    if (typeof driver.watch === "function") {
      try {
        const watchPromise = driver.watch(session, onWatchChange, watchAc.signal);
        if (watchPromise && typeof watchPromise.catch === "function") {
          watchPromise.catch(() => {});
        }
      } catch {}
    }

    if (settled) return;

    const runLoop = async () => {
      while (!settled) {
        const seqBeforeRead = watchSeq;
        /** @type {WaitOutcome | null} */
        let outcome = null;

        try {
          const seen = await driver.status(session);
          if (settled) return;
          const evalNow = now();
          if (pastDeadline(evalNow)) {
            settle({ outcome: "timeout" });
            return;
          }
          if (watchSeq === seqBeforeRead) {
            outcome = machine.onObservation(seen, evalNow, true);
          } else if (machine.isTimedOut(evalNow)) {
            outcome = { outcome: "timeout" };
          }
        } catch {
          if (settled) return;
          const evalNow = now();
          if (pastDeadline(evalNow)) {
            settle({ outcome: "timeout" });
            return;
          }
          if (watchSeq === seqBeforeRead) {
            outcome = machine.onUnobserved(evalNow, true);
          } else if (machine.isTimedOut(evalNow)) {
            outcome = { outcome: "timeout" };
          }
        }

        if (outcome !== null) {
          settle(outcome);
          return;
        }

        await sleepFor(pollIntervalMs);
      }
    };

    runLoop().catch(() => {
      settle({ outcome: "timeout" });
    });
  });
}

/**
 * @param {WaitManyTarget[]} targets
 * @param {WaitManyOptions} opts
 */
function parseWaitManyInputs(targets, opts) {
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new LaneError("error", "waitForMany requires a non-empty targets array");
  }

  /** @type {Set<string>} */
  const seenKeys = new Set();
  /** @type {WaitManyTarget[]} */
  const validatedTargets = [];
  for (const target of targets) {
    if (target == null || typeof target !== "object") {
      throw new LaneError("error", "waitForMany target must be an object");
    }
    if (typeof target.key !== "string" || target.key.length === 0) {
      throw new LaneError("error", "waitForMany target key must be a non-empty string");
    }
    if (seenKeys.has(target.key)) {
      throw new LaneError("error", `duplicate waitForMany target key: ${target.key}`);
    }
    seenKeys.add(target.key);
    if (target.driver == null || typeof target.driver !== "object") {
      throw new LaneError("error", `waitForMany target "${target.key}" requires a driver object`);
    }
    if (typeof target.session !== "string" || target.session.length === 0) {
      throw new LaneError("error", `waitForMany target "${target.key}" requires a non-empty session`);
    }
    validatedTargets.push({
      key: target.key,
      driver: target.driver,
      session: target.session,
      fence: target.fence ?? null,
      launch: target.launch ?? null,
    });
  }

  if (opts == null || typeof opts !== "object") {
    throw new LaneError("error", "waitForMany requires an options object");
  }
  if (opts.any !== undefined && typeof opts.any !== "boolean") {
    throw new LaneError("error", "waitForMany any must be a boolean");
  }
  if (opts.onTargetOutcome !== undefined && typeof opts.onTargetOutcome !== "function") {
    throw new LaneError("error", "waitForMany onTargetOutcome must be a function");
  }

  const parsed = parseWaitOptions(
    {
      until: opts.until,
      mode: opts.mode === undefined ? "wait" : opts.mode,
      fence: null,
      launch: null,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
      now: opts.now,
      pollIntervalMs: opts.pollIntervalMs,
    },
    "waitForMany",
  );

  return {
    targets: validatedTargets,
    parsed,
    any: opts.any ?? false,
    onTargetOutcome: opts.onTargetOutcome,
  };
}

/**
 * @param {Map<string, AgentObservation | null> | Record<string, AgentObservation | null>} batchResult
 * @param {string} session
 * @returns {AgentObservation | null}
 */
function readBatchObservation(batchResult, session) {
  if (batchResult instanceof Map) {
    return batchResult.has(session) ? (batchResult.get(session) ?? null) : null;
  }
  return Object.hasOwn(batchResult, session) ? (batchResult[session] ?? null) : null;
}

/**
 * Wait for one or all named sessions to reach `opts.until`, pacing poll rounds and preferring `driver.statusMany`.
 *
 * @param {WaitManyTarget[]} targets
 * @param {WaitManyOptions} opts
 * @returns {Promise<WaitManyOutcome>}
 */
export async function waitForMany(targets, opts) {
  const { targets: validatedTargets, parsed, any, onTargetOutcome } = parseWaitManyInputs(targets, opts);

  /** @type {Map<string, WaitOutcome>} */
  const results = new Map();
  if (parsed.signal?.aborted) {
    for (const target of validatedTargets) {
      results.set(target.key, { outcome: "timeout" });
    }
    return { outcome: "timeout", results };
  }

  const { now, pollIntervalMs, signal, policy, untilSet, timeoutMs } = parsed;
  const startMs = now().getTime();
  const deadlineMs = timeoutMs !== undefined ? startMs + timeoutMs : null;

  /**
   * @typedef {{
   *   index: number,
   *   key: string,
   *   driver: BatchCapableLaneDriver,
   *   session: string,
   *   watchAc: AbortController,
   *   machine: ReturnType<typeof createWaitMachine>,
   *   pending: boolean,
   *   watchSeq: number,
   *   deferredOutcome: WaitOutcome | null,
   * }} WaitManyEntry
   */

  /** @type {WaitManyEntry[]} */
  const entries = validatedTargets.map((target, index) => ({
    index,
    key: target.key,
    driver: target.driver,
    session: target.session,
    watchAc: new AbortController(),
    machine: createWaitMachine({
      policy,
      untilSet,
      fence: target.fence,
      launch: target.launch,
      startMs,
      timeoutMs: undefined,
    }),
    pending: true,
    watchSeq: 0,
    deferredOutcome: null,
  }));

  return new Promise((resolve) => {
    let settled = false;
    let firstPollDone = false;
    let pendingCount = entries.length;
    /** @type {(() => void) | null} */
    let cancelTimeout = null;
    /** @type {(() => void) | null} */
    let cancelSleep = null;
    /** @type {(() => void) | null} */
    let wakeSleep = null;

    const clearSleep = () => {
      if (cancelSleep !== null) {
        cancelSleep();
        cancelSleep = null;
      }
      if (wakeSleep !== null) {
        const wake = wakeSleep;
        wakeSleep = null;
        wake();
      }
    };

    /** @param {WaitManyOutcome} outcome */
    const settle = (outcome) => {
      if (settled) return;
      settled = true;
      if (cancelTimeout !== null) {
        cancelTimeout();
        cancelTimeout = null;
      }
      for (const entry of entries) {
        entry.watchAc.abort();
      }
      signal?.removeEventListener("abort", onExternalAbort);
      clearSleep();
      resolve(outcome);
    };

    const settlePendingTimeout = () => {
      if (settled) return;
      for (const entry of entries) {
        if (entry.pending) {
          entry.pending = false;
          pendingCount--;
          results.set(entry.key, { outcome: "timeout" });
        }
      }
      settle({ outcome: "timeout", results });
    };

    const onExternalAbort = () => settlePendingTimeout();

    /** @param {number} delayMs */
    const sleepFor = (delayMs) =>
      new Promise((wake) => {
        if (settled) {
          wake(undefined);
          return;
        }
        wakeSleep = () => wake(undefined);
        cancelSleep = armDeadlineTimer(delayMs, () => {
          cancelSleep = null;
          const finish = wakeSleep;
          wakeSleep = null;
          finish?.();
        });
      });

    /**
     * @param {Date} evalNow
     * @returns {boolean}
     */
    const pastDeadline = (evalNow) =>
      deadlineMs !== null && timeoutMs !== undefined && timeoutMs > 0 && evalNow.getTime() > deadlineMs;

    /**
     * @param {WaitManyEntry} entry
     * @param {WaitOutcome} outcome
     */
    const recordTargetOutcome = (entry, outcome) => {
      entry.pending = false;
      pendingCount--;
      entry.watchAc.abort();
      results.set(entry.key, outcome);
      onTargetOutcome?.(entry.key, outcome);
    };

    /**
     * @param {Array<{ entry: WaitManyEntry, outcome: WaitOutcome, watchSeq?: number }>} passOutcomes
     * @param {Date} evalNow
     * @param {boolean} checkTimeout
     * @returns {boolean}
     */
    const applyPassOutcomes = (passOutcomes, evalNow, checkTimeout) => {
      /** @type {Array<{ entry: WaitManyEntry, outcome: WaitOutcome }>} */
      const reached = [];
      /** @type {Array<{ entry: WaitManyEntry, outcome: WaitOutcome }>} */
      const gone = [];
      /** @type {Array<{ entry: WaitManyEntry, outcome: WaitOutcome }>} */
      const stalled = [];

      for (const item of passOutcomes) {
        if (!item.entry.pending || (item.watchSeq !== undefined && item.entry.watchSeq !== item.watchSeq)) continue;
        if (item.outcome.outcome === "reached") {
          reached.push(item);
        } else if (item.outcome.outcome === "gone") {
          gone.push(item);
        } else if (item.outcome.outcome === "stalled") {
          stalled.push(item);
        }
      }

      for (const { entry, outcome } of reached) {
        recordTargetOutcome(entry, outcome);
        if (settled) return true;
      }

      if (reached.length > 0) {
        if (any) {
          settle({ outcome: "reached", key: reached[0].entry.key, results });
          return true;
        }
        if (pendingCount === 0) {
          settle({ outcome: "reached", results });
          return true;
        }
      }

      if (gone.length > 0) {
        gone.sort((a, b) => a.entry.index - b.entry.index);
        for (const { entry, outcome } of gone) {
          if (!entry.pending) continue;
          recordTargetOutcome(entry, outcome);
          if (settled) return true;
        }
        settle({ outcome: "gone", key: gone[0].entry.key, results });
        return true;
      }

      if (stalled.length > 0) {
        stalled.sort((a, b) => a.entry.index - b.entry.index);
        for (const { entry, outcome } of stalled) {
          if (!entry.pending) continue;
          recordTargetOutcome(entry, outcome);
          if (settled) return true;
        }
        settle({ outcome: "stalled", key: stalled[0].entry.key, results });
        return true;
      }

      if (checkTimeout && deadlineMs !== null && evalNow.getTime() >= deadlineMs) {
        settlePendingTimeout();
        return true;
      }

      return false;
    };

    /**
     * @param {WaitManyEntry[]} toPoll
     * @param {Array<{ entry: WaitManyEntry, outcome: WaitOutcome, watchSeq?: number }>} passOutcomes
     * @returns {Promise<void>}
     */
    const pollPendingTargets = async (toPoll, passOutcomes) => {
      /** @type {Map<string, number>} */
      const seqBeforeRead = new Map();
      /** @type {Map<BatchCapableLaneDriver, WaitManyEntry[]>} */
      const byDriver = new Map();
      for (const entry of toPoll) {
        seqBeforeRead.set(entry.key, entry.watchSeq);
        let group = byDriver.get(entry.driver);
        if (group === undefined) {
          group = [];
          byDriver.set(entry.driver, group);
        }
        group.push(entry);
      }

      /**
       * @param {WaitManyEntry} entry
       * @param {{ unobserved: true } | { unobserved: false, seen: AgentObservation | null }} obsResult
       */
      const evaluatePolledEntry = (entry, obsResult) => {
        if (settled || !entry.pending) return;
        if (entry.watchSeq !== seqBeforeRead.get(entry.key)) return;
        const evalNow = now();
        if (pastDeadline(evalNow)) {
          settlePendingTimeout();
          return;
        }
        const outcome = obsResult.unobserved
          ? entry.machine.onUnobserved(evalNow, false)
          : entry.machine.onObservation(obsResult.seen, evalNow, false);
        if (outcome === null) return;
        if (outcome.outcome === "reached") {
          recordTargetOutcome(entry, outcome);
          if (settled) return;
          if (any) {
            settle({ outcome: "reached", key: entry.key, results });
          } else if (pendingCount === 0) {
            settle({ outcome: "reached", results });
          }
          return;
        }
        passOutcomes.push({ entry, outcome, watchSeq: entry.watchSeq });
      };

      await Promise.all(
        Array.from(byDriver.entries(), async ([driver, group]) => {
          if (typeof driver.statusMany === "function") {
            try {
              const batch = await driver.statusMany(group.map((e) => e.session));
              if (settled) return;
              if (batch == null || typeof batch !== "object" || Array.isArray(batch)) {
                for (const entry of group) {
                  evaluatePolledEntry(entry, { unobserved: true });
                  if (settled) return;
                }
                return;
              }
              for (const entry of group) {
                evaluatePolledEntry(entry, {
                  unobserved: false,
                  seen: readBatchObservation(batch, entry.session),
                });
                if (settled) return;
              }
            } catch {
              if (settled) return;
              for (const entry of group) {
                evaluatePolledEntry(entry, { unobserved: true });
                if (settled) return;
              }
            }
            return;
          }

          await Promise.all(
            group.map(async (entry) => {
              try {
                const seen = await driver.status(entry.session);
                evaluatePolledEntry(entry, { unobserved: false, seen });
              } catch {
                evaluatePolledEntry(entry, { unobserved: true });
              }
            }),
          );
        }),
      );
    };

    if (timeoutMs !== undefined && timeoutMs > 0) {
      cancelTimeout = armDeadlineTimer(timeoutMs, () => {
        cancelTimeout = null;
        settlePendingTimeout();
      });
    }

    signal?.addEventListener("abort", onExternalAbort, { once: true });

    for (const entry of entries) {
      if (settled) break;
      if (typeof entry.driver.watch !== "function") continue;

      /** @param {AgentObservation | null} seen */
      const onWatchChange = (seen) => {
        if (settled || !entry.pending || entry.watchAc.signal.aborted) return;
        entry.watchSeq++;
        if (seen === null) {
          entry.watchAc.abort();
        }
        const evalNow = now();
        if (pastDeadline(evalNow)) {
          settlePendingTimeout();
          return;
        }
        const outcome = entry.machine.onObservation(seen, evalNow, false);
        if (outcome === null) {
          entry.deferredOutcome = null;
          return;
        }
        if (outcome.outcome === "reached") {
          entry.deferredOutcome = null;
          recordTargetOutcome(entry, outcome);
          if (settled) return;
          if (any) {
            settle({ outcome: "reached", key: entry.key, results });
          } else if (pendingCount === 0) {
            settle({ outcome: "reached", results });
          }
          return;
        }
        if (outcome.outcome === "gone" || outcome.outcome === "stalled") {
          if (!firstPollDone && entries.length > 1) {
            entry.deferredOutcome = outcome;
            return;
          }
          recordTargetOutcome(entry, outcome);
          if (settled) return;
          settle({ outcome: outcome.outcome, key: entry.key, results });
        }
      };

      try {
        const watchPromise = entry.driver.watch(entry.session, onWatchChange, entry.watchAc.signal);
        if (watchPromise && typeof watchPromise.catch === "function") {
          watchPromise.catch(() => {});
        }
      } catch {}
    }

    if (settled) return;

    const runLoop = async () => {
      while (!settled) {
        const pending = entries.filter((e) => e.pending);
        if (pending.length === 0) {
          settle({ outcome: "reached", results });
          return;
        }

        const toPoll = pending.filter((e) => e.deferredOutcome === null);
        /** @type {Array<{ entry: WaitManyEntry, outcome: WaitOutcome, watchSeq?: number }>} */
        const passOutcomes = [];

        if (toPoll.length > 0) {
          await pollPendingTargets(toPoll, passOutcomes);
          if (settled) return;
        }

        firstPollDone = true;
        const evalNow = now();

        for (const entry of entries) {
          if (entry.pending && entry.deferredOutcome !== null) {
            passOutcomes.push({ entry, outcome: entry.deferredOutcome });
            entry.deferredOutcome = null;
          }
        }

        if (applyPassOutcomes(passOutcomes, evalNow, true)) {
          return;
        }

        await sleepFor(pollIntervalMs);
      }
    };

    runLoop().catch(() => {
      settlePendingTimeout();
    });
  });
}
