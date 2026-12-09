import { realpathSync } from "node:fs";
import { UsageError } from "../cli.mjs";
import { LaneError } from "../errors.mjs";
import {
  currentBranch,
  defaultBranch,
  isClean,
  isMerged,
  mainWorktreeRoot,
  normalizeGitPath,
  probeGitDir,
  worktreeList,
} from "../git.mjs";
import { allLanes, findLane, projectOf } from "../lanes.mjs";
import { formatElapsed, laneStatus } from "../status.mjs";

/**
 * @typedef {import("../types.mjs").AgentObservation} AgentObservation
 * @typedef {import("../types.mjs").Command} Command
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {import("../types.mjs").Lane} Lane
 * @typedef {{
 *   has_staged: boolean,
 *   has_unstaged: boolean,
 *   has_unmerged_commits: boolean,
 * }} GitStatus
 * @typedef {{
 *   target: string,
 *   code: "target_resolution_failed",
 *   message: string,
 * }} TargetError
 * @typedef {{
 *   repository: string | null,
 *   all: boolean,
 *   targets: string[],
 *   lanes: Lane[],
 *   targetErrors: TargetError[],
 *   unreachable: Set<string>,
 * }} ResolvedScope
 * @typedef {{
 *   worktree: string,
 *   branch: string,
 *   project: string,
 *   status: "working" | "waiting" | "done" | "stalled" | "-",
 *   elapsed_secs: number | null,
 *   title: string | null,
 *   pane_id: string,
 *   workdir: string,
 *   agent_kind: string | null,
 *   host: string,
 *   mux: Lane["mux"],
 *   session: string | null,
 *   window_name: string,
 *   updated_ts: number | null,
 *   git?: GitStatus,
 * }} StatusEntry
 */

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
 * @param {Map<string, AgentObservation | null> | Record<string, AgentObservation | null>} batch
 * @param {string} session
 * @returns {AgentObservation | null}
 */
function readBatchObservation(batch, session) {
  if (batch instanceof Map) {
    return batch.has(session) ? (batch.get(session) ?? null) : null;
  }
  if (batch && typeof batch === "object" && Object.hasOwn(batch, session)) {
    return batch[session] ?? null;
  }
  return null;
}

/**
 * @param {AgentObservation} seen
 * @param {Lane["launch"]} launch
 * @param {Date} now
 * @returns {number | null}
 */
function computeElapsedSecs(seen, launch, now) {
  if (seen.changedAt !== null) {
    const changedMs = parseTimestampMs(seen.changedAt);
    const hostNowMs = parseTimestampMs(seen.now);
    if (changedMs === null || hostNowMs === null) return null;
    return Math.max(0, Math.floor((hostNowMs - changedMs) / 1000));
  }
  if (launch?.at) {
    const launchMs = parseTimestampMs(launch.at);
    if (launchMs === null) return null;
    return Math.max(0, Math.floor((now.getTime() - launchMs) / 1000));
  }
  return null;
}

/**
 * @param {string} p
 * @returns {string}
 */
function canonLocalPath(p) {
  try {
    return normalizeGitPath(realpathSync(p));
  } catch {
    return normalizeGitPath(p);
  }
}

/**
 * @param {string} message
 * @returns {string[] | null}
 */
function parseUnreachableHosts(message) {
  const single = /^Cannot reach '([^']+)' for lane '/.exec(message);
  if (single) return [single[1]];
  const multi = /^Cannot reach host\(s\) (.+) while looking up '/.exec(message);
  if (multi) {
    const hosts = multi[1]
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    return hosts.length > 0 ? hosts : null;
  }
  return null;
}

/**
 * @param {Context} context
 * @param {{ all: boolean, worktrees: string[] }} opts
 * @returns {Promise<ResolvedScope>}
 */
async function resolveScope(context, { all, worktrees }) {
  const inRepo = (await probeGitDir(context.local, context.cwd)) !== null;

  if (worktrees.length === 0) {
    if (!all && inRepo) {
      const project = await projectOf(context.local, context.cwd);
      const repository = await mainWorktreeRoot(context.local, context.cwd);
      const [{ lanes, unreachable }, cloneWorktrees] = await Promise.all([
        allLanes(context, { project }),
        worktreeList(context.local, repository),
      ]);
      const clonePaths = new Set(
        cloneWorktrees.filter((wt) => !wt.bare).map((wt) => canonLocalPath(wt.path)),
      );
      const scopedLanes = lanes.filter(
        (lane) => lane.host !== "local" || clonePaths.has(canonLocalPath(lane.worktree)),
      );
      return {
        repository,
        all,
        targets: [],
        lanes: scopedLanes,
        targetErrors: [],
        unreachable: new Set(unreachable),
      };
    }

    const { lanes, unreachable } = await allLanes(context, {});
    return {
      repository: null,
      all,
      targets: [],
      lanes,
      targetErrors: [],
      unreachable: new Set(unreachable),
    };
  }

  const repository = inRepo ? await mainWorktreeRoot(context.local, context.cwd) : null;
  /** @type {Lane[]} */
  const lanes = [];
  /** @type {TargetError[]} */
  const targetErrors = [];
  /** @type {Set<string>} */
  const unreachable = new Set();

  for (const name of worktrees) {
    try {
      lanes.push(await findLane(context, name));
    } catch (err) {
      if (err instanceof LaneError) {
        if (err.kind === "error") {
          const hosts = parseUnreachableHosts(err.message);
          if (hosts) {
            for (const host of hosts) unreachable.add(host);
            continue;
          }
        }
        targetErrors.push({
          target: name,
          code: "target_resolution_failed",
          message: err.message,
        });
        continue;
      }
      throw err;
    }
  }

  return {
    repository,
    all,
    targets: worktrees,
    lanes,
    targetErrors,
    unreachable,
  };
}

