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
  const launchGraceAtMs =
    policy.stallKind === "launch" && launch != null && launch.prompted === true
      ? parseTimestampMs(launch.at)
      : null;
  const fenceLapseAtMs =
    policy.fenceLapses && fence != null && fence.changedAt !== null
      ? parseTimestampMs(fence.at)
      : null;

  let seenAgent = false;
  let active = fence?.state === "working";
  /** @type {number | null} */
  let seenSinceMs = null;
  /** @type {AgentObservation | null} */
  let lastSeen = null;

  /**
   * @param {Date} nowDate
   * @param {boolean} checkTimeout
   * @returns {WaitOutcome | null}
   */
  function evaluate(nowDate, checkTimeout) {
    const nowMs = nowDate.getTime();

    if (lastSeen !== null) {
      const effectiveFence = fence !== null && policy.fenceLapses && fenceLapsed(fence, nowDate) ? null : fence;
      const mapped = mapDriverState(lastSeen.state);
      if (mapped !== null && fenceAdmits(effectiveFence, lastSeen)) {
        active = true;
        if (untilSet.has(mapped)) {
          return { outcome: "reached", status: mapped };
        }
      }

      if (policy.stallKind === "launch" && laneStatus(lastSeen, launch, nowDate) === "stalled") {
        return { outcome: "stalled" };
      }
    }

    if (policy.stallKind === "activity" && !active && seenSinceMs !== null && nowMs - seenSinceMs >= SEND_STALL_MS) {
      return { outcome: "stalled" };
    }

    if (checkTimeout && deadlineMs !== null && nowMs >= deadlineMs) {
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
        lastSeen = null;
        if (policy.goneBeforeSeen || seenAgent) {
          return { outcome: "gone" };
        }
        return evaluate(nowDate, checkTimeout);
      }

      seenAgent = true;
      if (seenSinceMs === null) {
        seenSinceMs = nowDate.getTime();
      }
      lastSeen = seen;
      return evaluate(nowDate, checkTimeout);
    },

    /**
     * @param {Date} nowDate
     * @returns {WaitOutcome | null}
     */
    onUnobserved(nowDate) {
      lastSeen = null;
      return evaluate(nowDate, true);
    },

    /**
     * @param {Date} nowDate
     * @returns {WaitOutcome | null}
     */
    onTick(nowDate) {
      return evaluate(nowDate, true);
    },

    /**
     * @param {number} nowMs
     * @returns {number}
     */
    nextDeadlineDelayMs(nowMs) {
      let soonest = Infinity;

      if (deadlineMs !== null) {
        soonest = Math.min(soonest, Math.max(0, deadlineMs - nowMs));
      }

      if (policy.stallKind === "activity" && !active && seenSinceMs !== null) {
        soonest = Math.min(soonest, Math.max(0, seenSinceMs + SEND_STALL_MS - nowMs));
      }

      if (
        launchGraceAtMs !== null &&
        lastSeen !== null &&
        mapDriverState(lastSeen.state) === null &&
        lastSeen.changedAt === null
      ) {
        soonest = Math.min(soonest, Math.max(0, launchGraceAtMs + FIRST_HOOK_GRACE_MS - nowMs));
      }

      if (fenceLapseAtMs !== null) {
        const lapseDeadline = fenceLapseAtMs + FENCE_LAPSE_MS;
        if (nowMs < lapseDeadline) {
          soonest = Math.min(soonest, lapseDeadline - nowMs);
        }
      }

      return soonest;
    },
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

  const { now, pollIntervalMs, signal } = parsed;
  const machine = createWaitMachine({
    policy: parsed.policy,
    untilSet: parsed.untilSet,
    fence: parsed.fence,
    launch: parsed.launch,
    startMs: now().getTime(),
    timeoutMs: parsed.timeoutMs,
  });

  return new Promise((resolve) => {
    let settled = false;
    const watchAc = new AbortController();
    /** @type {ReturnType<typeof setTimeout> | null} */
    let sleepTimer = null;
    /** @type {(() => void) | null} */
    let wakeSleep = null;

    const clearSleep = () => {
      if (sleepTimer !== null) {
        clearTimeout(sleepTimer);
        sleepTimer = null;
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
        sleepTimer = setTimeout(() => {
          sleepTimer = null;
          const finish = wakeSleep;
          wakeSleep = null;
          finish?.();
        }, delayMs);
      });

    signal?.addEventListener("abort", onExternalAbort, { once: true });

    /** @param {AgentObservation | null} seen */
    const onWatchChange = (seen) => {
      if (settled || watchAc.signal.aborted) return;
      if (seen === null) {
        watchAc.abort();
      }
      const outcome = machine.onObservation(seen, now(), false);
      if (outcome !== null) {
        settle(outcome);
      } else {
        clearSleep();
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
      let lastPollWallMs = 0;
      let shouldPoll = true;

      while (!settled) {
        /** @type {Date} */
        let evalNow;
        if (shouldPoll) {
          /** @type {WaitOutcome | null} */
          let outcome;
          try {
            const seen = await driver.status(session);
            if (settled) return;
            evalNow = now();
            outcome = machine.onObservation(seen, evalNow, true);
          } catch {
            if (settled) return;
            evalNow = now();
            outcome = machine.onUnobserved(evalNow);
          }
          lastPollWallMs = Date.now();
          if (outcome !== null) {
            settle(outcome);
            return;
          }
          shouldPoll = false;
        } else {
          evalNow = now();
          const tickOutcome = machine.onTick(evalNow);
          if (tickOutcome !== null) {
            settle(tickOutcome);
            return;
          }
        }

        const deadlineDelay = machine.nextDeadlineDelayMs(evalNow.getTime());
        const pollElapsed = Date.now() - lastPollWallMs;
        const pollDelay = Math.max(0, pollIntervalMs - pollElapsed);

        if (pollDelay === 0) {
          shouldPoll = true;
          continue;
        }

        const sleepMs = Math.max(1, Math.ceil(Math.min(pollDelay, deadlineDelay)));
        await sleepFor(sleepMs);
        if (settled) return;

        if (Date.now() - lastPollWallMs >= pollIntervalMs) {
          shouldPoll = true;
        }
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
   *   key: string,
   *   driver: BatchCapableLaneDriver,
   *   session: string,
   *   watchAc: AbortController,
   *   machine: ReturnType<typeof createWaitMachine>,
   *   pending: boolean,
   * }} WaitManyEntry
   */

  /** @type {WaitManyEntry[]} */
  const entries = validatedTargets.map((target) => ({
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
  }));

  return new Promise((resolve) => {
    let settled = false;
    let firstPollDone = false;
    let pendingCount = entries.length;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let sleepTimer = null;
    /** @type {(() => void) | null} */
    let wakeSleep = null;

    const clearSleep = () => {
      if (sleepTimer !== null) {
        clearTimeout(sleepTimer);
        sleepTimer = null;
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
        sleepTimer = setTimeout(() => {
          sleepTimer = null;
          const finish = wakeSleep;
          wakeSleep = null;
          finish?.();
        }, delayMs);
      });

    /**
     * @param {Date} evalNow
     * @returns {Array<{ entry: WaitManyEntry, outcome: WaitOutcome }>}
     */
    const collectTickOutcomes = (evalNow) => {
      /** @type {Array<{ entry: WaitManyEntry, outcome: WaitOutcome }>} */
      const passOutcomes = [];
      for (const entry of entries) {
        if (!entry.pending) continue;
        const outcome = entry.machine.onTick(evalNow);
        if (outcome !== null) {
          passOutcomes.push({ entry, outcome });
        }
      }
      return passOutcomes;
    };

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
     * @param {Array<{ entry: WaitManyEntry, outcome: WaitOutcome }>} passOutcomes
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
        if (!item.entry.pending) continue;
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
        for (const { entry, outcome } of gone) {
          recordTargetOutcome(entry, outcome);
          if (settled) return true;
        }
        settle({ outcome: "gone", key: gone[0].entry.key, results });
        return true;
      }

      if (stalled.length > 0) {
        for (const { entry, outcome } of stalled) {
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
     * @param {WaitManyEntry[]} pending
     * @returns {Promise<Map<string, { unobserved: true } | { unobserved: false, seen: AgentObservation | null }>>}
     */
    const pollPendingTargets = async (pending) => {
      /** @type {Map<BatchCapableLaneDriver, WaitManyEntry[]>} */
      const byDriver = new Map();
      for (const entry of pending) {
        let group = byDriver.get(entry.driver);
        if (group === undefined) {
          group = [];
          byDriver.set(entry.driver, group);
        }
        group.push(entry);
      }

      /** @type {Map<string, { unobserved: true } | { unobserved: false, seen: AgentObservation | null }>} */
      const out = new Map();

      await Promise.all(
        Array.from(byDriver.entries(), async ([driver, group]) => {
          if (typeof driver.statusMany === "function") {
            try {
              const batch = await driver.statusMany(group.map((e) => e.session));
              if (batch == null || typeof batch !== "object" || Array.isArray(batch)) {
                for (const entry of group) {
                  out.set(entry.key, { unobserved: true });
                }
                return;
              }
              for (const entry of group) {
                out.set(entry.key, {
                  unobserved: false,
                  seen: readBatchObservation(batch, entry.session),
                });
              }
            } catch {
              for (const entry of group) {
                out.set(entry.key, { unobserved: true });
              }
            }
            return;
          }

          await Promise.all(
            group.map(async (entry) => {
              try {
                const seen = await driver.status(entry.session);
                out.set(entry.key, { unobserved: false, seen });
              } catch {
                out.set(entry.key, { unobserved: true });
              }
            }),
          );
        }),
      );

      return out;
    };

    signal?.addEventListener("abort", onExternalAbort, { once: true });

    for (const entry of entries) {
      if (settled) break;
      if (typeof entry.driver.watch !== "function") continue;

      /** @param {AgentObservation | null} seen */
      const onWatchChange = (seen) => {
        if (settled || !entry.pending || entry.watchAc.signal.aborted) return;
        if (seen === null) {
          entry.watchAc.abort();
        }
        const evalNow = now();
        const outcome = entry.machine.onObservation(seen, evalNow, false);
        if (outcome === null) {
          clearSleep();
          return;
        }
        if (outcome.outcome === "reached") {
          recordTargetOutcome(entry, outcome);
          if (settled) return;
          if (any) {
            settle({ outcome: "reached", key: entry.key, results });
          } else if (pendingCount === 0) {
            settle({ outcome: "reached", results });
          } else {
            clearSleep();
          }
          return;
        }
        if (outcome.outcome === "gone") {
          recordTargetOutcome(entry, outcome);
          if (settled) return;
          settle({ outcome: "gone", key: entry.key, results });
          return;
        }
        if (outcome.outcome === "stalled") {
          if (!firstPollDone) {
            clearSleep();
            return;
          }
          const tickOutcomes = collectTickOutcomes(evalNow);
          applyPassOutcomes(tickOutcomes, evalNow, false);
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
      let lastRoundWallMs = 0;
      let shouldPoll = true;

      while (!settled) {
        /** @type {Date} */
        let evalNow;
        if (shouldPoll) {
          const pending = entries.filter((e) => e.pending);
          if (pending.length === 0) {
            settle({ outcome: "reached", results });
            return;
          }

          const observations = await pollPendingTargets(pending);
          if (settled) return;

          lastRoundWallMs = Date.now();
          firstPollDone = true;
          evalNow = now();

          /** @type {Array<{ entry: WaitManyEntry, outcome: WaitOutcome }>} */
          const passOutcomes = [];
          for (const entry of pending) {
            if (!entry.pending) continue;
            const obsResult = observations.get(entry.key);
            const outcome =
              obsResult === undefined || obsResult.unobserved
                ? entry.machine.onUnobserved(evalNow)
                : entry.machine.onObservation(obsResult.seen, evalNow, false);
            if (outcome !== null) {
              passOutcomes.push({ entry, outcome });
            }
          }

          if (applyPassOutcomes(passOutcomes, evalNow, true)) {
            return;
          }
          shouldPoll = false;
        } else {
          evalNow = now();
          const tickOutcomes = collectTickOutcomes(evalNow);
          if (applyPassOutcomes(tickOutcomes, evalNow, true)) {
            return;
          }
        }

        const evalMs = evalNow.getTime();
        let deadlineDelay = deadlineMs !== null ? Math.max(0, deadlineMs - evalMs) : Infinity;
        for (const entry of entries) {
          if (entry.pending) {
            deadlineDelay = Math.min(deadlineDelay, entry.machine.nextDeadlineDelayMs(evalMs));
          }
        }

        const pollElapsed = Date.now() - lastRoundWallMs;
        const pollDelay = Math.max(0, pollIntervalMs - pollElapsed);

        if (pollDelay === 0) {
          shouldPoll = true;
          continue;
        }

        const sleepMs = Math.max(1, Math.ceil(Math.min(pollDelay, deadlineDelay)));
        await sleepFor(sleepMs);
        if (settled) return;

        if (Date.now() - lastRoundWallMs >= pollIntervalMs) {
          shouldPoll = true;
        }
      }
    };

    runLoop().catch(() => {
      settlePendingTimeout();
    });
  });
}
