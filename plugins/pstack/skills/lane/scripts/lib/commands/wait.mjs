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
 * @typedef {{ name: string, host: string, mux: Lane["mux"], seenAgent: boolean, reached: boolean }} CarriedLane
 * @typedef {{ targetStatus: TargetStatus, any: boolean, startMs: number, lanes: CarriedLane[] }} CarriedState
 * @typedef {| { kind: "live", seen: AgentObservation, fence: SentTurn | null, launch: Lane["launch"] } | { kind: "no_agent" } | { kind: "gone" } | { kind: "unreachable" }} LaneRead
 * @typedef {{ name: string, host: string, mux: Lane["mux"], worktree: string, session: string | null, launch: Lane["launch"], io: Io, driver: LaneDriver, fenceLoadedForSession: string | null, fence: SentTurn | null }} RuntimeLane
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

/** @param {Map<string, AgentObservation | null> | Record<string, AgentObservation | null>} batch @param {string} session */
function batchHasKey(batch, session) {
  return batch instanceof Map ? batch.has(session) : Object.hasOwn(batch, session);
}

/** @param {Map<string, AgentObservation | null> | Record<string, AgentObservation | null>} batch @param {string} session */
function batchGetValue(batch, session) {
  return (batch instanceof Map ? batch.get(session) : batch[session]) ?? null;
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
 * @param {CarriedState} carried
 * @param {Map<string, LaneRead> | Record<string, LaneRead>} pass
 * @param {Date | number} now
 */
export function decide(carried, pass, now) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const elapsed = formatElapsed(Math.max(0, nowDate.getTime() - carried.startMs), "precise");
  /** @type {string[]} */
  const lines = [];
  /** @type {CarriedLane | null} */
  let exitedLane = null;
  /** @type {CarriedLane | null} */
  let stalledLane = null;

  const nextLanes = carried.lanes.map((lane) => {
    if (lane.reached) return lane;
    const read = pass instanceof Map ? pass.get(lane.name) : pass?.[lane.name];
    if (!read || read.kind === "unreachable") return lane;

    if (read.kind === "gone") {
      const label = lane.host === "local" ? "merged" : "removed";
      lines.push(`${lane.name}: ${label} (${elapsed})\n`);
      return { ...lane, reached: true };
    }
    if (read.kind === "no_agent") {
      if (lane.seenAgent && exitedLane === null) exitedLane = lane;
      return lane;
    }

    const nextLane = lane.seenAgent ? lane : { ...lane, seenAgent: true };
    const effectiveFence = read.fence !== null && fenceLapsed(read.fence, nowDate) ? null : read.fence;
    const status = laneStatus(read.seen, lane.mux === "tmux" ? null : read.launch, nowDate);

    if (status === carried.targetStatus && fenceAdmits(effectiveFence, read.seen)) {
      lines.push(`${lane.name}: ${status} (${elapsed})\n`);
      return { ...nextLane, reached: true };
    }
    if (lane.mux !== "tmux" && status === "stalled" && stalledLane === null) {
      stalledLane = nextLane;
    }
    return nextLane;
  });

  const nextCarried = { ...carried, lanes: nextLanes };
  const progress = lines.join("");
  const done = carried.any ? nextLanes.some((l) => l.reached) : nextLanes.every((l) => l.reached);

  if (done) return { exit: { code: 0, text: progress }, output: "", carried: nextCarried };
  if (exitedLane !== null) {
    const name = /** @type {CarriedLane} */ (exitedLane).name;
    return { exit: { code: 3, text: `${progress}${name}: agent exited unexpectedly\n` }, output: "", carried: nextCarried };
  }
  if (stalledLane !== null) {
    const name = /** @type {CarriedLane} */ (stalledLane).name;
    return {
      exit: {
        code: 4,
        text: `${progress}${name}: stalled: no status hook 30s after launch. Run \`lane capture ${name}\` to see its screen, and answer any prompt with \`lane send ${name}\`.\n`,
      },
      output: "",
      carried: nextCarried,
    };
  }
  return { exit: null, output: progress, carried: nextCarried };
}

/**
 * Run the poll-only wait loop until `decide` exits or the deadline passes.
 * @param {CarriedState} initialCarried
 * @param {(carried: CarriedState) => Promise<Map<string, LaneRead> | Record<string, LaneRead>>} readPass
 * @param {{ clock: WaitClock, stderr: { write(text: string): void }, timeoutMs?: number, pollIntervalMs?: number }} opts
 */
