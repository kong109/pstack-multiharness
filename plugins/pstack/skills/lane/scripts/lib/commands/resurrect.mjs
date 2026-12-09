import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { resolveAgent } from "../agents.mjs";
import { LaneError } from "../errors.mjs";
import {
  inspectPath,
  mainWorktreeRoot,
  normalizeGitPath,
  resolveGitRelative,
} from "../git.mjs";
import { allLanes, projectOf, writeLane } from "../lanes.mjs";
import { startSession } from "../session.mjs";
import { preapprove } from "../trust.mjs";

/**
 * @typedef {import("../types.mjs").Config} Config
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {import("../types.mjs").Lane} Lane
 * @typedef {import("../types.mjs").LaneDriver} LaneDriver
 * @typedef {import("../types.mjs").SessionLayout} SessionLayout
 */

/**
 * @typedef {
 *   | { kind: "restore" }
 *   | { kind: "skip_already_open" }
 *   | { kind: "skip_main" }
 *   | { kind: "skip_unavailable", error: string }
 * } ResurrectAction
 */

/**
 * @typedef {{ lane: Lane, action: ResurrectAction }} ResurrectCandidate
 */

/**
 * @typedef {{
 *   local: ResurrectCandidate[],
 *   remote: ResurrectCandidate[],
 *   unreachable: string[],
 * }} ResurrectPlan
 */

/**
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * @param {unknown} err
 * @returns {string}
 */
function errorMessage(err) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * @param {string} targetPath
 * @returns {Promise<string>}
 */
async function canonicalPath(targetPath) {
  try {
    return normalizeGitPath(await realpath(targetPath));
  } catch {
    return normalizeGitPath(resolve(targetPath));
  }
}

/**
 * @param {string} a
 * @param {string} b
 * @returns {Promise<boolean>}
 */
async function samePath(a, b) {
  if (normalizeGitPath(resolve(a)) === normalizeGitPath(resolve(b))) return true;
  return (await canonicalPath(a)) === (await canonicalPath(b));
}

/**
 * @param {string | null | undefined} storedEpoch
 * @param {string | null | undefined} currentEpoch
 * @returns {boolean}
 */
export function serverLifecycleChanged(storedEpoch, currentEpoch) {
  return (
    typeof storedEpoch === "string" &&
    storedEpoch.length > 0 &&
    (currentEpoch === null || currentEpoch === undefined || currentEpoch !== storedEpoch)
  );
}

/**
 * @param {Lane["mux"]} id
 * @returns {string}
 */
function muxLabel(id) {
  return id === "rex" ? "Rex" : id;
}

/**
 * @param {Lane} lane
 * @returns {string}
 */
function formatCandidateLabel(lane) {
  return lane.host === "local" ? lane.handle : `${lane.handle}@${lane.host}`;
}

/**
 * @param {ResurrectAction} action
 * @param {Lane["mux"]} muxId
 * @returns {string}
 */
function formatActionStatus(action, muxId) {
  switch (action.kind) {
    case "restore":
      return "restoring";
    case "skip_already_open":
      return "skipping (already open)";
    case "skip_main":
      return "skipping (main worktree)";
    case "skip_unavailable":
      return `skipping (${muxLabel(muxId)} unavailable: ${action.error})`;
  }
}

/**
 * @param {Config} config
 * @param {Lane} lane
 * @returns {SessionLayout}
 */
export function buildResurrectLayout(config, lane) {
  const base = config.layout;
  const mode = lane.mode ?? base.mode;
  const sessionGrouping =
    lane.host !== "local" ||
    mode === "session" ||
    lane.parentSession !== null ||
    base.fromWindowsKey
      ? "none"
      : base.sessionGrouping;
  return {
    ...base,
    mode,
    promptFileOnly: false,
    sessionGrouping,
  };
}

/**
 * @param {Context} context
 * @param {Lane} lane
 * @param {boolean} isMain
 * @param {{
 *   hostErrors: Map<string, string>,
 *   serverErrors: Map<string, string>,
 *   cachedEpoch: (driver: LaneDriver, mux: Lane["mux"], muxHost: string | null) => Promise<string | null>,
 * }} caches
 * @returns {Promise<ResurrectAction | null>}
 */
