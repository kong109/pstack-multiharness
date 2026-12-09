import { UsageError } from "../cli.mjs";
import { inspectPath } from "../git.mjs";
import { findLane, readLane, readSent } from "../lanes.mjs";
import {
  FIRST_HOOK_GRACE_MS,
  POLL_INTERVAL_MS,
  fenceAdmits,
  fenceLapsed,
  formatElapsed,
  laneStatus,
} from "../status.mjs";

/**
 * @typedef {import("../types.mjs").AgentObservation} AgentObservation
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {import("../types.mjs").Io} Io
 * @typedef {import("../types.mjs").Lane} Lane
 * @typedef {import("../types.mjs").LaneDriver} LaneDriver
 * @typedef {import("../types.mjs").SentTurn} SentTurn
 * @typedef {import("../status.mjs").TargetStatus} TargetStatus
 *
 * @typedef {"unattached" | "watching" | "inspect_gone" | "exited" | "stalled" | "reached"} LanePhase
 *
 * @typedef {{
 *   seq: number,
 *   seen: AgentObservation,
 *   wallNowMs: number,
 * }} PendingObservation
 *
 * @typedef {{
 *   name: string,
 *   host: string,
 *   mux: Lane["mux"],
 *   worktree: string,
 *   session: string | null,
 *   launch: Lane["launch"],
 *   phase: LanePhase,
 *   seenAgent: boolean,
 *   fenceLoaded: boolean,
 *   fence: SentTurn | null,
 *   pendingObs: PendingObservation[],
 *   lastSeq: number,
 *   lastNonNullSeq: number,
 *   sessionGen: number,
 *   watchGen: number,
 *   watchStartSeq: number,
 *   watchSeenNonNull: boolean,
 *   reachedLabel: string | null,
 *   pollInFlightSeq: number | null,
 *   confirmInFlightSeq: number | null,
 *   fenceInFlight: boolean,
 *   lookupInFlightSeq: number | null,
 *   inspectInFlightSeq: number | null,
 *   watchActive: boolean,
 * }} LaneState
 *
 * @typedef {{
 *   targetStatus: TargetStatus,
 *   any: boolean,
 *   timeoutMs: number | undefined,
 *   pollIntervalMs: number,
 *   startWallMs: number,
 *   lastRoundAtMs: number | null,
 *   roundCount: number,
 *   nextSeq: number,
 *   timedOut: boolean,
 *   exited: boolean,
 *   lanes: LaneState[],
 * }} WaitState
 *
 * @typedef {{
 *   nowMs: () => number,
 *   wallNowMs: () => number,
 *   setTimer: (delayMs: number, fn: () => void) => () => void,
 * }} WaitClock
 *
 * @typedef {
 *   | { type: "tick", monoNowMs: number, wallNowMs: number }
 *   | { type: "deadline", monoNowMs: number, wallNowMs: number }
 *   | { type: "status_result", laneIndex: number, seq: number, ok: boolean, seen?: AgentObservation | null, wallNowMs: number }
 *   | { type: "status_batch", items: Array<{ laneIndex: number, seq: number, ok: boolean, seen?: AgentObservation | null }>, fallbackItems?: Array<{ laneIndex: number, seq: number, sessionGen: number }>, wallNowMs: number }
 *   | { type: "status_batch_fallback", items: Array<{ laneIndex: number, seq: number, sessionGen: number }>, wallNowMs: number }
 *   | { type: "confirm_result", laneIndex: number, seq: number, ok: boolean, seen?: AgentObservation | null, wallNowMs: number }
 *   | { type: "watch", laneIndex: number, watchGen?: number, seq?: number, seen: AgentObservation | null, wallNowMs: number }
 *   | { type: "watch_ended", laneIndex: number, watchGen: number }
 *   | { type: "inspect_result", laneIndex: number, seq: number, reason: "gone" | "missing_record", ok: boolean, result?: "missing" | "exists", wallNowMs: number }
 *   | { type: "fence_result", laneIndex: number, watchGen?: number, ok: boolean, fence?: SentTurn | null, wallNowMs: number }
 *   | { type: "lane_lookup", laneIndex: number, seq?: number, reason: "unattached" | "unseen_null", ok: boolean, lane?: Pick<Lane, "host" | "mux" | "worktree" | "session" | "launch"> | null, lookupId?: number, wallNowMs: number }
 * } WaitEvent
 *
 * @typedef {
 *   | { type: "start_poll_round", monoNowMs: number, lanes: Array<{ laneIndex: number, seq: number }> }
 *   | { type: "poll_lanes_fallback", lanes: Array<{ laneIndex: number, seq: number }> }
 *   | { type: "confirm_status", laneIndex: number, seq: number }
 *   | { type: "read_fence", laneIndex: number, watchGen: number }
 *   | { type: "start_watch", laneIndex: number, watchGen: number, syncSeq?: number }
 *   | { type: "stop_watch", laneIndex: number }
 *   | { type: "inspect_path", laneIndex: number, seq: number, reason: "gone" | "missing_record" }
 *   | { type: "lookup_lane", laneIndex: number, seq: number, reason: "unattached" | "unseen_null" }
 *   | { type: "adopt_runtime", laneIndex: number, host: string, mux: Lane["mux"], lookupId?: number }
 *   | { type: "print", text: string }
 *   | { type: "exit", code: number }
 * } WaitCommand
 *
 * @typedef {
 *   | { code: 0, reason: "reached" }
 *   | { code: 1, reason: "timeout", remaining: string[] }
 *   | { code: 3, reason: "exited", lane: string }
 *   | { code: 4, reason: "stalled", lane: string }
 * } ExitDecision
 */

export const WAIT_CLOCK = Symbol("lane.wait.clock");

/** @type {ReadonlySet<string>} */
const VALID_STATUSES = new Set(["working", "waiting", "done"]);
/** @type {ReadonlySet<string>} */
const WORK_COMMAND_TYPES = new Set([
  "start_poll_round",
  "poll_lanes_fallback",
  "confirm_status",
  "inspect_path",
  "lookup_lane",
  "read_fence",
  "start_watch",
  "adopt_runtime",
]);

const ROUND_READ_BUDGET_MS = 1_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const STALL_GRACE_SECS = Math.floor(FIRST_HOOK_GRACE_MS / 1000);

/**
 * @param {unknown} raw
 * @returns {number | undefined}
 */
function parseTimeoutSeconds(raw) {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) {
    throw new UsageError(`invalid value "${String(raw)}" for "--timeout": expected a non-negative integer`);
  }
  const secs = Number(raw);
  if (!Number.isSafeInteger(secs) || !Number.isFinite(secs * 1000)) {
    throw new UsageError(`invalid value "${raw}" for "--timeout": integer out of range`);
  }
  return secs * 1000;
}

/**
 * @param {string[]} rawNames
 * @returns {string[]}
 */
