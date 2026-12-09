import { UsageError } from "../cli.mjs";
import { inspectPath } from "../git.mjs";
import { findLane, readLane, readSent } from "../lanes.mjs";
import { POLL_INTERVAL_MS, fenceAdmits, fenceLapsed, formatElapsed, laneStatus } from "../status.mjs";

/**
 * @typedef {import("../types.mjs").AgentObservation} AgentObservation
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {import("../types.mjs").Io} Io
 * @typedef {import("../types.mjs").Lane} Lane
 * @typedef {import("../types.mjs").LaneDriver} LaneDriver
 * @typedef {import("../types.mjs").SentTurn} SentTurn
 * @typedef {"working" | "waiting" | "done"} TargetStatus
 * @typedef {{ nowMs: () => number, wallNowMs: () => number, sleep: (ms: number) => Promise<void> }} WaitClock
 * @typedef {{ name: string, seenAgent: boolean, reached: boolean }} CarriedLane
 * @typedef {{ targetStatus: TargetStatus, any: boolean, elapsedMs: number }} DecideOpts
 * @typedef {| { kind: "live", seen: AgentObservation, fence: SentTurn | null, launch: Lane["launch"], mux: Lane["mux"] } | { kind: "gone", host: string } | { kind: "no_agent" } | { kind: "unreachable" }} LaneRead
 * @typedef {{ name: string, host: string, mux: Lane["mux"], worktree: string, session: string | null, launch: Lane["launch"], io: Io, driver: LaneDriver }} RuntimeLane
 */

export const WAIT_CLOCK = Symbol("lane.wait.clock");

/** @type {ReadonlySet<TargetStatus>} */
const VALID_STATUSES = new Set(["working", "waiting", "done"]);

/** @param {unknown} raw */
function parseTimeoutMs(raw) {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !/^[0-9]+$/.test(raw)) {
    throw new UsageError(`invalid value "${String(raw)}" for "--timeout": expected a non-negative integer`);
  }
  const secs = Number(raw);
  if (!Number.isSafeInteger(secs) || !Number.isSafeInteger(secs * 1000)) {
    throw new UsageError(`invalid value "${raw}" for "--timeout": out of range`);
  }
  return secs * 1000;
}

/** @param {Context} context @returns {WaitClock} */
function clockFor(context) {
  const injected = /** @type {Record<symbol, unknown>} */ (/** @type {unknown} */ (context))[WAIT_CLOCK];
  if (injected && typeof injected === "object") return /** @type {WaitClock} */ (injected);
  return {
    nowMs: () => performance.now(),
    wallNowMs: () => context.now().getTime(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms))),
  };
}

/**
 * Pure per-pass decision function.
 * @param {CarriedLane[]} carried
 * @param {Map<string, LaneRead> | Record<string, LaneRead>} pass
 * @param {Date | number} now
 * @param {DecideOpts} opts
 */
export function decide(carried, pass, now, opts) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const elapsed = formatElapsed(Math.max(0, opts.elapsedMs), "precise");
  /** @type {string[]} */
  const lines = [];
  /** @type {CarriedLane | null} */
  let exitedLane = null;
  /** @type {CarriedLane | null} */
  let stalledLane = null;
  let anyWinnerFound = false;

  const nextLanes = carried.map((lane) => {
    if (lane.reached) return lane;
    const read = pass instanceof Map ? pass.get(lane.name) : pass?.[lane.name];
    if (!read || read.kind === "unreachable") return lane;

    if (read.kind === "gone") {
      if (opts.any && anyWinnerFound) return lane;
      anyWinnerFound = true;
      lines.push(`${lane.name}: ${read.host === "local" ? "merged" : "removed"} (${elapsed})\n`);
      return { ...lane, reached: true };
    }
    if (read.kind === "no_agent") {
      if (lane.seenAgent && exitedLane === null) exitedLane = lane;
      return lane;
    }

    const nextLane = lane.seenAgent ? lane : { ...lane, seenAgent: true };
    const effectiveFence = read.fence !== null && fenceLapsed(read.fence, nowDate) ? null : read.fence;
    const status = laneStatus(read.seen, read.mux === "tmux" ? null : read.launch, nowDate);

    if (status === opts.targetStatus && fenceAdmits(effectiveFence, read.seen)) {
      if (opts.any && anyWinnerFound) return nextLane;
      anyWinnerFound = true;
      lines.push(`${lane.name}: ${status} (${elapsed})\n`);
      return { ...nextLane, reached: true };
    }
    if (read.mux !== "tmux" && status === "stalled" && stalledLane === null) {
      stalledLane = nextLane;
    }
    return nextLane;
  });

  const progress = lines.join("");
  const done = opts.any ? nextLanes.some((l) => l.reached) : nextLanes.every((l) => l.reached);
  if (done) return { exit: { code: 0, text: progress }, output: "", carried: nextLanes };
  if (exitedLane !== null) {
    const name = /** @type {CarriedLane} */ (exitedLane).name;
    return { exit: { code: 3, text: `${progress}${name}: agent exited unexpectedly\n` }, output: "", carried: nextLanes };
  }
  if (stalledLane !== null) {
    const name = /** @type {CarriedLane} */ (stalledLane).name;
    const msg = `${progress}${name}: stalled: no status hook 30s after launch. Run \`lane capture ${name}\` to see its screen, and answer any prompt with \`lane send ${name}\`.\n`;
    return { exit: { code: 4, text: msg }, output: "", carried: nextLanes };
  }
  return { exit: null, output: progress, carried: nextLanes };
}