async function classifyLane(context, lane, isMain, { hostErrors, serverErrors, cachedEpoch }) {
  const hostKey = `${lane.mux}\0${lane.host}`;
  const cachedHostErr = hostErrors.get(hostKey);
  if (cachedHostErr !== undefined) {
    return { kind: "skip_unavailable", error: cachedHostErr };
  }

  /** @type {LaneDriver} */
  let driver;
  /** @type {string | null} */
  let muxHost;
  try {
    driver = await context.driverFor(lane.mux);
    muxHost = await context.hostName(lane.host, lane.mux);
  } catch (err) {
    const msg = errorMessage(err);
    hostErrors.set(hostKey, msg);
    return { kind: "skip_unavailable", error: msg };
  }

  const serverKey = `${lane.mux}\0${muxHost ?? ""}`;
  const cachedServerErr = serverErrors.get(serverKey);
  if (cachedServerErr !== undefined) {
    return { kind: "skip_unavailable", error: cachedServerErr };
  }

  /** @type {string | null} */
  let currentEpoch;
  try {
    currentEpoch = await cachedEpoch(driver, lane.mux, muxHost);
  } catch (err) {
    const msg = errorMessage(err);
    serverErrors.set(serverKey, msg);
    return { kind: "skip_unavailable", error: msg };
  }

  try {
    if (await driver.alive(/** @type {string} */ (lane.session))) {
      return isMain ? { kind: "skip_main" } : { kind: "skip_already_open" };
    }
  } catch (err) {
    return { kind: "skip_unavailable", error: errorMessage(err) };
  }

  if (!serverLifecycleChanged(lane.epoch, currentEpoch)) {
    return null;
  }
  return isMain ? { kind: "skip_main" } : { kind: "restore" };
}

/**
 * @param {Context} context
 * @param {{ mainRoot: string, project: string }} opts
 * @returns {Promise<ResurrectPlan>}
 */
export async function planResurrect(context, { mainRoot, project }) {
  const { lanes, unreachable } = await allLanes(context, { project });

  /** @type {Map<string, string>} */
  const hostErrors = new Map();
  /** @type {Map<string, string>} */
  const serverErrors = new Map();
  /** @type {Map<string, string | null>} */
  const epochs = new Map();

  /**
   * @param {LaneDriver} driver
   * @param {Lane["mux"]} mux
   * @param {string | null} muxHost
   * @returns {Promise<string | null>}
   */
  const cachedEpoch = async (driver, mux, muxHost) => {
    const key = `${mux}\0${muxHost ?? ""}`;
    if (epochs.has(key)) {
      return epochs.get(key) ?? null;
    }
    const value = await driver.epoch(muxHost);
    epochs.set(key, value);
    return value;
  };

  /** @type {ResurrectCandidate[]} */
  const local = [];
  /** @type {ResurrectCandidate[]} */
  const remote = [];

  for (const lane of lanes) {
    if (
      lane.headless === true ||
      lane.homecoming?.stage === "merged" ||
      lane.homecoming?.stage === "pulled" ||
      typeof lane.session !== "string" ||
      lane.session.length === 0
    ) {
      continue;
    }

    const isMain = lane.host === "local" && (await samePath(lane.worktree, mainRoot));
    const action = await classifyLane(context, lane, isMain, {
      hostErrors,
      serverErrors,
      cachedEpoch,
    });
    if (action === null) continue;

    const candidate = { lane, action };
    if (lane.host === "local") {
      local.push(candidate);
    } else {
      remote.push(candidate);
    }
  }

  local.sort(
    (a, b) =>
      compareAscii(a.lane.handle, b.lane.handle) ||
      compareAscii(a.lane.worktree, b.lane.worktree),
  );
  remote.sort(
    (a, b) =>
      compareAscii(a.lane.handle, b.lane.handle) ||
      compareAscii(a.lane.host, b.lane.host) ||
      compareAscii(a.lane.worktree, b.lane.worktree),
  );

  return {
    local,
    remote,
    unreachable: [...unreachable].sort(compareAscii),
  };
}

