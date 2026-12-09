import { UsageError } from "../cli.mjs";
import { LaneError } from "../errors.mjs";
import { allLanes } from "../lanes.mjs";
import { formatElapsed, laneStatus } from "../status.mjs";

/**
 * @typedef {import("../types.mjs").AgentObservation} AgentObservation
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {import("../types.mjs").Lane} Lane
 * @typedef {import("../types.mjs").LaneDriver} LaneDriver
 */

export const DEFAULT_HOURS = 24;
export const EXIT_POLL_ATTEMPTS = 20;
export const EXIT_POLL_INTERVAL_MS = 100;
export const EXIT_POLL_DEADLINE_MS = 2_000;

/**
 * @param {unknown} raw
 * @returns {number}
 */
function parseHours(raw) {
  if (raw === undefined) return DEFAULT_HOURS;
  if (typeof raw !== "string" || !/^[0-9]+$/.test(raw)) {
    throw new UsageError(`invalid value "${String(raw)}" for "--hours": expected an integer >= 1`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || !Number.isSafeInteger(value * 3_600_000)) {
    throw new UsageError(`invalid value "${raw}" for "--hours": expected an integer >= 1`);
  }
  return value;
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
 * @param {Lane} lane
 * @returns {string}
 */
function worktreeLabel(lane) {
  const normalized = lane.worktree.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized || /^[A-Za-z]:$/.test(normalized)) return lane.handle;
  const idx = normalized.lastIndexOf("/");
  const base = idx === -1 ? normalized : normalized.slice(idx + 1);
  return base || lane.handle;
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
  if (batch && typeof batch === "object" && Object.hasOwn(batch, session)) {
    return batch[session] ?? null;
  }
  return null;
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * @template T
 * @param {Promise<T>} promise
 * @param {number} remainingMs
 * @returns {Promise<{ timedOut: true } | { timedOut: false, value: T }>}
 */
function raceWithDeadline(promise, remainingMs) {
  if (remainingMs <= 0) {
    promise.catch(() => {});
    return Promise.resolve({ timedOut: true });
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ timedOut: true });
    }, remainingMs);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ timedOut: false, value });
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * @param {LaneDriver} driver
 * @param {string} session
 * @param {number} attempts
 * @param {number} intervalMs
 * @param {number} deadlineMs
 * @returns {Promise<boolean>}
 */
async function pollForExit(driver, session, attempts, intervalMs, deadlineMs) {
  const deadline = performance.now() + deadlineMs;
  for (let i = 0; i < attempts; i++) {
    const remainingBeforeSleep = deadline - performance.now();
    if (remainingBeforeSleep <= 0) break;
    await sleep(Math.min(intervalMs, remainingBeforeSleep));
    const remainingBeforeStatus = deadline - performance.now();
    const budget = Math.max(1, remainingBeforeStatus);
    const res = await raceWithDeadline(driver.status(session), budget);
    if (res.timedOut) return false;
    if (res.value === null) return true;
  }
  return false;
}

/**
 * @param {LaneDriver} driver
 * @param {string} session
 * @param {{ pollAttempts: number, pollIntervalMs: number, pollDeadlineMs: number }} opts
 * @returns {Promise<boolean>}
 */
async function exitAgent(driver, session, opts) {
  await driver.keys(session, ["C-c"]);
  if (await pollForExit(driver, session, opts.pollAttempts, opts.pollIntervalMs, opts.pollDeadlineMs)) {
    return true;
  }
  await driver.keys(session, ["C-d"]);
  return pollForExit(driver, session, opts.pollAttempts, opts.pollIntervalMs, opts.pollDeadlineMs);
}

/**
 * Execute `lane reap-agents` with optional polling overrides for tests.
 *
 * @param {Context} context
 * @param {Record<string, unknown>} args
 * @param {{ pollAttempts?: number, pollIntervalMs?: number, pollDeadlineMs?: number }} [opts]
 * @returns {Promise<number>}
 */