/**
 * Run the poll-only wait loop until `decide` exits or the deadline passes.
 * @param {CarriedLane[]} initialCarried
 * @param {(carried: CarriedLane[]) => Promise<Map<string, LaneRead> | Record<string, LaneRead>>} readPass
 * @param {{ clock: WaitClock, stderr: { write(text: string): void }, targetStatus: TargetStatus, any: boolean, startMs?: number, timeoutMs?: number, pollIntervalMs?: number }} opts
 */
export async function runLoop(initialCarried, readPass, opts) {
  const { clock, stderr, targetStatus, any, timeoutMs } = opts;
  const pollIntervalMs = opts.pollIntervalMs ?? POLL_INTERVAL_MS.wait;
  const startMs = opts.startMs ?? clock.nowMs();
  let carried = initialCarried;

  while (true) {
    const elapsedMs = clock.nowMs() - startMs;
    if (timeoutMs !== undefined && (timeoutMs === 0 || elapsedMs > timeoutMs)) {
      const remaining = carried.filter((l) => !l.reached).map((l) => l.name);
      stderr.write(`Timeout waiting for: ${remaining.join(", ")}\n`);
      return 1;
    }

    const pass = await readPass(carried);
    const res = decide(carried, pass, new Date(clock.wallNowMs()), {
      targetStatus,
      any,
      elapsedMs: Math.max(0, clock.nowMs() - startMs),
    });
    carried = res.carried;

    if (res.exit !== null) {
      if (res.exit.text) stderr.write(res.exit.text);
      return res.exit.code;
    }
    if (res.output) stderr.write(res.output);

    await clock.sleep(pollIntervalMs);
  }
}

/**
 * @param {RuntimeLane[]} lanes
 * @param {Map<string, AgentObservation | null>} observations
 * @param {Map<string, LaneRead>} results
 */
async function queryBatch(lanes, observations, results) {
  /** @type {Map<LaneDriver, Map<string, RuntimeLane[]>>} */
  const groups = new Map();
  for (const rt of lanes) {
    if (rt.session === null) {
      observations.set(rt.name, null);
      continue;
    }
    let byHost = groups.get(rt.driver);
    if (!byHost) groups.set(rt.driver, (byHost = new Map()));
    let bucket = byHost.get(rt.host);
    if (!bucket) byHost.set(rt.host, (bucket = []));
    bucket.push(rt);
  }

  for (const [driver, byHost] of groups) {
    for (const bucket of byHost.values()) {
      if (typeof driver.statusMany === "function") {
        const sessions = [...new Set(bucket.map((rt) => /** @type {string} */ (rt.session)))];
        /** @type {Map<string, AgentObservation | null> | Record<string, AgentObservation | null> | null} */
        let batch = null;
        try {
          batch = await driver.statusMany(sessions);
        } catch {
          for (const rt of bucket) results.set(rt.name, { kind: "unreachable" });
          continue;
        }
        if (batch === null || typeof batch !== "object" || Array.isArray(batch)) {
          for (const rt of bucket) results.set(rt.name, { kind: "unreachable" });
          continue;
        }
        for (const rt of bucket) {
          const session = /** @type {string} */ (rt.session);
          const hasKey = batch instanceof Map ? batch.has(session) : Object.hasOwn(batch, session);
          if (hasKey) {
            observations.set(rt.name, (batch instanceof Map ? batch.get(session) : batch[session]) ?? null);
          } else {
            try {
              observations.set(rt.name, (await driver.status(session)) ?? null);
            } catch {
              results.set(rt.name, { kind: "unreachable" });
            }
          }
        }
      } else {
        for (const rt of bucket) {
          try {
            observations.set(rt.name, (await driver.status(/** @type {string} */ (rt.session))) ?? null);
          } catch {
            results.set(rt.name, { kind: "unreachable" });
          }
        }
      }
    }
  }
}

/**
 * @param {Context} context
 * @param {Map<string, RuntimeLane>} runtimes
 * @param {CarriedLane[]} carried
 * @returns {Promise<Map<string, LaneRead>>}
 */
