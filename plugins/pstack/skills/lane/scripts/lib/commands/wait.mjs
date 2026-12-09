import { UsageError } from "../cli.mjs";
import { inspectPath } from "../git.mjs";
import { findLane, readLane, readSent } from "../lanes.mjs";
import { formatElapsed, waitForMany } from "../status.mjs";

/**
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {import("../types.mjs").DriverState} DriverState
 * @typedef {import("../types.mjs").Io} Io
 * @typedef {import("../types.mjs").Lane} Lane
 * @typedef {import("../types.mjs").LaneDriver} LaneDriver
 * @typedef {import("../types.mjs").SentTurn} SentTurn
 * @typedef {import("../status.mjs").TargetStatus} TargetStatus
 * @typedef {import("../status.mjs").WaitManyTarget} WaitManyTarget
 * @typedef {{
 *   name: string,
 *   lane: Lane,
 *   io: Io,
 *   driver: LaneDriver,
 *   reached: boolean,
 *   removedWhileUnattached: boolean,
 * }} WaitTargetEntry
 */

/** @type {ReadonlySet<string>} */
const VALID_STATUSES = new Set(["working", "waiting", "done"]);

/** @type {Readonly<Record<TargetStatus, DriverState>>} */
const TARGET_TO_DRIVER_STATE = Object.freeze({
  working: "working",
  waiting: "blocked",
  done: "done",
});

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
 * @param {Io} io
 * @param {string} worktree
 * @returns {Promise<SentTurn | null>}
 */
async function readSentSafe(io, worktree) {
  try {
    return await readSent(io, worktree);
  } catch {
    return null;
  }
}

/**
 * @param {Context} context
 * @param {WaitTargetEntry} entry
 * @param {TargetStatus} targetStatus
 */
function createUnattachedDriver(context, entry, targetStatus) {
  return {
    id: entry.driver.id,
    async status() {
      if (entry.lane.session === null) {
        const fresh = await readLane(entry.io, entry.lane.worktree);
        if (fresh === null) {
          const pathState = await inspectPath(entry.io, entry.lane.worktree);
          if (pathState === "missing") {
            entry.removedWhileUnattached = true;
            const nowIso = context.now().toISOString();
            return {
              state: TARGET_TO_DRIVER_STATE[targetStatus],
              changedAt: nowIso,
              activeAt: nowIso,
              now: nowIso,
            };
          }
          return null;
        }
        if (fresh.session === null) {
          entry.lane = fresh;
          return null;
        }
        const prevMux = entry.lane.mux;
        entry.lane = fresh;
        if (fresh.mux !== prevMux) {
          entry.driver = await context.driverFor(fresh.mux);
        }
      }
      return await entry.driver.status(/** @type {string} */ (entry.lane.session));
    },
  };
}

/**
 * @param {Context} context
 * @param {WaitTargetEntry[]} pendingEntries
 * @param {TargetStatus} targetStatus
 * @returns {Promise<WaitManyTarget[]>}
 */
async function buildWaitTargets(context, pendingEntries, targetStatus) {
  /** @type {WaitManyTarget[]} */
  const targets = [];
  for (const entry of pendingEntries) {
    if (entry.lane.session !== null) {
      const fence = await readSentSafe(entry.io, entry.lane.worktree);
      targets.push({
        key: entry.name,
        driver: entry.driver,
        session: entry.lane.session,
        fence,
        launch: entry.lane.launch,
      });
    } else {
      targets.push({
        key: entry.name,
        driver: /** @type {LaneDriver} */ (/** @type {unknown} */ (createUnattachedDriver(context, entry, targetStatus))),
        session: `unattached:${entry.name}`,
        fence: null,
        launch: entry.lane.launch,
      });
    }
  }
  return targets;
}

/**
 * @param {WaitTargetEntry} entry
 * @returns {"merged" | "removed"}
 */