function dedupeNames(rawNames) {
  /** @type {string[]} */
  const out = [];
  /** @type {Set<string>} */
  const seen = new Set();
  for (const name of rawNames) {
    if (!seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

/**
 * @param {unknown} value
 * @returns {value is Map<string, AgentObservation | null> | Record<string, AgentObservation | null>}
 */
function isValidBatchResult(value) {
  if (value instanceof Map) return true;
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * @param {Map<string, AgentObservation | null> | Record<string, AgentObservation | null>} batch
 * @param {string} session
 * @returns {boolean}
 */
function hasBatchKey(batch, session) {
  if (batch instanceof Map) return batch.has(session);
  return Object.hasOwn(batch, session);
}

/**
 * @param {Map<string, AgentObservation | null> | Record<string, AgentObservation | null>} batch
 * @param {string} session
 * @returns {AgentObservation | null}
 */
function readBatchObservation(batch, session) {
  if (batch instanceof Map) {
    return batch.get(session) ?? null;
  }
  return batch[session] ?? null;
}

/**
 * @param {LaneState} lane
 * @returns {"merged" | "removed"}
 */
function removalLabel(lane) {
  return lane.host === "local" ? "merged" : "removed";
}

/**
 * @param {LaneState} lane
 * @returns {boolean}
 */
function hasFreshInspect(lane) {
  return lane.inspectInFlightSeq !== null && lane.inspectInFlightSeq >= lane.lastNonNullSeq;
}

/**
 * @param {LaneState} lane
 * @returns {boolean}
 */
function hasFreshConfirm(lane) {
  return lane.confirmInFlightSeq !== null && lane.confirmInFlightSeq >= lane.lastNonNullSeq;
}

/**
 * @param {LaneState} lane
 * @param {TargetStatus} targetStatus
 * @returns {boolean}
 */
function hasPendingFenceEval(lane, targetStatus) {
  if (lane.fenceLoaded || lane.pendingObs.length === 0) return false;
  return lane.pendingObs.some((obs) => laneStatus(obs.seen, null, new Date(obs.wallNowMs)) === targetStatus);
}

/**
 * @param {LaneState} lane
 * @returns {boolean}
 */
function hasFreshInFlight(lane) {
  return (
    hasFreshInspect(lane) ||
    hasFreshConfirm(lane) ||
    (lane.lookupInFlightSeq !== null && lane.lookupInFlightSeq >= lane.lastNonNullSeq && !lane.seenAgent) ||
    (lane.pollInFlightSeq !== null && lane.pollInFlightSeq >= lane.lastSeq) ||
    lane.fenceInFlight
  );
}

/**
 * Build the initial immutable wait state for all requested lanes.
 *
 * @param {{
 *   targetStatus?: TargetStatus,
 *   any?: boolean,
 *   timeoutMs?: number | undefined,
 *   pollIntervalMs?: number,
 *   startWallMs?: number,
 *   lanes: Array<{
 *     name: string,
 *     host?: string,
 *     mux?: Lane["mux"],
 *     worktree?: string,
 *     session?: string | null,
 *     launch?: Lane["launch"],
 *   }>,
 * }} config
 * @returns {WaitState}
 */
export function createInitialState(config) {
  return {
    targetStatus: config.targetStatus ?? "done",
    any: Boolean(config.any),
    timeoutMs: config.timeoutMs,
    pollIntervalMs: config.pollIntervalMs ?? POLL_INTERVAL_MS.wait,
    startWallMs: config.startWallMs ?? 0,
    lastRoundAtMs: null,
    roundCount: 0,
    nextSeq: 1,
    timedOut: false,
    exited: false,
    lanes: config.lanes.map((spec) => {
      const session = spec.session ?? null;
      return {
        name: spec.name,
        host: spec.host ?? "local",
        mux: spec.mux ?? "rex",
        worktree: spec.worktree ?? `/wt/${spec.name}`,
        session,
        launch: spec.launch ?? null,
        phase: session === null ? "unattached" : "watching",
        seenAgent: false,
        fenceLoaded: false,
        fence: null,
        pendingObs: [],
        lastSeq: 0,
        lastNonNullSeq: 0,
        sessionGen: 0,
        watchGen: 0,
        watchStartSeq: 0,
        watchSeenNonNull: false,
        reachedLabel: null,
        pollInFlightSeq: null,
        confirmInFlightSeq: null,
        fenceInFlight: false,
        lookupInFlightSeq: null,
        inspectInFlightSeq: null,
        watchActive: false,
      };
    }),
  };
}

/**
 * The single pure exit decider for `lane wait`.
 *
 * @param {WaitState} state
 * @returns {ExitDecision | null}
 */
export function decide(state) {
  if (state.exited) return null;

  const { lanes } = state;
  const isReached = state.any
    ? lanes.some((l) => l.phase === "reached")
    : lanes.every((l) => l.phase === "reached");
  if (isReached) {
    return { code: 0, reason: "reached" };
  }

  const anyFreshInFlight = lanes.some((l) => l.phase !== "reached" && hasFreshInFlight(l));
  const zeroTimeoutDone = state.timeoutMs === 0 && state.roundCount >= 1 && !anyFreshInFlight;
  const effectiveTimedOut = state.timedOut || zeroTimeoutDone;

  const exitedIdx = lanes.findIndex((l) => l.phase === "exited");
  const firstExited = exitedIdx >= 0 ? lanes[exitedIdx] : null;
  const firstStalled = lanes.find((l) => l.phase === "stalled") ?? null;

  if (firstExited !== null || firstStalled !== null) {
    let mustWait = false;
    if (!effectiveTimedOut) {
      if (state.any) {
        const candidate = firstExited ?? firstStalled;
        mustWait = lanes.some(
          (l) =>
            l.phase !== "reached" &&
            (hasPendingFenceEval(l, state.targetStatus) ||
              (l === candidate && l.phase === "stalled" && hasFreshConfirm(l)) ||
              (l !== candidate && l.phase !== "exited" && hasFreshInFlight(l))),
        );
      } else if (firstExited !== null) {
        if (hasPendingFenceEval(firstExited, state.targetStatus)) {
          mustWait = true;
        } else {
          for (let i = 0; i < exitedIdx; i++) {
            if (lanes[i].phase !== "reached" && (hasFreshInspect(lanes[i]) || hasFreshConfirm(lanes[i]))) {
              mustWait = true;
              break;
            }
          }
        }
      } else {
        const stalledLane = /** @type {LaneState} */ (firstStalled);
        mustWait =
          hasFreshConfirm(stalledLane) ||
          lanes.some(
            (l) => l !== stalledLane && l.phase !== "reached" && (hasFreshInspect(l) || hasFreshConfirm(l)),
          );
      }
    }

    if (!mustWait) {
      if (firstExited !== null) {
        return { code: 3, reason: "exited", lane: firstExited.name };
      }
      return { code: 4, reason: "stalled", lane: /** @type {LaneState} */ (firstStalled).name };
    }
  }

  if (effectiveTimedOut) {
    return {
      code: 1,
      reason: "timeout",
      remaining: lanes.filter((l) => l.phase !== "reached").map((l) => l.name),
    };
  }

  return null;
}

/**
 * @param {WaitState} state
 * @returns {WaitState}
 */
function cloneState(state) {
  return {
    ...state,
    lanes: state.lanes.slice(),
  };
}

/**
 * @param {WaitState} state
 * @param {Set<number>} clonedIndices
 * @param {number} laneIndex
 * @returns {LaneState}
 */
function mutableLane(state, clonedIndices, laneIndex) {
  if (!clonedIndices.has(laneIndex)) {
    state.lanes[laneIndex] = { ...state.lanes[laneIndex] };
    clonedIndices.add(laneIndex);
  }
  return state.lanes[laneIndex];
}

/**
 * @param {WaitState} state
 * @param {Set<number>} clonedIndices
 * @param {number} laneIndex
 * @param {string} label
 * @param {number} wallNowMs
 * @param {WaitCommand[]} commands
 */
function markLaneReached(state, clonedIndices, laneIndex, label, wallNowMs, commands) {
  const lane = mutableLane(state, clonedIndices, laneIndex);
  if (lane.phase === "reached") return;
  if (state.any && state.lanes.some((l) => l.phase === "reached")) return;

  lane.phase = "reached";
  lane.reachedLabel = label;
  lane.pendingObs = [];
  if (lane.watchActive) {
    lane.watchActive = false;
    lane.watchSeenNonNull = false;
    commands.push({ type: "stop_watch", laneIndex });
  }
  const elapsed = formatElapsed(Math.max(0, wallNowMs - state.startWallMs), "precise");
  commands.push({ type: "print", text: `${lane.name}: ${label} (${elapsed})\n` });
}

/**
 * @param {WaitState} state
 * @param {Set<number>} clonedIndices
 * @param {number} laneIndex
 * @param {AgentObservation} seen
 * @param {number} wallNowMs
 * @param {WaitCommand[]} commands
 */
function evaluateLoadedSeen(state, clonedIndices, laneIndex, seen, wallNowMs, commands) {
  const lane = mutableLane(state, clonedIndices, laneIndex);
  if (lane.phase === "reached") return;

  const evalNow = new Date(wallNowMs);
  const effectiveFence = lane.fence !== null && fenceLapsed(lane.fence, evalNow) ? null : lane.fence;
  const mapped = laneStatus(seen, null, evalNow);

  if (mapped !== null && fenceAdmits(effectiveFence, seen)) {
    if (mapped === state.targetStatus) {
      markLaneReached(state, clonedIndices, laneIndex, mapped, wallNowMs, commands);
    } else if (lane.phase === "stalled") {
      lane.phase = "watching";
    }
    return;
  }

  if (lane.phase === "watching" && laneStatus(seen, lane.launch, evalNow) === "stalled") {
    lane.phase = "stalled";
  }
}

/**
 * @param {WaitState} state
 * @param {Set<number>} clonedIndices
 * @param {number} laneIndex
 * @param {{
 *   source: "poll" | "watch" | "confirm",
 *   seq: number,
 *   ok: boolean,
 *   seen: AgentObservation | null,
 *   wallNowMs: number,
 * }} obs
 * @param {WaitCommand[]} commands
 */
function applyObservation(state, clonedIndices, laneIndex, obs, commands) {
  const lane = mutableLane(state, clonedIndices, laneIndex);

  if (obs.source === "poll" && lane.pollInFlightSeq === obs.seq) {
    lane.pollInFlightSeq = null;
  }
  if (obs.source === "confirm" && lane.confirmInFlightSeq === obs.seq) {
    lane.confirmInFlightSeq = null;
  }

  if (lane.phase === "reached" || lane.phase === "unattached") {
    return;
  }

  if (obs.seq < lane.lastSeq) {
    return;
  }

  if (!obs.ok) {
    if (lane.phase === "inspect_gone" && lane.inspectInFlightSeq === null) {
      const inspectSeq = state.nextSeq++;
      lane.inspectInFlightSeq = inspectSeq;
      commands.push({ type: "inspect_path", laneIndex, seq: inspectSeq, reason: "gone" });
    }
    return;
  }

  if (obs.seen === null) {
    const hadWatchNonNull = lane.watchSeenNonNull;
    if (obs.source === "watch" && lane.watchActive) {
      lane.watchActive = false;
      lane.watchSeenNonNull = false;
      lane.watchGen += 1;
      commands.push({ type: "stop_watch", laneIndex });
    }
    lane.lastSeq = Math.max(lane.lastSeq, obs.seq);

    if (lane.seenAgent) {
      if (lane.phase === "exited") {
        return;
      }
      if (lane.phase === "inspect_gone" && lane.inspectInFlightSeq !== null) {
        return;
      }
      if (obs.source === "watch" && !hadWatchNonNull && lane.lastNonNullSeq > lane.watchStartSeq) {
        if (lane.confirmInFlightSeq === null) {
          const confirmSeq = state.nextSeq++;
          lane.confirmInFlightSeq = confirmSeq;
          commands.push({ type: "confirm_status", laneIndex, seq: confirmSeq });
        }
        return;
      }
      lane.phase = "inspect_gone";
      const inspectSeq = state.nextSeq++;
      lane.inspectInFlightSeq = inspectSeq;
      commands.push({ type: "inspect_path", laneIndex, seq: inspectSeq, reason: "gone" });
      return;
    }

    if (lane.inspectInFlightSeq !== null) {
      return;
    }
    if (lane.lookupInFlightSeq === null) {
      const lookupSeq = state.nextSeq++;
      lane.lookupInFlightSeq = lookupSeq;
      commands.push({ type: "lookup_lane", laneIndex, seq: lookupSeq, reason: "unseen_null" });
    }
    return;
  }

  lane.lastSeq = Math.max(lane.lastSeq, obs.seq);
  lane.lastNonNullSeq = Math.max(lane.lastNonNullSeq, obs.seq);
  lane.seenAgent = true;
  if (obs.source === "watch") {
    lane.watchSeenNonNull = true;
  }

  const recovered =
    lane.phase === "inspect_gone" || lane.phase === "exited" || lane.phase === "stalled";
  if (recovered) {
    lane.phase = "watching";
  }

  if (!lane.fenceLoaded) {
    lane.pendingObs = [
      ...lane.pendingObs,
      { seq: obs.seq, seen: obs.seen, wallNowMs: obs.wallNowMs },
    ];
  } else {
    lane.pendingObs = [];
    evaluateLoadedSeen(state, clonedIndices, laneIndex, obs.seen, obs.wallNowMs, commands);
  }

  if (lane.phase !== "reached" && recovered && lane.phase === "watching" && !lane.watchActive) {
    const syncSeq = state.nextSeq++;
    lane.watchGen += 1;
    lane.watchActive = true;
    lane.watchSeenNonNull = false;
    lane.watchStartSeq = syncSeq;
    commands.push({
      type: "start_watch",
      laneIndex,
      watchGen: lane.watchGen,
      syncSeq,
    });
  }
}

/**
 * @param {WaitState} nextState
 * @param {WaitCommand[]} commands
 * @returns {{ state: WaitState, commands: WaitCommand[] }}
 */
function finalizeStep(nextState, commands) {
  const decision = decide(nextState);
  if (decision === null) {
    return { state: nextState, commands };
  }

  nextState.exited = true;
  /** @type {WaitCommand[]} */
  const finalCommands = commands.filter((cmd) => !WORK_COMMAND_TYPES.has(cmd.type));

  if (decision.reason === "exited") {
    finalCommands.push({
      type: "print",
      text: `${decision.lane}: agent exited unexpectedly\n`,
    });
  } else if (decision.reason === "stalled") {
    finalCommands.push({
      type: "print",
      text: `${decision.lane}: stalled: no status hook ${STALL_GRACE_SECS}s after launch. Run \`lane capture ${decision.lane}\` to see its screen, and answer any prompt with \`lane send ${decision.lane}\`.\n`,
    });
  } else if (decision.reason === "timeout") {
    finalCommands.push({
      type: "print",
      text: `Timeout waiting for: ${decision.remaining.join(", ")}\n`,
    });
  }

  finalCommands.push({ type: "exit", code: decision.code });
  return { state: nextState, commands: finalCommands };
}

/**
 * @param {WaitState} state
 * @param {Set<number>} cloned
 * @param {Array<{ laneIndex: number, seq: number, sessionGen: number }>} items
 * @param {WaitCommand[]} commands
 */
function applyBatchFallback(state, cloned, items, commands) {
  /** @type {Array<{ laneIndex: number, seq: number }>} */
  const fallbackLanes = [];

  for (const item of items) {
    const existing = state.lanes[item.laneIndex];
    if (!existing) continue;
    const lane = mutableLane(state, cloned, item.laneIndex);
    if (lane.pollInFlightSeq === item.seq) {
      lane.pollInFlightSeq = null;
    }
    if (
      lane.phase === "reached" ||
      lane.phase === "exited" ||
      lane.phase === "unattached" ||
      lane.session === null ||
      lane.sessionGen !== item.sessionGen
    ) {
      continue;
    }
    if (lane.pollInFlightSeq === null && lane.confirmInFlightSeq === null) {
      const freshSeq = state.nextSeq++;
      lane.pollInFlightSeq = freshSeq;
      fallbackLanes.push({ laneIndex: item.laneIndex, seq: freshSeq });
    }
  }

  if (fallbackLanes.length > 0) {
    commands.push({ type: "poll_lanes_fallback", lanes: fallbackLanes });
  }
}

/**
 * Pure, immutable state transition for `lane wait`.
 *
 * @param {WaitState} state
 * @param {WaitEvent} event
 * @returns {{ state: WaitState, commands: WaitCommand[] }}
 */
export function step(state, event) {
  if (state.exited) {
    return { state, commands: [] };
  }

  if (event.type === "tick") {
    if (state.lastRoundAtMs !== null && event.monoNowMs - state.lastRoundAtMs < state.pollIntervalMs) {
      return { state, commands: [] };
    }

    const nextState = cloneState(state);
    /** @type {Set<number>} */
    const cloned = new Set();
    /** @type {WaitCommand[]} */
    const commands = [];

    nextState.lastRoundAtMs = event.monoNowMs;
    nextState.roundCount = state.roundCount + 1;

    /** @type {Array<{ laneIndex: number, seq: number }>} */
    const pollLanes = [];

    for (let i = 0; i < nextState.lanes.length; i++) {
      const current = nextState.lanes[i];
      if (current.phase === "reached") continue;

      if (current.phase === "unattached") {
        if (current.lookupInFlightSeq === null) {
          const lane = mutableLane(nextState, cloned, i);
          const lookupSeq = nextState.nextSeq++;
          lane.lookupInFlightSeq = lookupSeq;
          commands.push({ type: "lookup_lane", laneIndex: i, seq: lookupSeq, reason: "unattached" });
        }
        continue;
      }

      const lane = mutableLane(nextState, cloned, i);
      if (!lane.fenceLoaded && !lane.fenceInFlight) {
        lane.fenceInFlight = true;
        commands.push({ type: "read_fence", laneIndex: i, watchGen: lane.sessionGen });
      }
      if (!lane.watchActive && lane.phase !== "inspect_gone" && lane.phase !== "exited" && lane.confirmInFlightSeq === null) {
        const syncSeq = nextState.nextSeq++;
        lane.watchActive = true;
        lane.watchSeenNonNull = false;
        lane.watchStartSeq = syncSeq;
        commands.push({
          type: "start_watch",
          laneIndex: i,
          watchGen: lane.watchGen,
          syncSeq,
        });
      }
      if (lane.phase === "inspect_gone" && lane.inspectInFlightSeq === null && lane.pollInFlightSeq !== null) {
        const inspectSeq = nextState.nextSeq++;
        lane.inspectInFlightSeq = inspectSeq;
        commands.push({ type: "inspect_path", laneIndex: i, seq: inspectSeq, reason: "gone" });
      }
      if (lane.phase !== "exited" && lane.pollInFlightSeq === null && lane.confirmInFlightSeq === null) {
        const pollSeq = nextState.nextSeq++;
        lane.pollInFlightSeq = pollSeq;
        pollLanes.push({ laneIndex: i, seq: pollSeq });
      }
    }

    if (pollLanes.length > 0) {
      commands.push({ type: "start_poll_round", monoNowMs: event.monoNowMs, lanes: pollLanes });
    }

    return finalizeStep(nextState, commands);
  }

  if (event.type === "deadline") {
    const nextState = cloneState(state);
    nextState.timedOut = true;
    return finalizeStep(nextState, []);
  }

  if (event.type === "status_result") {
    const nextState = cloneState(state);
    /** @type {Set<number>} */
    const cloned = new Set();
    /** @type {WaitCommand[]} */
    const commands = [];

    applyObservation(
      nextState,
      cloned,
      event.laneIndex,
      {
        source: "poll",
        seq: event.seq,
        ok: event.ok,
        seen: event.ok ? (event.seen ?? null) : null,
        wallNowMs: event.wallNowMs,
      },
      commands,
    );

    return finalizeStep(nextState, commands);
  }

  if (event.type === "status_batch") {
    const nextState = cloneState(state);
    /** @type {Set<number>} */
    const cloned = new Set();
    /** @type {WaitCommand[]} */
    const commands = [];

    for (const item of event.items) {
      applyObservation(
        nextState,
        cloned,
        item.laneIndex,
        {
          source: "poll",
          seq: item.seq,
          ok: item.ok,
          seen: item.ok ? (item.seen ?? null) : null,
          wallNowMs: event.wallNowMs,
        },
        commands,
      );
    }

    if (event.fallbackItems && event.fallbackItems.length > 0) {
      applyBatchFallback(nextState, cloned, event.fallbackItems, commands);
    }

    return finalizeStep(nextState, commands);
  }

  if (event.type === "status_batch_fallback") {
    const nextState = cloneState(state);
    /** @type {Set<number>} */
    const cloned = new Set();
    /** @type {WaitCommand[]} */
    const commands = [];

    applyBatchFallback(nextState, cloned, event.items, commands);

    return finalizeStep(nextState, commands);
  }

  if (event.type === "confirm_result") {
    const existing = state.lanes[event.laneIndex];
    if (!existing) return { state, commands: [] };

    const nextState = cloneState(state);
    /** @type {Set<number>} */
    const cloned = new Set();
    /** @type {WaitCommand[]} */
    const commands = [];

    applyObservation(
      nextState,
      cloned,
      event.laneIndex,
      {
        source: "confirm",
        seq: event.seq,
        ok: event.ok,
        seen: event.ok ? (event.seen ?? null) : null,
        wallNowMs: event.wallNowMs,
      },
      commands,
    );

    return finalizeStep(nextState, commands);
  }

  if (event.type === "watch") {
    const existing = state.lanes[event.laneIndex];
    if (!existing) return { state, commands: [] };
    if (event.watchGen !== undefined && event.watchGen !== existing.watchGen) {
      return { state, commands: [] };
    }
    if (existing.phase === "reached" || existing.phase === "unattached") {
      return { state, commands: [] };
    }

    const nextState = cloneState(state);
    /** @type {Set<number>} */
    const cloned = new Set();
    /** @type {WaitCommand[]} */
    const commands = [];

    const seq =
      event.seq !== undefined
        ? event.seq
        : event.seen === null &&
            !existing.seenAgent &&
            !existing.watchSeenNonNull &&
            existing.pollInFlightSeq !== null &&
            existing.pollInFlightSeq > existing.watchStartSeq
          ? existing.watchStartSeq
          : nextState.nextSeq++;
    if (seq < existing.lastSeq) {
      return { state, commands: [] };
    }

    applyObservation(
      nextState,
      cloned,
      event.laneIndex,
      {
        source: "watch",
        seq,
        ok: true,
        seen: event.seen,
        wallNowMs: event.wallNowMs,
      },
      commands,
    );

    return finalizeStep(nextState, commands);
  }

  if (event.type === "watch_ended") {
    const existing = state.lanes[event.laneIndex];
    if (!existing || existing.phase === "reached" || event.watchGen !== existing.watchGen) {
      return { state, commands: [] };
    }

    const nextState = cloneState(state);
    /** @type {Set<number>} */
    const cloned = new Set();
    const lane = mutableLane(nextState, cloned, event.laneIndex);
    lane.watchActive = false;
    lane.watchSeenNonNull = false;
    lane.watchGen += 1;
    return finalizeStep(nextState, []);
  }

  if (event.type === "inspect_result") {
    const existing = state.lanes[event.laneIndex];
    if (!existing) return { state, commands: [] };

    const nextState = cloneState(state);
    /** @type {Set<number>} */
    const cloned = new Set();
    /** @type {WaitCommand[]} */
    const commands = [];
    const lane = mutableLane(nextState, cloned, event.laneIndex);

    if (lane.inspectInFlightSeq === event.seq) {
      lane.inspectInFlightSeq = null;
    }

    if (lane.phase === "reached" || !event.ok || event.seq < lane.lastNonNullSeq) {
      return finalizeStep(nextState, commands);
    }

    if (event.result === "missing") {
      lane.lastSeq = Math.max(lane.lastSeq, event.seq);
      markLaneReached(
        nextState,
        cloned,
        event.laneIndex,
        removalLabel(lane),
        event.wallNowMs,
        commands,
      );
    } else if (event.result === "exists") {
      if (event.reason === "gone" && lane.phase === "inspect_gone") {
        lane.lastSeq = Math.max(lane.lastSeq, event.seq);
        lane.phase = "exited";
      }
    }

    return finalizeStep(nextState, commands);
  }

  if (event.type === "fence_result") {
    const existing = state.lanes[event.laneIndex];
    if (!existing) return { state, commands: [] };
    if (event.watchGen !== undefined && event.watchGen !== existing.sessionGen) {
      return { state, commands: [] };
    }

    const nextState = cloneState(state);
    /** @type {Set<number>} */
    const cloned = new Set();
    /** @type {WaitCommand[]} */
    const commands = [];
    const lane = mutableLane(nextState, cloned, event.laneIndex);

    lane.fenceInFlight = false;
    if (lane.phase === "reached" || lane.phase === "unattached" || !event.ok) {
      return finalizeStep(nextState, commands);
    }

    lane.fenceLoaded = true;
    lane.fence = event.fence ?? null;

    if (lane.pendingObs.length > 0) {
      const queued = lane.pendingObs;
      lane.pendingObs = [];
      const replayCanStall = lane.phase === "watching";
      for (const pending of queued) {
        if (replayCanStall && lane.phase === "stalled") {
          lane.phase = "watching";
        }
        evaluateLoadedSeen(
          nextState,
          cloned,
          event.laneIndex,
          pending.seen,
          pending.wallNowMs,
          commands,
        );
        if (lane.phase === "reached") break;
      }
    }

    return finalizeStep(nextState, commands);
  }

  if (event.type === "lane_lookup") {
    const existing = state.lanes[event.laneIndex];
    if (!existing) return { state, commands: [] };

    const nextState = cloneState(state);
    /** @type {Set<number>} */
    const cloned = new Set();
    /** @type {WaitCommand[]} */
    const commands = [];
    const lane = mutableLane(nextState, cloned, event.laneIndex);

    if (event.seq === undefined || lane.lookupInFlightSeq === event.seq) {
      lane.lookupInFlightSeq = null;
    }
    if (
      lane.phase === "reached" ||
      !event.ok ||
      (event.seq !== undefined && event.seq < lane.lastNonNullSeq)
    ) {
      return finalizeStep(nextState, commands);
    }

    if (event.lane === null) {
      if (lane.inspectInFlightSeq === null) {
        const inspectSeq = nextState.nextSeq++;
        lane.inspectInFlightSeq = inspectSeq;
        commands.push({
          type: "inspect_path",
          laneIndex: event.laneIndex,
          seq: inspectSeq,
          reason: "missing_record",
        });
      }
      return finalizeStep(nextState, commands);
    }

    const fresh = event.lane;

    if (lane.phase === "unattached") {
      if (fresh.session === null) {
        lane.launch = fresh.launch ?? null;
        return finalizeStep(nextState, commands);
      }

      const runtimeChanged = fresh.host !== lane.host || fresh.mux !== lane.mux;
      const resetSeq = nextState.nextSeq++;
      lane.host = fresh.host;
      lane.mux = fresh.mux;
      lane.worktree = fresh.worktree;
      lane.session = fresh.session;
      lane.launch = fresh.launch ?? null;
      lane.sessionGen += 1;
      lane.watchGen += 1;
      lane.watchSeenNonNull = false;
      lane.lastSeq = resetSeq;
      lane.lastNonNullSeq = resetSeq;
      lane.seenAgent = false;
      lane.fenceLoaded = false;
      lane.fence = null;
      lane.pendingObs = [];
      lane.pollInFlightSeq = null;
      lane.confirmInFlightSeq = null;
      lane.inspectInFlightSeq = null;
      lane.phase = "watching";
      lane.fenceInFlight = true;
      lane.watchActive = true;
      const syncSeq = nextState.nextSeq++;
      lane.watchStartSeq = syncSeq;

      if (runtimeChanged) {
        commands.push({
          type: "adopt_runtime",
          laneIndex: event.laneIndex,
          host: fresh.host,
          mux: fresh.mux,
          lookupId: event.lookupId,
        });
      }
      commands.push({
        type: "start_watch",
        laneIndex: event.laneIndex,
        watchGen: lane.watchGen,
        syncSeq,
      });
      commands.push({ type: "read_fence", laneIndex: event.laneIndex, watchGen: lane.sessionGen });
      return finalizeStep(nextState, commands);
    }

    if (lane.phase === "watching" && event.reason === "unseen_null") {
      if (lane.seenAgent) {
        return finalizeStep(nextState, commands);
      }

      if (fresh.session === null) {
        const runtimeChanged = fresh.host !== lane.host || fresh.mux !== lane.mux;
        const resetSeq = nextState.nextSeq++;
        if (lane.watchActive) {
          lane.watchActive = false;
          lane.watchSeenNonNull = false;
          commands.push({ type: "stop_watch", laneIndex: event.laneIndex });
        }
        lane.host = fresh.host;
        lane.mux = fresh.mux;
        lane.worktree = fresh.worktree;
        lane.session = null;
        lane.launch = fresh.launch ?? null;
        lane.sessionGen += 1;
        lane.watchGen += 1;
        lane.lastSeq = resetSeq;
        lane.lastNonNullSeq = resetSeq;
        lane.fenceLoaded = false;
        lane.fence = null;
        lane.fenceInFlight = false;
        lane.pendingObs = [];
        lane.pollInFlightSeq = null;
        lane.confirmInFlightSeq = null;
        lane.inspectInFlightSeq = null;
        lane.phase = "unattached";
        if (runtimeChanged) {
          commands.push({
            type: "adopt_runtime",
            laneIndex: event.laneIndex,
            host: fresh.host,
            mux: fresh.mux,
            lookupId: event.lookupId,
          });
        }
        return finalizeStep(nextState, commands);
      }

      if (
        fresh.session !== lane.session ||
        fresh.mux !== lane.mux ||
        fresh.host !== lane.host
      ) {
        const runtimeChanged = fresh.host !== lane.host || fresh.mux !== lane.mux;
        const resetSeq = nextState.nextSeq++;
        if (lane.watchActive) {
          lane.watchActive = false;
          lane.watchSeenNonNull = false;
          commands.push({ type: "stop_watch", laneIndex: event.laneIndex });
        }
        lane.host = fresh.host;
        lane.mux = fresh.mux;
        lane.worktree = fresh.worktree;
        lane.session = fresh.session;
        lane.launch = fresh.launch ?? null;
        lane.sessionGen += 1;
        lane.watchGen += 1;
        lane.watchSeenNonNull = false;
        lane.lastSeq = resetSeq;
        lane.lastNonNullSeq = resetSeq;
        lane.seenAgent = false;
        lane.fenceLoaded = false;
        lane.fence = null;
        lane.pendingObs = [];
        lane.pollInFlightSeq = null;
        lane.confirmInFlightSeq = null;
        lane.inspectInFlightSeq = null;
        lane.phase = "watching";
        lane.fenceInFlight = true;
        lane.watchActive = true;
        const syncSeq = nextState.nextSeq++;
        lane.watchStartSeq = syncSeq;

        if (runtimeChanged) {
          commands.push({
            type: "adopt_runtime",
            laneIndex: event.laneIndex,
            host: fresh.host,
            mux: fresh.mux,
            lookupId: event.lookupId,
          });
        }
        commands.push({
          type: "start_watch",
          laneIndex: event.laneIndex,
          watchGen: lane.watchGen,
          syncSeq,
        });
        commands.push({ type: "read_fence", laneIndex: event.laneIndex, watchGen: lane.sessionGen });
      }
    }

    return finalizeStep(nextState, commands);
  }

  return { state, commands: [] };
}

/**
 * @param {Context} context
 * @returns {WaitClock}
 */
function createDefaultClock(context) {
  return {
    nowMs: () => performance.now(),
    wallNowMs: () => context.now().getTime(),
    setTimer(delayMs, fn) {
      const clampedDelay = Math.max(0, delayMs);
      const target = performance.now() + clampedDelay;
      let cancelled = false;
      /** @type {ReturnType<typeof setTimeout> | null} */
      let timer = null;

      const onTick = () => {
        if (cancelled) return;
        const remaining = target - performance.now();
        if (remaining <= 0) {
          timer = null;
          fn();
          return;
        }
        const chunk = Math.min(MAX_TIMEOUT_MS, Math.max(1, Math.ceil(remaining)));
        timer = setTimeout(onTick, chunk);
      };

      const initialRemaining = clampedDelay === 0 ? 0 : target - performance.now();
      const initialDelay =
        initialRemaining <= 0 ? 0 : Math.min(MAX_TIMEOUT_MS, Math.max(1, Math.ceil(initialRemaining)));
      timer = setTimeout(onTick, initialDelay);

      return () => {
        cancelled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
      };
    },
  };
}

/**
 * Imperative single-queue driver for `lane wait`.
 *
 * @param {Context} context
 * @param {Record<string, unknown>} args
 * @param {{ clock?: WaitClock }} [opts]
 * @returns {Promise<number>}
 */
export async function runWait(context, args, opts = {}) {
  const rawFlags = /** @type {Record<string, unknown>} */ (args.flags ?? {});
  const rawPos = /** @type {Record<string, unknown>} */ (args.positionals ?? {});

  const timeoutMs = parseTimeoutSeconds(rawFlags.timeout);
  const any = Boolean(rawFlags.any);

  const statusStr = rawFlags.status === undefined ? "done" : String(rawFlags.status);
  if (!VALID_STATUSES.has(statusStr)) {
    context.stderr.write(`Error: Invalid status '${statusStr}'. Must be: working, waiting, done\n`);
    return 1;
  }
  const targetStatus = /** @type {TargetStatus} */ (statusStr);
  const names = dedupeNames(/** @type {string[]} */ (rawPos.worktrees ?? []));

  const clock = opts.clock ?? createDefaultClock(context);
  const startWallMs = clock.wallNowMs();

  let deadlineFired = false;
  let queueStarted = false;
  /** @type {(() => void) | null} */
  let cancelDeadline = null;
  /** @type {(() => void) | null} */
  let resolveDeadline = null;
  /** @type {Promise<"deadline">} */
  const deadlinePromise = new Promise((resolve) => {
    resolveDeadline = () => resolve("deadline");
  });

  /** @type {(event: WaitEvent) => void} */
  let enqueue = () => {};

  if (timeoutMs !== undefined) {
    const budgetMs = timeoutMs === 0 ? ROUND_READ_BUDGET_MS : timeoutMs;
    cancelDeadline = clock.setTimer(budgetMs, () => {
      cancelDeadline = null;
      deadlineFired = true;
      resolveDeadline?.();
      if (queueStarted) {
        enqueue({
          type: "deadline",
          monoNowMs: clock.nowMs(),
          wallNowMs: clock.wallNowMs(),
        });
      }
    });
  }

  const clearDeadlineTimer = () => {
    if (cancelDeadline !== null) {
      cancelDeadline();
      cancelDeadline = null;
    }
  };

  /** @type {Array<{ name: string, lane: Lane }>} */
  let resolvedLanes;
  /** @type {Array<{ io: Io, driver: LaneDriver, watchAc: AbortController | null }>} */
  let runtimes;
  try {
    const setupLoad = (async () => {
      /** @type {Array<{ name: string, lane: Lane }>} */
      const lanesOut = [];
      for (const name of names) {
        const lane = await findLane(context, name);
        lanesOut.push({ name, lane });
      }
      const runtimesOut = await Promise.all(
        lanesOut.map(async ({ lane }) => {
          const io = await context.ioFor(lane.host, lane.mux);
          const driver = await context.driverFor(lane.mux);
          return { io, driver, watchAc: /** @type {AbortController | null} */ (null) };
        }),
      );
      return { lanesOut, runtimesOut };
    })();
    setupLoad.catch(() => {});

    if (timeoutMs !== undefined) {
      const raced = await Promise.race([
        setupLoad.then((value) => ({ kind: /** @type {const} */ ("ok"), value })),
        deadlinePromise.then(() => ({ kind: /** @type {const} */ ("deadline") })),
      ]);
      if (raced.kind === "deadline" || deadlineFired) {
        clearDeadlineTimer();
        context.stderr.write(`Timeout waiting for: ${names.join(", ")}\n`);
        return 1;
      }
      resolvedLanes = raced.value.lanesOut;
      runtimes = raced.value.runtimesOut;
    } else {
      const loaded = await setupLoad;
      resolvedLanes = loaded.lanesOut;
      runtimes = loaded.runtimesOut;
    }
  } catch (err) {
    clearDeadlineTimer();
    const msg = err instanceof Error ? err.message : String(err);
    context.stderr.write(`Error: ${msg}\n`);
    return 1;
  }

  let state = createInitialState({
    targetStatus,
    any,
    timeoutMs,
    pollIntervalMs: POLL_INTERVAL_MS.wait,
    startWallMs,
    lanes: resolvedLanes.map(({ name, lane }) => ({
      name,
      host: lane.host,
      mux: lane.mux,
      worktree: lane.worktree,
      session: lane.session,
      launch: lane.launch,
    })),
  });

  /** @type {WaitEvent[]} */
  const queue = [];
  let draining = false;
  let done = false;
  let nextLookupId = 1;
  /** @type {Map<number, { driver: LaneDriver, io: Io }>} */
  const pendingAdopted = new Map();
  /** @type {(() => void) | null} */
  let cancelPacing = null;
  let nextTickTargetMs = clock.nowMs() + state.pollIntervalMs;
  let lastPollInvokeMono = -Infinity;

  /** @type {(code: number) => void} */
  let resolveExit = () => {};
  /** @type {Promise<number>} */
  const exitPromise = new Promise((resolve) => {
    resolveExit = resolve;
  });

  const stopWatchForLane = (laneIndex) => {
    const rt = runtimes[laneIndex];
    if (rt && rt.watchAc !== null) {
      rt.watchAc.abort();
      rt.watchAc = null;
    }
  };

  const cleanup = () => {
    done = true;
    queue.length = 0;
    clearDeadlineTimer();
    if (cancelPacing !== null) {
      cancelPacing();
      cancelPacing = null;
    }
    for (let i = 0; i < runtimes.length; i++) {
      stopWatchForLane(i);
    }
    pendingAdopted.clear();
  };

  const scheduleNextTick = () => {
    if (done || timeoutMs === 0) return;
    if (cancelPacing !== null) {
      cancelPacing();
      cancelPacing = null;
    }
    const delay = Math.max(0, nextTickTargetMs - clock.nowMs());
    let fired = false;
    /** @type {(() => void) | null} */
    let cancel = null;
    cancel = clock.setTimer(delay, () => {
      fired = true;
      if (cancel !== null && cancelPacing === cancel) {
        cancelPacing = null;
      }
      if (done) return;
      const now = clock.nowMs();
      if (now < nextTickTargetMs) {
        scheduleNextTick();
        return;
      }
      enqueue({
        type: "tick",
        monoNowMs: now,
        wallNowMs: clock.wallNowMs(),
      });
      if (!done) {
        const anchor = Math.max(now, lastPollInvokeMono);
        nextTickTargetMs = anchor + state.pollIntervalMs;
        scheduleNextTick();
      }
    });
    if (!done && !fired) {
      cancelPacing = cancel;
    } else {
      cancel();
    }
  };

  /** @param {WaitCommand} cmd */
  const executeCommand = (cmd) => {
    if (done) return;

    if (cmd.type === "print") {
      context.stderr.write(cmd.text);
      return;
    }

    if (cmd.type === "exit") {
      cleanup();
      resolveExit(cmd.code);
      return;
    }

    if (cmd.type === "stop_watch") {
      stopWatchForLane(cmd.laneIndex);
      return;
    }

    if (cmd.type === "adopt_runtime") {
      if (cmd.lookupId !== undefined) {
        const adopted = pendingAdopted.get(cmd.lookupId);
        pendingAdopted.delete(cmd.lookupId);
        if (adopted) {
          runtimes[cmd.laneIndex].driver = adopted.driver;
          runtimes[cmd.laneIndex].io = adopted.io;
        }
      }
      return;
    }

    if (cmd.type === "start_watch") {
      const rt = runtimes[cmd.laneIndex];
      const lane = state.lanes[cmd.laneIndex];
      stopWatchForLane(cmd.laneIndex);
      if (lane.session === null || typeof rt.driver.watch !== "function") return;

      const ac = new AbortController();
      rt.watchAc = ac;
      const { laneIndex, watchGen, syncSeq } = cmd;
      let inSubscribe = true;

      /** @param {AgentObservation | null} seen */
      const onWatchChange = (seen) => {
        if (done || ac.signal.aborted) return;
        enqueue({
          type: "watch",
          laneIndex,
          watchGen,
          ...(inSubscribe && syncSeq !== undefined ? { seq: syncSeq } : {}),
          seen,
          wallNowMs: clock.wallNowMs(),
        });
      };

      const onWatchEnded = () => {
        if (done || ac.signal.aborted) return;
        enqueue({ type: "watch_ended", laneIndex, watchGen });
      };

      try {
        const watchPromise = rt.driver.watch(lane.session, onWatchChange, ac.signal);
        if (watchPromise && typeof watchPromise.then === "function") {
          watchPromise.then(onWatchEnded, onWatchEnded);
        }
      } catch {
        onWatchEnded();
      } finally {
        inSubscribe = false;
      }
      return;
    }

    if (cmd.type === "read_fence") {
      const rt = runtimes[cmd.laneIndex];
      const lane = state.lanes[cmd.laneIndex];
      const { laneIndex, watchGen } = cmd;
      readSent(rt.io, lane.worktree).then(
        (fence) => {
          enqueue({
            type: "fence_result",
            laneIndex,
            watchGen,
            ok: true,
            fence,
            wallNowMs: clock.wallNowMs(),
          });
        },
        () => {
          enqueue({
            type: "fence_result",
            laneIndex,
            watchGen,
            ok: false,
            wallNowMs: clock.wallNowMs(),
          });
        },
      );
      return;
    }

    if (cmd.type === "inspect_path") {
      const rt = runtimes[cmd.laneIndex];
      const lane = state.lanes[cmd.laneIndex];
      const { laneIndex, seq, reason } = cmd;
      inspectPath(rt.io, lane.worktree).then(
        (pathKind) => {
          enqueue({
            type: "inspect_result",
            laneIndex,
            seq,
            reason,
            ok: true,
            result: pathKind === "missing" ? "missing" : "exists",
            wallNowMs: clock.wallNowMs(),
          });
        },
        () => {
          enqueue({
            type: "inspect_result",
            laneIndex,
            seq,
            reason,
            ok: false,
            wallNowMs: clock.wallNowMs(),
          });
        },
      );
      return;
    }

    if (cmd.type === "lookup_lane") {
      const rt = runtimes[cmd.laneIndex];
      const lane = state.lanes[cmd.laneIndex];
      const { laneIndex, seq, reason } = cmd;
      const curHost = lane.host;
      const curMux = lane.mux;
      const curIo = rt.io;
      const curDriver = rt.driver;

      (async () => {
        try {
          const fresh = await readLane(curIo, lane.worktree);
          if (done) return;
          if (fresh === null) {
            enqueue({
              type: "lane_lookup",
              laneIndex,
              seq,
              reason,
              ok: true,
              lane: null,
              wallNowMs: clock.wallNowMs(),
            });
            return;
          }

          let nextDriver = curDriver;
          let nextIo = curIo;
          /** @type {number | undefined} */
          let lookupId;
          if (fresh.mux !== curMux || fresh.host !== curHost) {
            if (fresh.mux !== curMux) {
              nextDriver = await context.driverFor(fresh.mux);
              if (done) return;
            }
            nextIo = await context.ioFor(fresh.host, fresh.mux);
            if (done) return;
            lookupId = nextLookupId++;
            pendingAdopted.set(lookupId, { driver: nextDriver, io: nextIo });
          }

          enqueue({
            type: "lane_lookup",
            laneIndex,
            seq,
            reason,
            ok: true,
            lane: fresh,
            lookupId,
            wallNowMs: clock.wallNowMs(),
          });
        } catch {
          enqueue({
            type: "lane_lookup",
            laneIndex,
            seq,
            reason,
            ok: false,
            wallNowMs: clock.wallNowMs(),
          });
        }
      })();
      return;
    }

    if (cmd.type === "confirm_status") {
      const rt = runtimes[cmd.laneIndex];
      const lane = state.lanes[cmd.laneIndex];
      const { laneIndex, seq } = cmd;
      if (lane.session === null) {
        enqueue({
          type: "confirm_result",
          laneIndex,
          seq,
          ok: false,
          wallNowMs: clock.wallNowMs(),
        });
        return;
      }
      if (typeof rt.driver.status === "function") {
        /** @type {Promise<AgentObservation | null>} */
        let statusPromise;
        try {
          statusPromise = Promise.resolve(rt.driver.status(lane.session));
        } catch (err) {
          statusPromise = Promise.reject(err);
        }
        statusPromise.then(
          (seen) => {
            enqueue({
              type: "confirm_result",
              laneIndex,
              seq,
              ok: true,
              seen,
              wallNowMs: clock.wallNowMs(),
            });
          },
          () => {
            enqueue({
              type: "confirm_result",
              laneIndex,
              seq,
              ok: false,
              wallNowMs: clock.wallNowMs(),
            });
          },
        );
        return;
      }
      if (typeof rt.driver.statusMany === "function") {
        const session = lane.session;
        /** @type {Promise<Map<string, AgentObservation | null> | Record<string, AgentObservation | null>>} */
        let batchPromise;
        try {
          batchPromise = Promise.resolve(rt.driver.statusMany([session]));
        } catch (err) {
          batchPromise = Promise.reject(err);
        }
        batchPromise.then(
          (batchRes) => {
            if (!isValidBatchResult(batchRes) || !hasBatchKey(batchRes, session)) {
              enqueue({
                type: "confirm_result",
                laneIndex,
                seq,
                ok: false,
                wallNowMs: clock.wallNowMs(),
              });
              return;
            }
            try {
              const seen = readBatchObservation(batchRes, session);
              enqueue({
                type: "confirm_result",
                laneIndex,
                seq,
                ok: true,
                seen,
                wallNowMs: clock.wallNowMs(),
              });
            } catch {
              enqueue({
                type: "confirm_result",
                laneIndex,
                seq,
                ok: false,
                wallNowMs: clock.wallNowMs(),
              });
            }
          },
          () => {
            enqueue({
              type: "confirm_result",
              laneIndex,
              seq,
              ok: false,
              wallNowMs: clock.wallNowMs(),
            });
          },
        );
        return;
      }
      enqueue({
        type: "confirm_result",
        laneIndex,
        seq,
        ok: false,
        wallNowMs: clock.wallNowMs(),
      });
      return;
    }

    if (cmd.type === "poll_lanes_fallback") {
      for (const item of cmd.lanes) {
        if (done) return;
        const lane = state.lanes[item.laneIndex];
        const driver = runtimes[item.laneIndex].driver;
        if (lane.session === null || typeof driver.status !== "function") {
          enqueue({
            type: "status_result",
            laneIndex: item.laneIndex,
            seq: item.seq,
            ok: false,
            wallNowMs: clock.wallNowMs(),
          });
          continue;
        }
        /** @type {Promise<AgentObservation | null>} */
        let statusPromise;
        try {
          statusPromise = Promise.resolve(driver.status(lane.session));
        } catch (err) {
          statusPromise = Promise.reject(err);
        }
        statusPromise.then(
          (seen) => {
            enqueue({
              type: "status_result",
              laneIndex: item.laneIndex,
              seq: item.seq,
              ok: true,
              seen,
              wallNowMs: clock.wallNowMs(),
            });
          },
          () => {
            enqueue({
              type: "status_result",
              laneIndex: item.laneIndex,
              seq: item.seq,
              ok: false,
              wallNowMs: clock.wallNowMs(),
            });
          },
        );
      }
      return;
    }

    if (cmd.type === "start_poll_round") {
      /** @type {Map<LaneDriver, Map<string, Array<{ laneIndex: number, seq: number, session: string, sessionGen: number }>>>} */
      const byDriverHost = new Map();
      for (const item of cmd.lanes) {
        const lane = state.lanes[item.laneIndex];
        if (lane.session === null) continue;
        const driver = runtimes[item.laneIndex].driver;
        let byHost = byDriverHost.get(driver);
        if (!byHost) {
          byHost = new Map();
          byDriverHost.set(driver, byHost);
        }
        let group = byHost.get(lane.host);
        if (!group) {
          group = [];
          byHost.set(lane.host, group);
        }
        group.push({
          laneIndex: item.laneIndex,
          seq: item.seq,
          session: lane.session,
          sessionGen: lane.sessionGen,
        });
      }

      /**
       * @param {LaneDriver} driver
       * @param {Array<{ laneIndex: number, seq: number, session: string, sessionGen: number }>} group
       */
      const pollPerLane = (driver, group) => {
        if (done) return;
        if (typeof driver.status !== "function") {
          enqueue({
            type: "status_batch",
            items: group.map((g) => ({ laneIndex: g.laneIndex, seq: g.seq, ok: false })),
            wallNowMs: clock.wallNowMs(),
          });
          return;
        }
        for (const item of group) {
          /** @type {Promise<AgentObservation | null>} */
          let statusPromise;
          try {
            statusPromise = Promise.resolve(driver.status(item.session));
          } catch (err) {
            statusPromise = Promise.reject(err);
          }
          statusPromise.then(
            (seen) => {
              enqueue({
                type: "status_result",
                laneIndex: item.laneIndex,
                seq: item.seq,
                ok: true,
                seen,
                wallNowMs: clock.wallNowMs(),
              });
            },
            () => {
              enqueue({
                type: "status_result",
                laneIndex: item.laneIndex,
                seq: item.seq,
                ok: false,
                wallNowMs: clock.wallNowMs(),
              });
            },
          );
        }
      };

      /**
       * @param {Array<{ laneIndex: number, seq: number, session: string, sessionGen: number }>} items
       */
      const enqueueBatchFallback = (items) => {
        if (done || items.length === 0) return;
        enqueue({
          type: "status_batch_fallback",
          items: items.map((g) => ({
            laneIndex: g.laneIndex,
            seq: g.seq,
            sessionGen: g.sessionGen,
          })),
          wallNowMs: clock.wallNowMs(),
        });
      };

      lastPollInvokeMono = clock.nowMs();
      for (const [driver, byHost] of byDriverHost.entries()) {
        for (const group of byHost.values()) {
          if (typeof driver.statusMany === "function") {
            const sessions = [...new Set(group.map((g) => g.session))];
            /** @type {Promise<Map<string, AgentObservation | null> | Record<string, AgentObservation | null>>} */
            let batchPromise;
            try {
              batchPromise = Promise.resolve(driver.statusMany(sessions));
            } catch (err) {
              batchPromise = Promise.reject(err);
            }
            batchPromise.then(
              (batchRes) => {
                if (!isValidBatchResult(batchRes)) {
                  enqueueBatchFallback(group);
                  return;
                }
                /** @type {Array<{ laneIndex: number, seq: number, ok: boolean, seen: AgentObservation | null }>} */
                const presentItems = [];
                /** @type {Array<{ laneIndex: number, seq: number, session: string, sessionGen: number }>} */
                const missingItems = [];
                for (const g of group) {
                  try {
                    if (!hasBatchKey(batchRes, g.session)) {
                      missingItems.push(g);
                      continue;
                    }
                    presentItems.push({
                      laneIndex: g.laneIndex,
                      seq: g.seq,
                      ok: true,
                      seen: readBatchObservation(batchRes, g.session),
                    });
                  } catch {
                    missingItems.push(g);
                  }
                }
                if (presentItems.length > 0) {
                  enqueue({
                    type: "status_batch",
                    items: presentItems,
                    ...(missingItems.length > 0
                      ? {
                          fallbackItems: missingItems.map((g) => ({
                            laneIndex: g.laneIndex,
                            seq: g.seq,
                            sessionGen: g.sessionGen,
                          })),
                        }
                      : {}),
                    wallNowMs: clock.wallNowMs(),
                  });
                } else if (missingItems.length > 0) {
                  enqueueBatchFallback(missingItems);
                }
              },
              () => {
                enqueueBatchFallback(group);
              },
            );
          } else {
            pollPerLane(driver, group);
          }
        }
      }
      lastPollInvokeMono = clock.nowMs();
    }
  };

  const drain = () => {
    draining = true;
    try {
      while (!done && queue.length > 0) {
        const event = /** @type {WaitEvent} */ (queue.shift());
        const res = step(state, event);
        state = res.state;
        for (const cmd of res.commands) {
          if (done) break;
          executeCommand(cmd);
        }
        if (event.type === "lane_lookup" && event.lookupId !== undefined) {
          pendingAdopted.delete(event.lookupId);
        }
      }
    } finally {
      draining = false;
    }
  };

  enqueue = (event) => {
    if (done) return;
    queue.push(event);
    if (!draining) {
      drain();
    }
  };

  queueStarted = true;
  if (deadlineFired) {
    enqueue({
      type: "deadline",
      monoNowMs: clock.nowMs(),
      wallNowMs: clock.wallNowMs(),
    });
  } else {
    const tick0Mono = clock.nowMs();
    enqueue({
      type: "tick",
      monoNowMs: tick0Mono,
      wallNowMs: clock.wallNowMs(),
    });
    if (!done) {
      const anchor = Math.max(tick0Mono, lastPollInvokeMono);
      nextTickTargetMs = anchor + state.pollIntervalMs;
      scheduleNextTick();
    }
  }

  return exitPromise;
}

/** @type {import("../types.mjs").Command} */
export const command = {
  name: "wait",
  aliases: [],
  summary: "Wait for agents to reach a target status",
  flags: [
    {
      long: "status",
      value: "STATUS",
      summary: "Target status to wait for (working, waiting, done; default: done)",
    },
    {
      long: "timeout",
      value: "TIMEOUT",
      summary: "Maximum time to wait in seconds",
    },
    {
      long: "any",
      summary: "Return as soon as any lane reaches the target status",
    },
  ],
  positionals: [{ name: "worktrees", required: true, variadic: true }],
  subcommands: [],
  async run(context, args) {
    const clock = /** @type {WaitClock | undefined} */ (
      /** @type {Record<symbol, unknown>} */ (/** @type {unknown} */ (context))[WAIT_CLOCK]
    );
    return runWait(context, args, { clock });
  },
};