/**
 * @param {Context} context
 * @param {Lane[]} lanes
 * @param {Set<string>} unreachable
 * @returns {Promise<Map<Lane, AgentObservation>>}
 */
async function observeLanes(context, lanes, unreachable) {
  /** @type {Map<string, { mux: Lane["mux"], host: string, lanes: Array<Lane & { session: string }> }>} */
  const groups = new Map();

  for (const lane of lanes) {
    if (typeof lane.session !== "string" || lane.session.length === 0) continue;
    const key = `${lane.mux}\0${lane.host}`;
    let group = groups.get(key);
    if (!group) {
      group = { mux: lane.mux, host: lane.host, lanes: [] };
      groups.set(key, group);
    }
    group.lanes.push(/** @type {Lane & { session: string }} */ (lane));
  }

  /** @type {Map<Lane, AgentObservation>} */
  const observations = new Map();

  for (const group of groups.values()) {
    try {
      const driver = await context.driverFor(group.mux);
      if (typeof driver.statusMany === "function") {
        const sessions = [...new Set(group.lanes.map((lane) => lane.session))];
        const batch = await driver.statusMany(sessions);
        for (const lane of group.lanes) {
          const seen = readBatchObservation(batch, lane.session);
          if (seen !== null) {
            observations.set(lane, seen);
          }
        }
      } else {
        for (const lane of group.lanes) {
          const seen = await driver.status(lane.session);
          if (seen !== null) {
            observations.set(lane, seen);
          }
        }
      }
    } catch {
      unreachable.add(group.host);
    }
  }

  return observations;
}

/**
 * @param {Context} context
 * @param {Lane} lane
 * @param {string | null} branch
 * @returns {Promise<GitStatus | undefined>}
 */
async function inspectGitStatus(context, lane, branch) {
  try {
    const clean = await isClean(context.local, lane.worktree);
    let hasUnmerged = false;
    if (branch !== null) {
      const mainBranch = await defaultBranch(context.local, lane.worktree);
      const merged = await isMerged(context.local, lane.worktree, { branch, into: mainBranch });
      hasUnmerged = !merged;
    }
    return {
      has_staged: clean.staged.length > 0,
      has_unstaged: clean.unstaged.length > 0,
      has_unmerged_commits: hasUnmerged,
    };
  } catch {
    return undefined;
  }
}

/**
 * @param {GitStatus | undefined} git
 * @returns {string}
 */
function formatGitCell(git) {
  if (!git) return "-";
  const flags = [];
  if (git.has_staged) flags.push("staged");
  if (git.has_unstaged) flags.push("unstaged");
  if (git.has_unmerged_commits) flags.push("unmerged");
  return flags.length > 0 ? flags.join(",") : "clean";
}

/**
 * @param {StatusEntry} entry
 * @returns {string}
 */
function formatWorktreeCell(entry) {
  const label = entry.host === "local" ? entry.worktree : `${entry.worktree}@${entry.host}`;
  return entry.branch !== entry.worktree ? `${label} (${entry.branch})` : label;
}

/**
 * @param {StatusEntry[]} entries
 * @param {{ repository: string | null, includeGit: boolean }} opts
 * @returns {string}
 */