function removalLabel(entry) {
  return entry.lane.host === "local" ? "merged" : "removed";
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

    /** @type {WaitTargetEntry[]} */
    const entries = [];
    /** @type {Map<string, WaitTargetEntry>} */
    const entryByName = new Map();

    for (const name of names) {
      try {
        const lane = await findLane(context, name);
        const io = await context.ioFor(lane.host, lane.mux);
        const driver = await context.driverFor(lane.mux);
        /** @type {WaitTargetEntry} */
        const entry = {
          name,
          lane,
          io,
          driver,
          reached: false,
          removedWhileUnattached: false,
        };
        entries.push(entry);
        entryByName.set(name, entry);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        context.stderr.write(`Error: ${msg}\n`);
        return 1;
      }
    }

    const startTimeMs = context.now().getTime();
    const startPerfMs = performance.now();
    const elapsedMs = () => Math.max(0, context.now().getTime() - startTimeMs);

    while (true) {
      const pendingEntries = entries.filter((e) => !e.reached);
      if (pendingEntries.length === 0) {
        return 0;
      }

      /** @type {number | undefined} */
      let roundTimeoutMs;
      if (timeoutMs !== undefined) {
        if (timeoutMs === 0) {
          roundTimeoutMs = 0;
        } else {
          const rem = Math.ceil(timeoutMs - (performance.now() - startPerfMs));
          if (rem <= 0) {
            const remainingNames = pendingEntries.map((e) => e.name);
            context.stderr.write(`Timeout waiting for: ${remainingNames.join(", ")}\n`);
            return 1;
          }
          roundTimeoutMs = rem;
        }
      }

      const targets = await buildWaitTargets(context, pendingEntries, targetStatus);
      const outcome = await waitForMany(targets, {
        until: [targetStatus],
        mode: "wait",
        any,
        timeoutMs: roundTimeoutMs,
        now: context.now,
        onTargetOutcome(key, targetOutcome) {
          if (targetOutcome.outcome !== "reached") return;
          const entry = entryByName.get(key);
          if (!entry || entry.reached) return;
          entry.reached = true;
          const label = entry.removedWhileUnattached ? removalLabel(entry) : targetOutcome.status;
          context.stderr.write(`${key}: ${label} (${formatElapsed(elapsedMs(), "precise")})\n`);
        },
      });

      if (outcome.outcome === "reached") {
        return 0;
      }

      if (outcome.outcome === "timeout") {
        const remainingNames = entries.filter((e) => !e.reached).map((e) => e.name);
        context.stderr.write(`Timeout waiting for: ${remainingNames.join(", ")}\n`);
        return 1;
      }

      if (outcome.outcome === "stalled") {
        const key = outcome.key ?? pendingEntries[0].name;
        context.stderr.write(
          `${key}: stalled: no status hook 30s after launch. Run \`lane capture ${key}\` to see its screen, and answer any prompt with \`lane send ${key}\`.\n`,
        );
        return 4;
      }

      if (outcome.outcome === "gone") {
        const goneEntries = pendingEntries.filter(
          (e) => outcome.results.get(e.name)?.outcome === "gone",
        );
        for (const entry of goneEntries) {
          /** @type {"missing" | "file" | "empty" | "nonempty"} */
          let pathState;
          try {
            pathState = await inspectPath(entry.io, entry.lane.worktree);
          } catch {
            continue;
          }

          if (pathState === "missing") {
            entry.reached = true;
            context.stderr.write(
              `${entry.name}: ${removalLabel(entry)} (${formatElapsed(elapsedMs(), "precise")})\n`,
            );
            if (any) {
              return 0;
            }
          } else {
            context.stderr.write(`${entry.name}: agent exited unexpectedly\n`);
            return 3;
          }
        }

        if (entries.every((e) => e.reached)) {
          return 0;
        }
        if (timeoutMs === 0) {
          const remainingNames = entries.filter((e) => !e.reached).map((e) => e.name);
          context.stderr.write(`Timeout waiting for: ${remainingNames.join(", ")}\n`);
          return 1;
        }
      }
    }
  },
};
