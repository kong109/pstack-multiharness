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
 * @returns {Promise<void>}
 */
async function adoptLane(context, entry, fresh) {
  const prevMux = entry.lane.mux;
  const prevHost = entry.lane.host;
  stopWatch(entry);
  entry.lane = fresh;
  if (fresh.mux !== prevMux) {
    entry.driver = await context.driverFor(fresh.mux);
  }
  if (fresh.mux !== prevMux || fresh.host !== prevHost) {
    entry.io = await context.ioFor(fresh.host, fresh.mux);
  }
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
    /** @type {(() => void) | null} */
    let cancelDeadline = null;
    /** @type {(() => void) | null} */
    let wakeSleep = null;

    if (timeoutMs !== undefined) {
      cancelDeadline = armDeadlineTimer(deadlinePerfMs, () => {
        cancelDeadline = null;
        deadlineAc.abort();
        wakeSleep?.();
      });
    }

    const isTimedOut = () =>
      timeoutMs !== undefined &&
      timeoutMs > 0 &&
      (deadlineAc.signal.aborted || performance.now() >= deadlinePerfMs);

    const cleanup = () => {
      if (cancelDeadline !== null) {
        cancelDeadline();
        cancelDeadline = null;
      }
      for (const entry of entries) {
        stopWatch(entry);
      }
    };

    const isDone = () =>
      any
        ? entries.some((e) => e.phase === "reached")
        : entries.every((e) => e.phase === "reached");

    /**
     * @param {WaitEntry} entry
     * @param {string} label
     */
    const markReached = (entry, label) => {
      if (entry.phase === "reached") return;
      entry.phase = "reached";
      stopWatch(entry);
      context.stderr.write(`${entry.name}: ${label} (${formatElapsed(elapsedMs(), "precise")})\n`);
    };

    /**
     * @param {WaitEntry} entry
     * @param {AgentObservation} seen
     * @param {Date} evalNow
     * @returns {"reached" | "stalled" | null}
     */
    const evaluateSeen = (entry, seen, evalNow) => {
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
      if (entry.phase !== "attached" || entry.lane.session === null) return;
      if (typeof entry.driver.watch !== "function") return;

      const ac = new AbortController();
      entry.watchAc = ac;
      const session = entry.lane.session;

      /** @param {AgentObservation | null} seen */
      const onWatchChange = (seen) => {
        if (ac.signal.aborted || entry.phase !== "attached") return;
        if (isTimedOut()) {
          wakeSleep?.();
          return;
        }
        if (seen === null) {
          stopWatch(entry);
          if (entry.seenAgent) {
            entry.phase = "inspect_gone";
            void raceWithSignal(inspectPath(entry.io, entry.lane.worktree), deadlineAc.signal).then(
              (pathRes) => {
                if (!pathRes.ok || isTimedOut() || entry.phase !== "inspect_gone") return;
                if (pathRes.value === "missing") {
                  markReached(entry, removalLabel(entry));
                  if (isDone()) wakeSleep?.();
                } else if (entries.length === 1) {
                  wakeSleep?.();
                }
              },
            );
          }
          return;
        }
        const res = evaluateSeen(entry, seen, context.now());
        if (res === "reached" && isDone()) {
          wakeSleep?.();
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
      const readRes = await raceWithSignal(readLane(entry.io, entry.lane.worktree), deadlineAc.signal);
      if (!readRes.ok) return;
      const fresh = readRes.value;
      if (fresh === null) {
        const pathRes = await raceWithSignal(
          inspectPath(entry.io, entry.lane.worktree),
          deadlineAc.signal,
        );
        if (pathRes.ok && pathRes.value === "missing" && !isTimedOut()) {
          markReached(entry, removalLabel(entry));
        }
        return;
      }
      if (fresh.session === null) {
        entry.lane = fresh;
        return;
      }
      await adoptLane(context, entry, fresh);
      entry.phase = "pending_fence";
    };

    /**
     * @param {WaitEntry} entry
     * @returns {Promise<void>}
     */
    const loadFence = async (entry) => {
      const sentRes = await raceWithSignal(readSent(entry.io, entry.lane.worktree), deadlineAc.signal);
      if (!sentRes.ok) return;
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
      const pathRes = await raceWithSignal(
        inspectPath(entry.io, entry.lane.worktree),
        deadlineAc.signal,
      );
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
      const readRes = await raceWithSignal(readLane(entry.io, entry.lane.worktree), deadlineAc.signal);
      if (!readRes.ok) return;
      const fresh = readRes.value;
      if (fresh === null) {
        const pathRes = await raceWithSignal(
          inspectPath(entry.io, entry.lane.worktree),
          deadlineAc.signal,
        );
        if (pathRes.ok && pathRes.value === "missing" && !isTimedOut()) {
          markReached(entry, removalLabel(entry));
        }
        return;
      }
      if (fresh.session === null) {
        await adoptLane(context, entry, fresh);
        entry.phase = "unattached";
        entry.fence = null;
        return;
      }
      if (fresh.session !== entry.lane.session || fresh.mux !== entry.lane.mux) {
        await adoptLane(context, entry, fresh);
        entry.phase = "pending_fence";
        entry.fence = null;
        await loadFence(entry);
      }
    };

    /** @param {number} delayMs */
    const sleepFor = (delayMs) =>
      new Promise((resolve) => {
        if (isTimedOut() || isDone()) {
          resolve(undefined);
          return;
        }
        const targetMs = Math.min(deadlinePerfMs, performance.now() + delayMs);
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
        if (isTimedOut()) return writeTimeout();
        if (isDone()) return 0;

        const unattached = entries.filter((e) => e.phase === "unattached");
        if (unattached.length > 0) {
          await Promise.all(unattached.map((e) => resolveUnattached(e)));
        }
        if (isTimedOut()) return writeTimeout();
        if (isDone()) return 0;

        const pendingFence = entries.filter((e) => e.phase === "pending_fence");
        if (pendingFence.length > 0) {
          await Promise.all(pendingFence.map((e) => loadFence(e)));
        }
        if (isTimedOut()) return writeTimeout();
        if (isDone()) return 0;

        /** @type {WaitEntry[]} */
        const exitedCandidates = [];
        const pollable = entries.filter((e) => e.phase === "attached" || e.phase === "inspect_gone");
        /** @type {Map<WaitEntry, { unobserved: true } | { unobserved: false, seen: AgentObservation | null }>} */
        const pollResults = new Map();

        if (pollable.length > 0) {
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

          await Promise.all(
            Array.from(byDriver.entries(), async ([driver, group]) => {
              if (typeof driver.statusMany === "function") {
                const sessions = [...new Set(group.map((e) => /** @type {string} */ (e.lane.session)))];
                const batchRes = await raceWithSignal(driver.statusMany(sessions), deadlineAc.signal);
                if (!batchRes.ok || batchRes.value == null || typeof batchRes.value !== "object" || Array.isArray(batchRes.value)) {
                  for (const entry of group) {
                    pollResults.set(entry, { unobserved: true });
                  }
                  return;
                }
                for (const entry of group) {
                  pollResults.set(entry, {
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
                    deadlineAc.signal,
                  );
                  if (!res.ok) {
                    pollResults.set(entry, { unobserved: true });
                  } else {
                    pollResults.set(entry, { unobserved: false, seen: res.value });
                  }
                }),
              );
            }),
          );
        }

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
          if (!result || result.unobserved) {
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
          const evalRes = evaluateSeen(entry, result.seen, evalNow);
          if (evalRes === "stalled") {
            stalledKey ??= entry.name;
          }
        }

        if (newlyGone.length > 0) {
          await Promise.all(newlyGone.map((e) => inspectGoneEntry(e, exitedCandidates)));
        }
        if (unseenNull.length > 0 && !isTimedOut()) {
          await Promise.all(unseenNull.map((e) => inspectUnseenNull(e)));
        }

        if (isTimedOut()) return writeTimeout();
        if (isDone()) return 0;

        if (exitedCandidates.length > 0) {
          const orderedExited = entries.find((e) => exitedCandidates.includes(e)) ?? exitedCandidates[0];
          context.stderr.write(`${orderedExited.name}: agent exited unexpectedly\n`);
          return 3;
        }

        if (stalledKey !== null) {
          context.stderr.write(
            `${stalledKey}: stalled: no status hook ${STALL_GRACE_SECS}s after launch. Run \`lane capture ${stalledKey}\` to see its screen, and answer any prompt with \`lane send ${stalledKey}\`.\n`,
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