/** @type {import("../types.mjs").Command} */
export const command = {
  name: "resurrect",
  aliases: [],
  summary: "Restore a lane's multiplexer session and resume its agent.",
  flags: [
    {
      long: "dry-run",
      summary: "Show what would be restored without doing it",
    },
  ],
  positionals: [],
  subcommands: [],
  async run(context, args) {
    const dryRun = Boolean(args.flags?.["dry-run"]);
    const mainRoot = await mainWorktreeRoot(context.local, context.cwd);
    const project = await projectOf(context.local, mainRoot);
    const config = await context.config();
    const plan = await planResurrect(context, { mainRoot, project });

    for (const host of plan.unreachable) {
      context.stderr.write(`warning: host '${host}' is unreachable; its lanes were skipped\n`);
    }

    const allCandidates = [...plan.local, ...plan.remote];
    if (allCandidates.length === 0) {
      context.stdout.write("No agent state files found. Nothing to restore.\n");
      return 0;
    }

    for (const candidate of allCandidates) {
      const label = formatCandidateLabel(candidate.lane);
      const status = formatActionStatus(candidate.action, candidate.lane.mux);
      context.stdout.write(`  ${label.padEnd(20)} -> ${status}\n`);
    }

    const toRestore = allCandidates.filter((c) => c.action.kind === "restore");
    if (toRestore.length === 0) {
      context.stdout.write("\nNothing to restore.\n");
      return 0;
    }

    if (dryRun) {
      context.stdout.write(`\nDry run: would restore ${toRestore.length} worktree(s)\n`);
      return 0;
    }

    /** @type {string[]} */
    const restored = [];
    /** @type {string[]} */
    const failed = [];

    for (const { lane } of toRestore) {
      try {
        const driver = await context.driverFor(lane.mux);
        const io = await context.ioFor(lane.host, lane.mux);
        const muxHost = await context.hostName(lane.host, lane.mux);

        let effectiveWorkingDir = lane.worktree;
        const relDir = config.location?.relDir;
        if (typeof relDir === "string" && relDir.length > 0) {
          const subDir = resolveGitRelative(lane.worktree, relDir);
          const inspected = await inspectPath(io, subDir);
          if (inspected === "empty" || inspected === "nonempty") {
            effectiveWorkingDir = subDir;
          }
        }

        const trustRepo =
          lane.host === "local"
            ? mainRoot
            : await mainWorktreeRoot(io, lane.worktree).catch(() => lane.worktree);

        const agentName = lane.agent ?? config.agent;
        const agentOpts = { resume: true, env: context.env };
        const agentLaunch =
          typeof agentName === "string" && agentName.trim().length > 0
            ? resolveAgent(config.agents, agentName, agentOpts)
            : null;

        if (agentLaunch !== null) {
          const warnings = await preapprove(io, {
            kind: agentLaunch.kind,
            repo: trustRepo,
            worktree: lane.worktree,
            workingDir: effectiveWorkingDir,
            env:
              lane.host !== "local"
                ? { ...agentLaunch.env }
                : { ...context.env, ...agentLaunch.env },
          });
          for (const warning of warnings) {
            context.stderr.write(`warning: ${warning}\n`);
          }
        }

        let newEpoch = await driver.epoch(muxHost);
        const layout = buildResurrectLayout(config, lane);
        const { session, launch } = await startSession(driver, io, {
          host: muxHost,
          name: lane.target ?? lane.handle,
          cwd: effectiveWorkingDir,
          worktree: lane.worktree,
          launch: agentLaunch,
          agents: config.agents,
          agentOpts,
          brief: null,
          layout,
          runCommands: true,
          focus: false,
          project: lane.project,
          now: context.now,
        });
        if (newEpoch === null) {
          try {
            newEpoch = await driver.epoch(muxHost);
          } catch {
            newEpoch = null;
          }
        }

        await writeLane(io, {
          ...lane,
          session,
          launch,
          epoch: newEpoch,
          extraWindows: [],
          headless: false,
          mode: layout.mode,
          target: lane.target,
          parentSession: layout.mode === "window" ? lane.parentSession : null,
        });

        restored.push(formatCandidateLabel(lane));
      } catch (err) {
        context.stderr.write(`  Failed to restore '${lane.handle}': ${errorMessage(err)}\n`);
        failed.push(lane.handle);
      }
    }

    if (restored.length > 0) {
      context.stdout.write(`\n✓ Restored ${restored.length} worktree(s): ${restored.join(", ")}\n`);
    }

    if (failed.length > 0) {
      context.stderr.write(`✗ Failed to restore ${failed.length} worktree(s): ${failed.join(", ")}\n`);
      throw new LaneError("error", `Failed to restore ${failed.length} worktree(s)`);
    }

    return 0;
  },
};