export async function runReapAgents(context, args, opts = {}) {
  const flags = /** @type {Record<string, unknown>} */ (args.flags ?? {});
  const hours = parseHours(args.hours ?? flags.hours);
  const force = Boolean(args.force ?? flags.force);
  const pollAttempts = opts.pollAttempts ?? EXIT_POLL_ATTEMPTS;
  const pollIntervalMs = opts.pollIntervalMs ?? EXIT_POLL_INTERVAL_MS;
  const pollDeadlineMs =
    opts.pollDeadlineMs ??
    (opts.pollAttempts === undefined && opts.pollIntervalMs === undefined
      ? EXIT_POLL_DEADLINE_MS
      : pollAttempts * pollIntervalMs);
  const thresholdSecs = hours * 3600;

  const { lanes, unreachable } = await allLanes(context, {});
  const localUnreachable = Array.isArray(unreachable) && unreachable.includes("local");
  const localLanes = lanes.filter(
    (lane) => lane.host === "local" && typeof lane.session === "string" && lane.session.length > 0,
  );

  /** @type {Map<Lane["mux"], Lane[]>} */
  const byMux = new Map();
  for (const lane of localLanes) {
    let group = byMux.get(lane.mux);
    if (!group) {
      group = [];
      byMux.set(lane.mux, group);
    }
    group.push(lane);
  }

  let inspectFailures = 0;
  let exitFailures = 0;
  /** @type {Map<Lane, { driver: LaneDriver, seen: AgentObservation | null }>} */
  const observations = new Map();
  for (const [mux, muxLanes] of byMux) {
    /** @type {LaneDriver} */
    let driver;
    try {
      driver = await context.driverFor(mux);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      for (const lane of muxLanes) {
        inspectFailures++;
        context.stdout.write(
          `Failed to inspect ${lane.session} in ${worktreeLabel(lane)}: ${reason}\n`,
        );
      }
      continue;
    }

    let batched = false;
    if (typeof driver.statusMany === "function") {
      try {
        const sessions = [...new Set(muxLanes.map((l) => /** @type {string} */ (l.session)))];
        const batch = await driver.statusMany(sessions);
        if (batch && typeof batch === "object" && !Array.isArray(batch)) {
          for (const lane of muxLanes) {
            const seen = readBatchObservation(batch, /** @type {string} */ (lane.session));
            observations.set(lane, { driver, seen });
          }
          batched = true;
        }
      } catch {}
    }

    if (!batched) {
      for (const lane of muxLanes) {
        try {
          const seen = await driver.status(/** @type {string} */ (lane.session));
          observations.set(lane, { driver, seen });
        } catch (err) {
          inspectFailures++;
          const reason = err instanceof Error ? err.message : String(err);
          context.stdout.write(
            `Failed to inspect ${lane.session} in ${worktreeLabel(lane)}: ${reason}\n`,
          );
        }
      }
    }
  }

  const nowDate = context.now();
  /** @type {Array<{ driver: LaneDriver, session: string, worktree: string, age: string, status: string, title: string }>} */
  const selected = [];

  for (const lane of localLanes) {
    const entry = observations.get(lane);
    if (!entry || entry.seen === null) continue;
    const { driver, seen } = entry;

    const activityMs = parseTimestampMs(seen.activeAt ?? seen.changedAt);
    const obsNowMs = parseTimestampMs(seen.now);
    if (activityMs === null || obsNowMs === null) continue;

    const ageSecs = Math.max(0, Math.floor(obsNowMs / 1000) - Math.floor(activityMs / 1000));
    if (ageSecs < thresholdSecs) continue;

    selected.push({
      driver,
      session: /** @type {string} */ (lane.session),
      worktree: worktreeLabel(lane),
      age: formatElapsed(ageSecs * 1000, "coarse"),
      status: laneStatus(seen, null, nowDate) ?? "unknown",
      title: seen.title && seen.title.length > 0 ? seen.title : "-",
    });
  }

  if (selected.length === 0) {
    if (inspectFailures > 0) {
      throw new LaneError("error", `failed to inspect ${inspectFailures} agent(s)`);
    }
    if (localUnreachable) {
      context.stderr.write("Error: incomplete local lane discovery (local host unreachable)\n");
      return 1;
    }
    context.stdout.write(`No agents older than ${formatElapsed(thresholdSecs * 1000, "coarse")}\n`);
    return 0;
  }

  if (!force) {
    for (const item of selected) {
      context.stdout.write(
        `Would exit ${item.session} in ${item.worktree} (${item.age}, ${item.status}, ${item.title})\n`,
      );
    }
    context.stdout.write("Run with -f/--force to exit these agents.\n");
    if (inspectFailures > 0) {
      throw new LaneError("error", `failed to inspect ${inspectFailures} agent(s)`);
    }
    if (localUnreachable) {
      context.stderr.write("Error: incomplete local lane discovery (local host unreachable)\n");
      return 1;
    }
    return 0;
  }

  for (const item of selected) {
    try {
      const exited = await exitAgent(item.driver, item.session, {
        pollAttempts,
        pollIntervalMs,
        pollDeadlineMs,
      });
      if (exited) {
        context.stdout.write(
          `Exited ${item.session} in ${item.worktree} (${item.age}, ${item.status}, ${item.title})\n`,
        );
      } else {
        exitFailures++;
        context.stdout.write(
          `Failed to exit ${item.session} in ${item.worktree}: agent did not exit after C-c and C-d\n`,
        );
      }
    } catch (err) {
      exitFailures++;
      const reason = err instanceof Error ? err.message : String(err);
      context.stdout.write(`Failed to exit ${item.session} in ${item.worktree}: ${reason}\n`);
    }
  }

  if (inspectFailures > 0 && exitFailures > 0) {
    throw new LaneError(
      "error",
      `failed to inspect ${inspectFailures} and exit ${exitFailures} agent(s)`,
    );
  }
  if (inspectFailures > 0) {
    throw new LaneError("error", `failed to inspect ${inspectFailures} agent(s)`);
  }
  if (exitFailures > 0) {
    throw new LaneError("error", `failed to exit ${exitFailures} agent(s)`);
  }
  if (localUnreachable) {
    context.stderr.write("Error: incomplete local lane discovery (local host unreachable)\n");
    return 1;
  }
  return 0;
}

/** @type {import("../types.mjs").Command} */
export const command = {
  name: "reap-agents",
  aliases: [],
  summary: "Exit tracked agent processes older than a configured age",
  flags: [
    { long: "hours", value: "HOURS", summary: "Age threshold in hours [default: 24]" },
    {
      long: "force",
      short: "f",
      summary: "Actually exit matching agents instead of showing what would happen",
    },
  ],
  positionals: [],
  subcommands: [],
  async run(context, args) {
    return runReapAgents(context, args);
  },
};
