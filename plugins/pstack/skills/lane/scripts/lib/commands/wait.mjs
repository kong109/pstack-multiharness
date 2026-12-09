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
 * @typedef {"pending_fence" | "unattached" | "attached" | "inspect_gone" | "reached"} WaitPhase
 * @typedef {{
 *   name: string,
 *   lane: Lane,
 *   io: Io,
 *   driver: LaneDriver,
 *   phase: WaitPhase,
 *   fence: SentTurn | null,
 *   seenAgent: boolean,
 *   watchAc: AbortController | null,
 *   watchSeq: number,
 *   watchTime: number | null,
 *   watchStalled: boolean,
 *   watchExited: boolean,
 * }} WaitEntry
 */

/** @type {ReadonlySet<string>} */
const VALID_STATUSES = new Set(["working", "waiting", "done"]);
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
 * @param {WaitEntry} entry
 * @returns {"merged" | "removed"}
 */
function removalLabel(entry) {
  return entry.lane.host === "local" ? "merged" : "removed";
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
 * @param {AgentObservation | null} read
 * @param {number | null} watchTime
 * @returns {boolean}
 */
function readIsNewer(read, watchTime) {
  const readTime = parseTimestampMs(read?.now);
  return readTime !== null && watchTime !== null && readTime > watchTime;
}

/**
 * @param {number} deadlineMs
 * @param {() => void} onTimeout
 * @returns {() => void}
 */
function armDeadlineTimer(deadlineMs, onTimeout) {
  const delay = () => Math.min(MAX_TIMEOUT_MS, Math.max(1, Math.ceil(deadlineMs - performance.now())));
  const check = () => {
    if (performance.now() >= deadlineMs) onTimeout();
    else timer = setTimeout(check, delay());
  };
  let timer = setTimeout(check, delay());
  return () => clearTimeout(timer);
}

/**
 * @param {Map<string, AgentObservation | null> | Record<string, AgentObservation | null>} batch
 * @param {string} session
 * @returns {AgentObservation | null}
 */
function readBatchObservation(batch, session) {
  if (batch instanceof Map) {
    return batch.has(session) ? (batch.get(session) ?? null) : null;
  }
  return Object.hasOwn(batch, session) ? (batch[session] ?? null) : null;
}

/**
 * @template T
 * @param {Promise<T>} promise
 * @param {AbortSignal} signal
 * @returns {Promise<{ ok: true, value: T } | { ok: false, aborted: boolean }>}
 */
function raceWithSignal(promise, signal) {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.resolve({ ok: false, aborted: true });
  }
  return new Promise((resolve) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, aborted: true });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve({ ok: true, value });
      },
      () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve({ ok: false, aborted: false });
      },
    );
  });
}

/**
 * @param {WaitEntry} entry
 */
function stopWatch(entry) {
  if (entry.watchAc !== null) {
    entry.watchAc.abort();
    entry.watchAc = null;
  }
}

/**
 * @param {Context} context
 * @param {WaitEntry} entry
 * @param {Lane} fresh
 * @param {AbortSignal} signal
 * @returns {Promise<boolean>}
 */