export async function runLoop(initialCarried, readPass, opts) {
  const { clock, stderr, timeoutMs } = opts;
  const pollIntervalMs = opts.pollIntervalMs ?? POLL_INTERVAL_MS.wait;
  const deadlineMs = timeoutMs === undefined ? Infinity : clock.nowMs() + timeoutMs;
  let carried = initialCarried;

  while (true) {
    if (timeoutMs !== undefined && clock.nowMs() >= deadlineMs) {
      const remaining = carried.lanes.filter((l) => !l.reached).map((l) => l.name);
      stderr.write(`Timeout waiting for: ${remaining.join(", ")}\n`);
      return 1;
    }

    const pass = await readPass(carried);
    const res = decide(carried, pass, new Date(clock.wallNowMs()));
    carried = res.carried;

    if (res.exit !== null) {
      if (res.exit.text) stderr.write(res.exit.text);
      return res.exit.code;
    }
    if (res.output) stderr.write(res.output);

    if (timeoutMs !== undefined) {
      const remainingMs = deadlineMs - clock.nowMs();
      if (remainingMs <= 0) continue;
      await clock.sleep(Math.min(pollIntervalMs, remainingMs));
    } else {
      await clock.sleep(pollIntervalMs);
    }
  }
}

/**
 * @param {Map<string, RuntimeLane>} runtimes
 * @param {CarriedState} carried
 * @returns {Promise<Map<string, LaneRead>>}
 */
async function performReadPass(context, runtimes, carried) {
  /** @type {Map<string, LaneRead>} */
  const results = new Map();
  /** @type {Map<string, AgentObservation | null>} */
  const observations = new Map();
  /** @type {Map<LaneDriver, Map<string, RuntimeLane[]>>} */
  const groups = new Map();

  for (const lane of carried.lanes) {
    if (lane.reached) continue;
    const rt = runtimes.get(lane.name);
    if (!rt) continue;
    if (rt.session === null) {
      observations.set(lane.name, null);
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
          if (batchHasKey(batch, session)) {
            observations.set(rt.name, batchGetValue(batch, session));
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

  for (const lane of carried.lanes) {
    if (lane.reached || results.has(lane.name)) continue;
    const rt = runtimes.get(lane.name);
    if (!rt) continue;
    let seen = observations.get(lane.name) ?? null;

    if (seen === null && (rt.session === null || !lane.seenAgent)) {
      let fresh = null;
      try {
        fresh = await readLane(rt.io, rt.worktree);
      } catch {
        results.set(lane.name, { kind: "unreachable" });
        continue;
      }
      if (fresh !== null && fresh.session !== null && fresh.session !== rt.session) {
        if (fresh.mux !== rt.mux || fresh.host !== rt.host) {
          try {
            rt.driver = await context.driverFor(fresh.mux);
            rt.io = await context.ioFor(fresh.host, fresh.mux);
            rt.mux = fresh.mux;
            rt.host = fresh.host;
          } catch {
            results.set(lane.name, { kind: "unreachable" });
            continue;
          }
        }
        rt.session = fresh.session;
        rt.launch = fresh.launch;
        rt.fenceLoadedForSession = null;
        try {
          seen = (await rt.driver.status(rt.session)) ?? null;
          observations.set(lane.name, seen);
        } catch {
          results.set(lane.name, { kind: "unreachable" });
          continue;
        }
      }
    }

    if (seen === null) {
      try {
        const kind = await inspectPath(rt.io, rt.worktree);
        results.set(lane.name, kind === "missing" ? { kind: "gone" } : { kind: "no_agent" });
      } catch {
        results.set(lane.name, { kind: "unreachable" });
      }
    }
  }

  for (const lane of carried.lanes) {
    if (lane.reached || results.has(lane.name)) continue;
    const rt = runtimes.get(lane.name);
    const seen = observations.get(lane.name) ?? null;
    if (!rt || seen === null) continue;
    if (rt.fenceLoadedForSession !== rt.session) {
      try {
        rt.fence = await readSent(rt.io, rt.worktree);
        rt.fenceLoadedForSession = rt.session;
      } catch {
        results.set(lane.name, { kind: "unreachable" });
        continue;
      }
    }
    results.set(lane.name, { kind: "live", seen, fence: rt.fence, launch: rt.launch });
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
        name,
        host: lane.host,
        mux: lane.mux,
        worktree: lane.worktree,
        session: lane.session,
        launch: lane.launch,
        io,
        driver,
        fenceLoadedForSession: null,
        fence: null,
      });
      carriedLanes.push({ name, host: lane.host, mux: lane.mux, seenAgent: false, reached: false });
    }
  } catch (err) {
    context.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  const clock = clockFor(context);
  /** @type {CarriedState} */
  const initialCarried = {
    targetStatus: /** @type {TargetStatus} */ (rawStatus),
    any: Boolean(args.any),
    startMs: clock.wallNowMs(),
    lanes: carriedLanes,
  };

  return runLoop(initialCarried, (carried) => performReadPass(context, runtimes, carried), {
    clock,
    stderr: context.stderr,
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