async function performReadPass(context, runtimes, carried) {
  /** @type {Map<string, LaneRead>} */
  const results = new Map();
  /** @type {Map<string, AgentObservation | null>} */
  const observations = new Map();

  /** @type {RuntimeLane[]} */
  const initialLanes = [];
  for (const lane of carried) {
    if (lane.reached) continue;
    const rt = runtimes.get(lane.name);
    if (rt) initialLanes.push(rt);
  }
  await queryBatch(initialLanes, observations, results);

  /** @type {RuntimeLane[]} */
  const newlyAttached = [];
  for (const lane of carried) {
    if (lane.reached || results.has(lane.name)) continue;
    const rt = runtimes.get(lane.name);
    if (!rt || (observations.get(lane.name) ?? null) !== null) continue;

    let fresh = null;
    try {
      fresh = await readLane(rt.io, rt.worktree);
    } catch {
      results.set(lane.name, { kind: "unreachable" });
      continue;
    }
    if (fresh !== null) {
      let nextDriver = rt.driver;
      let nextIo = rt.io;
      const endpointChanged = fresh.mux !== rt.mux || fresh.host !== rt.host;
      if (endpointChanged) {
        try {
          nextDriver = await context.driverFor(fresh.mux);
          nextIo = await context.ioFor(fresh.host, fresh.mux);
        } catch {
          results.set(lane.name, { kind: "unreachable" });
          continue;
        }
      }
      const sessionChanged = fresh.session !== null && (fresh.session !== rt.session || endpointChanged);
      rt.driver = nextDriver;
      rt.io = nextIo;
      rt.mux = fresh.mux;
      rt.host = fresh.host;
      rt.worktree = fresh.worktree;
      rt.session = fresh.session;
      rt.launch = fresh.launch;
      if (sessionChanged) newlyAttached.push(rt);
    }
  }

  if (newlyAttached.length > 0) await queryBatch(newlyAttached, observations, results);

  for (const lane of carried) {
    if (lane.reached || results.has(lane.name)) continue;
    const rt = runtimes.get(lane.name);
    if (!rt || (observations.get(lane.name) ?? null) !== null) continue;
    try {
      const kind = await inspectPath(rt.io, rt.worktree);
      results.set(lane.name, kind === "missing" ? { kind: "gone", host: rt.host } : { kind: "no_agent" });
    } catch {
      results.set(lane.name, { kind: "unreachable" });
    }
  }

  for (const lane of carried) {
    if (lane.reached || results.has(lane.name)) continue;
    const rt = runtimes.get(lane.name);
    const seen = observations.get(lane.name) ?? null;
    if (!rt || seen === null) continue;
    try {
      const fence = await readSent(rt.io, rt.worktree);
      if (seen.state !== "unknown" || seen.changedAt !== null) rt.launch = null;
      results.set(lane.name, { kind: "live", seen, fence, launch: rt.launch, mux: rt.mux });
    } catch {
      results.set(lane.name, { kind: "unreachable" });
    }
  }

  return results;
}

/** @param {Context} context @param {Record<string, unknown>} args */
export async function runWait(context, args) {
  const timeoutMs = parseTimeoutMs(args.timeout);
  const rawStatus = args.status === undefined ? "done" : String(args.status);
  if (!VALID_STATUSES.has(/** @type {TargetStatus} */ (rawStatus))) {
    context.stderr.write(`Error: Invalid status '${rawStatus}'. Must be: working, waiting, done\n`);
    return 1;
  }

  const rawNames = Array.isArray(args.worktrees) ? args.worktrees : [];
  if (rawNames.length === 0) throw new UsageError("missing required argument <worktrees>");

  /** @type {string[]} */
  const names = [];
  const seenNames = new Set();
  for (const raw of rawNames) {
    const name = String(raw);
    if (!seenNames.has(name)) {
      seenNames.add(name);
      names.push(name);
    }
  }

  const clock = clockFor(context);
  const startMs = clock.nowMs();
  /** @type {Map<string, RuntimeLane>} */
  const runtimes = new Map();
  /** @type {CarriedLane[]} */
  const carriedLanes = [];

  try {
    for (const name of names) {
      const lane = await findLane(context, name);
      const driver = await context.driverFor(lane.mux);
      const io = await context.ioFor(lane.host, lane.mux);
      runtimes.set(name, {
        name, host: lane.host, mux: lane.mux, worktree: lane.worktree,
        session: lane.session, launch: lane.launch, io, driver,
      });
      carriedLanes.push({ name, seenAgent: false, reached: false });
    }
  } catch (err) {
    context.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  return runLoop(carriedLanes, (carried) => performReadPass(context, runtimes, carried), {
    clock,
    stderr: context.stderr,
    targetStatus: /** @type {TargetStatus} */ (rawStatus),
    any: Boolean(args.any),
    startMs,
    timeoutMs,
  });
}

/** @type {import("../types.mjs").Command} */
export const command = {
  name: "wait",
  aliases: [],
  summary: "Wait for agents to reach a target status",
  flags: [
    { long: "status", value: "STATUS", summary: "Target status to wait for (working, waiting, done)" },
    { long: "timeout", value: "TIMEOUT", summary: "Maximum wait time in seconds" },
    { long: "any", summary: "Return as soon as any lane reaches the target status" },
  ],
  positionals: [{ name: "worktrees", required: true, variadic: true }],
  subcommands: [],
  run: runWait,
};