async function adoptLane(context, entry, fresh, signal) {
  let nextDriver = entry.driver;
  let nextIo = entry.io;

  if (fresh.mux !== entry.lane.mux) {
    const driverRes = await raceWithSignal(context.driverFor(fresh.mux), signal);
    if (!driverRes.ok) return false;
    nextDriver = driverRes.value;
  }
  if (fresh.mux !== entry.lane.mux || fresh.host !== entry.lane.host) {
    const ioRes = await raceWithSignal(context.ioFor(fresh.host, fresh.mux), signal);
    if (!ioRes.ok) return false;
    nextIo = ioRes.value;
  }

  stopWatch(entry);
  entry.lane = fresh;
  entry.driver = nextDriver;
  entry.io = nextIo;
  return true;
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

    /** @type {WaitEntry[]} */
    const entries = [];

    for (const name of names) {
      try {
        const lane = await findLane(context, name);
        const io = await context.ioFor(lane.host, lane.mux);
        const driver = await context.driverFor(lane.mux);
        entries.push({
          name,
          lane,
          io,
          driver,
          phase: lane.session === null ? "unattached" : "pending_fence",
          fence: null,
          seenAgent: false,
          watchAc: null,
          watchSeq: 0,
          watchTime: null,
          watchStalled: false,
          watchExited: false,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        context.stderr.write(`Error: ${msg}\n`);
        return 1;
      }
    }

    const startTimeMs = context.now().getTime();
    const startPerfMs = performance.now();
    const elapsedMs = () => Math.max(0, context.now().getTime() - startTimeMs);
    const deadlinePerfMs =
      timeoutMs === undefined
        ? Infinity
        : startPerfMs + (timeoutMs === 0 ? ROUND_READ_BUDGET_MS : timeoutMs);

    const deadlineAc = new AbortController();
    const runAc = new AbortController();
    let finished = false;
    let inPollRound = false;
    let pendingWatchInspects = 0;
    let lastPollStartPerfMs = -Infinity;
    /** @type {(() => void) | null} */
    let cancelDeadline = null;
    /** @type {(() => void) | null} */
    let wakeSleep = null;

    if (timeoutMs !== undefined) {
      cancelDeadline = armDeadlineTimer(deadlinePerfMs, () => {
        cancelDeadline = null;
        deadlineAc.abort();
        runAc.abort();
        wakeSleep?.();
      });
    }

    const isTimedOut = () =>
      timeoutMs !== undefined &&
      timeoutMs > 0 &&
      (deadlineAc.signal.aborted || performance.now() >= deadlinePerfMs);

    const isDone = () =>
      any
        ? entries.some((e) => e.phase === "reached")
        : entries.every((e) => e.phase === "reached");

    const hasImmediateWatchFailure = () =>
      !inPollRound &&
      pendingWatchInspects === 0 &&
      entries.some((e) => e.phase !== "reached" && (e.watchExited || e.watchStalled));

    const cleanup = () => {
      finished = true;
      runAc.abort();
      if (cancelDeadline !== null) {
        cancelDeadline();
        cancelDeadline = null;
      }
      for (const entry of entries) {
        stopWatch(entry);
      }
    };

    /**
     * @param {WaitEntry} entry
     * @param {string} label
     */
    const markReached = (entry, label) => {
      if (finished || entry.phase === "reached") return;
      if (any && isDone()) return;
      entry.phase = "reached";
      entry.watchStalled = false;
      entry.watchExited = false;
      stopWatch(entry);
      context.stderr.write(`${entry.name}: ${label} (${formatElapsed(elapsedMs(), "precise")})\n`);
      if (isDone()) {
        runAc.abort();
        wakeSleep?.();
      }
    };

    /**
     * @param {WaitEntry} entry
     * @param {AgentObservation} seen
     * @param {Date} evalNow
     * @returns {"reached" | "stalled" | null}
     */
    const evaluateSeen = (entry, seen, evalNow) => {
      if (finished || entry.phase === "reached") return null;
      entry.seenAgent = true;
      const effectiveFence =
        entry.fence !== null && fenceLapsed(entry.fence, evalNow) ? null : entry.fence;
      const mapped = laneStatus(seen, null, evalNow);
      if (mapped !== null && fenceAdmits(effectiveFence, seen)) {
        if (mapped === targetStatus) {
          markReached(entry, mapped);
          return "reached";
        }
        return null;
      }
      if (laneStatus(seen, entry.lane.launch, evalNow) === "stalled") {
        return "stalled";
      }
      return null;
    };

    /**
     * @param {WaitEntry} entry
     */
    const startWatch = (entry) => {
      stopWatch(entry);
      if (finished || entry.phase !== "attached" || entry.lane.session === null) return;
      if (typeof entry.driver.watch !== "function") return;

      const ac = new AbortController();
      entry.watchAc = ac;
      const session = entry.lane.session;

      /** @param {AgentObservation | null} seen */
      const onWatchChange = (seen) => {
        if (finished || ac.signal.aborted || entry.phase !== "attached") return;
        entry.watchSeq++;
        entry.watchTime = parseTimestampMs(seen?.now);
        if (isTimedOut()) {
          wakeSleep?.();
          return;
        }
        if (seen === null) {
          stopWatch(entry);
          if (entry.seenAgent) {
            entry.phase = "inspect_gone";
            pendingWatchInspects++;
            void raceWithSignal(inspectPath(entry.io, entry.lane.worktree), runAc.signal).then(
              (pathRes) => {
                pendingWatchInspects--;
                if (finished || entry.phase === "reached") return;
                if (!pathRes.ok || isTimedOut()) {
                  if (hasImmediateWatchFailure()) wakeSleep?.();
                  return;
                }
                if (entry.phase !== "inspect_gone") return;
                if (pathRes.value === "missing") {
                  markReached(entry, removalLabel(entry));
                } else {
                  entry.watchExited = true;
                  if (hasImmediateWatchFailure()) wakeSleep?.();
                }
              },
            );
          }
          return;
        }
        entry.watchStalled = false;
        entry.watchExited = false;
        const res = evaluateSeen(entry, seen, context.now());
        if (res === "stalled") {
          entry.watchStalled = true;
          if (hasImmediateWatchFailure()) wakeSleep?.();
        }
      };

      try {
        const watchPromise = entry.driver.watch(session, onWatchChange, ac.signal);
        if (watchPromise && typeof watchPromise.catch === "function") {
          watchPromise.catch(() => {});
        }
      } catch {}
    };

    /**
     * @param {WaitEntry} entry
     * @returns {Promise<void>}
     */
    const resolveUnattached = async (entry) => {
      if (finished || entry.phase !== "unattached") return;
      const readRes = await raceWithSignal(readLane(entry.io, entry.lane.worktree), runAc.signal);
      if (finished || entry.phase !== "unattached" || !readRes.ok) return;
      const fresh = readRes.value;
      if (fresh === null) {
        const pathRes = await raceWithSignal(
          inspectPath(entry.io, entry.lane.worktree),
          runAc.signal,
        );
        if (finished || entry.phase !== "unattached") return;
        if (pathRes.ok && pathRes.value === "missing" && !isTimedOut()) {
          markReached(entry, removalLabel(entry));
        }
        return;
      }
      if (fresh.session === null) {
        entry.lane = fresh;
        return;
      }
      const adopted = await adoptLane(context, entry, fresh, runAc.signal);
      if (finished || !adopted || entry.phase !== "unattached") return;
      entry.phase = "pending_fence";
    };

    /**
     * @param {WaitEntry} entry
     * @returns {Promise<void>}
     */
    const loadFence = async (entry) => {
      if (finished || entry.phase !== "pending_fence") return;
      const sentRes = await raceWithSignal(readSent(entry.io, entry.lane.worktree), runAc.signal);
      if (finished || entry.phase !== "pending_fence" || !sentRes.ok) return;
      entry.fence = sentRes.value;
      entry.phase = "attached";
      startWatch(entry);
    };

    /**
     * @param {WaitEntry} entry
     * @param {WaitEntry[]} exitedCandidates
     * @returns {Promise<void>}
     */
    const inspectGoneEntry = async (entry, exitedCandidates) => {
      if (finished || entry.phase === "reached") return;
      const pathRes = await raceWithSignal(
        inspectPath(entry.io, entry.lane.worktree),
        runAc.signal,
      );
      if (finished || entry.phase === "reached") return;
      if (!pathRes.ok) {
        entry.phase = "inspect_gone";
        return;
      }
      if (isTimedOut()) return;
      if (pathRes.value === "missing") {
        markReached(entry, removalLabel(entry));
      } else {
        exitedCandidates.push(entry);
      }
    };

    /**
     * @param {WaitEntry} entry
     * @returns {Promise<void>}
     */
    const inspectUnseenNull = async (entry) => {
      if (finished || entry.phase === "reached") return;
      const readRes = await raceWithSignal(readLane(entry.io, entry.lane.worktree), runAc.signal);
      if (finished || entry.phase === "reached" || !readRes.ok) return;
      const fresh = readRes.value;
      if (fresh === null) {
        const pathRes = await raceWithSignal(
          inspectPath(entry.io, entry.lane.worktree),
          runAc.signal,
        );
        if (finished || entry.phase === "reached") return;
        if (pathRes.ok && pathRes.value === "missing" && !isTimedOut()) {
          markReached(entry, removalLabel(entry));
        }
        return;
      }
      if (fresh.session === null) {
        const adopted = await adoptLane(context, entry, fresh, runAc.signal);
        if (finished || !adopted || entry.phase === "reached") return;
        entry.phase = "unattached";
        entry.fence = null;
        return;
      }
      if (fresh.session !== entry.lane.session || fresh.mux !== entry.lane.mux) {
        const adopted = await adoptLane(context, entry, fresh, runAc.signal);
        if (finished || !adopted || entry.phase === "reached") return;
        entry.phase = "pending_fence";
        entry.fence = null;
        await loadFence(entry);
      }
    };

    /**
     * @param {WaitEntry} entry
     * @param {number} seqBefore
     * @param {{ unobserved: true } | { unobserved: false, seen: AgentObservation | null }} result
     * @returns {boolean}
     */
    const isFreshPollResult = (entry, seqBefore, result) => {
      if (entry.watchSeq === seqBefore) return true;
      if (result.unobserved || result.seen === null) return false;
      return readIsNewer(result.seen, entry.watchTime);
    };

    /** @returns {number | null} */
    const settleTerminalWatchFailure = () => {
      if (isDone()) return 0;
      const exited = entries.find((e) => e.phase !== "reached" && e.watchExited);
      if (exited) {
        context.stderr.write(`${exited.name}: agent exited unexpectedly\n`);
        return 3;
      }
      const stalled = entries.find((e) => e.phase !== "reached" && e.watchStalled);
      if (stalled) {
        context.stderr.write(
          `${stalled.name}: stalled: no status hook ${STALL_GRACE_SECS}s after launch. Run \`lane capture ${stalled.name}\` to see its screen, and answer any prompt with \`lane send ${stalled.name}\`.\n`,
        );
        return 4;
      }
      return null;
    };

    /** @param {number} delayMs */
    const sleepFor = (delayMs) =>
      new Promise((resolve) => {
        if (isDone() || isTimedOut() || hasImmediateWatchFailure()) {
          resolve(undefined);
          return;
        }
        const minNextStart = lastPollStartPerfMs + POLL_INTERVAL_MS.wait;
        const desiredMs = Math.max(performance.now() + delayMs, minNextStart);
        const targetMs = Math.min(deadlinePerfMs, desiredMs);
        if (targetMs <= performance.now()) {
          resolve(undefined);
          return;
        }
        let settled = false;
        let cancelTimer = () => {};
        const finish = () => {
          if (settled) return;
          settled = true;
          cancelTimer();
          if (wakeSleep === finish) wakeSleep = null;
          resolve(undefined);
        };
        wakeSleep = finish;
        cancelTimer = armDeadlineTimer(targetMs, finish);
      });

    const writeTimeout = () => {
      const remainingNames = entries.filter((e) => e.phase !== "reached").map((e) => e.name);
      context.stderr.write(`Timeout waiting for: ${remainingNames.join(", ")}\n`);
      return 1;
    };

    try {
      while (true) {
        if (isDone()) return 0;
        const earlyFailure = settleTerminalWatchFailure();
        if (earlyFailure !== null) return earlyFailure;
        if (isTimedOut()) return writeTimeout();

        inPollRound = true;
        const unattached = entries.filter((e) => e.phase === "unattached");
        if (unattached.length > 0) {
          await Promise.all(unattached.map((e) => resolveUnattached(e)));
        }
        if (isDone()) return 0;
        if (isTimedOut()) return writeTimeout();

        const pendingFence = entries.filter((e) => e.phase === "pending_fence");
        if (pendingFence.length > 0) {
          await Promise.all(pendingFence.map((e) => loadFence(e)));
        }
        if (isDone()) return 0;
        if (isTimedOut()) return writeTimeout();

        /** @type {WaitEntry[]} */
        const exitedCandidates = [];
        const pollable = entries.filter((e) => e.phase === "attached" || e.phase === "inspect_gone");
        /** @type {Map<WaitEntry, number>} */
        const seqBeforeRead = new Map(pollable.map((e) => [e, e.watchSeq]));
        /** @type {Map<WaitEntry, { unobserved: true } | { unobserved: false, seen: AgentObservation | null }>} */
        const pollResults = new Map();

        if (pollable.length > 0) {
          lastPollStartPerfMs = performance.now();
          /** @type {Map<LaneDriver, WaitEntry[]>} */
          const byDriver = new Map();
          for (const entry of pollable) {
            let group = byDriver.get(entry.driver);
            if (!group) {
              group = [];
              byDriver.set(entry.driver, group);
            }
            group.push(entry);
          }

          /**
           * @param {WaitEntry} entry
           * @param {{ unobserved: true } | { unobserved: false, seen: AgentObservation | null }} result
           */
          const recordPollResult = (entry, result) => {
            pollResults.set(entry, result);
            if (!any || result.unobserved || result.seen === null) return;
            if (isDone() || isTimedOut()) return;
            const seqBefore = seqBeforeRead.get(entry) ?? 0;
            if (!isFreshPollResult(entry, seqBefore, result)) return;
            const evalNow = context.now();
            const mapped = laneStatus(result.seen, null, evalNow);
            const effectiveFence =
              entry.fence !== null && fenceLapsed(entry.fence, evalNow) ? null : entry.fence;
            if (mapped === targetStatus && fenceAdmits(effectiveFence, result.seen)) {
              evaluateSeen(entry, result.seen, evalNow);
            }
          };

          await Promise.all(
            Array.from(byDriver.entries(), async ([driver, group]) => {
              if (typeof driver.statusMany === "function") {
                const sessions = [...new Set(group.map((e) => /** @type {string} */ (e.lane.session)))];
                const batchRes = await raceWithSignal(driver.statusMany(sessions), runAc.signal);
                if (
                  !batchRes.ok ||
                  batchRes.value == null ||
                  typeof batchRes.value !== "object" ||
                  Array.isArray(batchRes.value)
                ) {
                  for (const entry of group) {
                    recordPollResult(entry, { unobserved: true });
                  }
                  return;
                }
                for (const entry of group) {
                  recordPollResult(entry, {
                    unobserved: false,
                    seen: readBatchObservation(batchRes.value, /** @type {string} */ (entry.lane.session)),
                  });
                }
                return;
              }

              await Promise.all(
                group.map(async (entry) => {
                  const res = await raceWithSignal(
                    driver.status(/** @type {string} */ (entry.lane.session)),
                    runAc.signal,
                  );
                  if (!res.ok) {
                    recordPollResult(entry, { unobserved: true });
                  } else {
                    recordPollResult(entry, { unobserved: false, seen: res.value });
                  }
                }),
              );
            }),
          );
        }

        if (isDone()) return 0;
        if (isTimedOut()) return writeTimeout();

        const evalNow = context.now();
        /** @type {string | null} */
        let stalledKey = null;
        /** @type {WaitEntry[]} */
        const newlyGone = [];
        /** @type {WaitEntry[]} */
        const unseenNull = [];

        for (const entry of pollable) {
          if (entry.phase !== "attached" && entry.phase !== "inspect_gone") continue;
          const result = pollResults.get(entry);
          if (!result) continue;
          const seqBefore = seqBeforeRead.get(entry) ?? 0;
          if (!isFreshPollResult(entry, seqBefore, result)) continue;

          if (result.unobserved) {
            if (entry.phase === "inspect_gone") {
              newlyGone.push(entry);
            }
            continue;
          }

          if (result.seen === null) {
            if (entry.seenAgent) {
              newlyGone.push(entry);
            } else {
              unseenNull.push(entry);
            }
            continue;
          }

          if (entry.phase === "inspect_gone") {
            entry.phase = "attached";
          }
          entry.watchStalled = false;
          entry.watchExited = false;
          const evalRes = evaluateSeen(entry, result.seen, evalNow);
          if (evalRes === "stalled") {
            stalledKey ??= entry.name;
          }
          if (any && isDone()) break;
        }

        if (isDone()) return 0;

        if (newlyGone.length > 0) {
          await Promise.all(newlyGone.map((e) => inspectGoneEntry(e, exitedCandidates)));
        }
        if (isDone()) return 0;

        if (unseenNull.length > 0 && !isTimedOut()) {
          await Promise.all(unseenNull.map((e) => inspectUnseenNull(e)));
        }

        inPollRound = false;

        if (isDone()) return 0;
        if (isTimedOut()) return writeTimeout();

        const exited =
          entries.find((e) => e.phase !== "reached" && (exitedCandidates.includes(e) || e.watchExited)) ??
          null;
        if (exited) {
          context.stderr.write(`${exited.name}: agent exited unexpectedly\n`);
          return 3;
        }

        const watchStalled = entries.find((e) => e.phase !== "reached" && e.watchStalled);
        const finalStalledKey = stalledKey ?? watchStalled?.name ?? null;
        if (finalStalledKey !== null) {
          context.stderr.write(
            `${finalStalledKey}: stalled: no status hook ${STALL_GRACE_SECS}s after launch. Run \`lane capture ${finalStalledKey}\` to see its screen, and answer any prompt with \`lane send ${finalStalledKey}\`.\n`,
          );
          return 4;
        }

        if (timeoutMs === 0 || isTimedOut()) {
          return writeTimeout();
        }

        await sleepFor(POLL_INTERVAL_MS.wait);
      }
    } finally {
      cleanup();
    }
  },
};