function formatTable(entries, { repository, includeGit }) {
  const projects = new Set(entries.map((entry) => entry.project));
  const showProject = repository === null || projects.size > 1;
  const showSession = showProject && entries.some((entry) => entry.session !== entry.project);

  /** @type {Array<{ header: string, value: (entry: StatusEntry) => string }>} */
  const columns = [];
  if (showProject) {
    columns.push({ header: "PROJECT", value: (entry) => entry.project });
  }
  if (showSession) {
    columns.push({ header: "SESSION", value: (entry) => entry.session ?? "-" });
  }
  columns.push(
    { header: "WORKTREE", value: formatWorktreeCell },
    { header: "STATUS", value: (entry) => entry.status },
    {
      header: "ELAPSED",
      value: (entry) =>
        entry.elapsed_secs !== null ? formatElapsed(entry.elapsed_secs * 1000, "coarse") : "-",
    },
  );
  if (includeGit) {
    columns.push({ header: "GIT", value: (entry) => formatGitCell(entry.git) });
  }
  columns.push({ header: "TITLE", value: (entry) => entry.title ?? "-" });

  const rows = [
    columns.map((col) => col.header),
    ...entries.map((entry) => columns.map((col) => col.value(entry))),
  ];
  const widths = columns.map((_, colIdx) =>
    rows.reduce((max, row) => Math.max(max, row[colIdx].length), 0),
  );

  return (
    rows
      .map((row) => row.map((cell, colIdx) => cell.padEnd(widths[colIdx] + 1)).join(" "))
      .join("\n") + "\n"
  );
}

/** @type {Command} */
export const command = {
  name: "status",
  aliases: [],
  summary: "Query agent status for worktrees",
  flags: [
    { long: "json", summary: "Emit pretty-printed JSON instead of the text table" },
    { long: "all", summary: "Report active lanes across all repositories" },
    { long: "git", summary: "Include git status for each reported lane" },
  ],
  positionals: [{ name: "worktrees", required: false, variadic: true }],
  async run(context, args) {
    const json = Boolean(args.json);
    const all = Boolean(args.all);
    const includeGit = Boolean(args.git);
    const worktrees = Array.isArray(args.worktrees) ? /** @type {string[]} */ (args.worktrees) : [];

    if (all && worktrees.length > 0) {
      throw new UsageError("--all cannot be used with worktree arguments");
    }

    const scope = await resolveScope(context, { all, worktrees });
    const observations = await observeLanes(context, scope.lanes, scope.unreachable);
    const now = context.now();

    /** @type {StatusEntry[]} */
    const entries = [];
    for (const lane of scope.lanes) {
      const seen = observations.get(lane);
      if (!seen || typeof lane.session !== "string") continue;

      const status = laneStatus(seen, lane.launch, now) ?? "-";
      const elapsedSecs = computeElapsedSecs(seen, lane.launch, now);
      const title = typeof seen.title === "string" && seen.title.length > 0 ? seen.title : null;
      const activeMs = parseTimestampMs(seen.activeAt);
      const updatedTs = activeMs !== null ? Math.floor(activeMs / 1000) : null;

      let branch = lane.branch;
      /** @type {string | null} */
      let gitBranch = lane.branch;
      let branchProbeFailed = false;
      if (lane.host === "local") {
        try {
          const live = await currentBranch(context.local, lane.worktree);
          if (live !== null && live.length > 0) {
            branch = live;
            gitBranch = live;
          } else {
            branch = "(detached)";
            gitBranch = null;
          }
        } catch {
          branchProbeFailed = true;
        }
      }

      /** @type {StatusEntry} */
      const entry = {
        worktree: lane.handle,
        branch,
        project: lane.project,
        status,
        elapsed_secs: elapsedSecs,
        title,
        pane_id: lane.session,
        workdir: lane.worktree,
        agent_kind: lane.agent ?? seen.app ?? null,
        host: lane.host,
        mux: lane.mux,
        session: lane.parentSession ?? null,
        window_name: lane.target ?? lane.handle,
        updated_ts: updatedTs,
      };
      if (includeGit && lane.host === "local" && !branchProbeFailed) {
        const git = await inspectGitStatus(context, lane, gitBranch);
        if (git) {
          entry.git = git;
        }
      }
      entries.push(entry);
    }

    const unreachable = [...scope.unreachable].sort();

    if (json) {
      const backend = entries[0]?.mux ?? scope.lanes[0]?.mux ?? "rex";
      const output = {
        context: {
          backend,
          instance: "",
        },
        scope: {
          repository: scope.repository,
          all: scope.all,
          targets: scope.targets,
        },
        agents: entries,
        target_errors: scope.targetErrors,
        unreachable,
      };
      context.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    } else {
      for (const err of scope.targetErrors) {
        context.stderr.write(`${err.target}: ${err.message}\n`);
      }
      if (unreachable.length > 0) {
        context.stderr.write(`Unreachable host(s): ${unreachable.join(", ")}\n`);
      }
      if (entries.length === 0) {
        if (scope.targetErrors.length === 0) {
          context.stdout.write("No active agents\n");
        }
      } else {
        context.stdout.write(formatTable(entries, { repository: scope.repository, includeGit }));
      }
    }

    if (scope.targetErrors.length > 0) {
      throw new LaneError(
        "error",
        `failed to resolve ${scope.targetErrors.length} status target(s)`,
      );
    }

    return 0;
  },
};
