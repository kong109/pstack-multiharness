import { realpath } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { LaneError } from "../errors.mjs";
import {
  currentBranch,
  defaultBranch,
  ensurePushed,
  fetchRemote,
  inspectPath,
  localBranchExists,
  mainWorktreeRoot,
  normalizeGitPath,
  probeGitDir,
  rebaseOnto,
} from "../git.mjs";
import {
  allLanes,
  findLane,
  findTarget,
  listLanes,
  listPointers,
  projectOf,
  worktreePath,
} from "../lanes.mjs";

/**
 * @typedef {import("../types.mjs").Config} Config
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {import("../types.mjs").Lane} Lane
 * @typedef {import("../types.mjs").Target} Target
 */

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
 * Check whether `worktree` has unmerged index entries (`git ls-files -u`).
 *
 * @param {import("../types.mjs").Io} io
 * @param {string} worktree
 * @returns {Promise<boolean>}
 */
export async function hasUnmergedEntries(io, worktree) {
  const res = await io.exec(["git", "--no-optional-locks", "-C", worktree, "ls-files", "-u"]);
  return res.code === 0 && res.stdout.trim().length > 0;
}

/**
 * Determine from repository state whether a rebase stopped on a conflict
 * (unmerged index entries or active `rebase-merge` / `rebase-apply` state).
 *
 * @param {import("../types.mjs").Io} io
 * @param {string} worktree
 * @returns {Promise<boolean>}
 */
export async function hasRebaseConflict(io, worktree) {
  if (await hasUnmergedEntries(io, worktree)) return true;
  const dir = await probeGitDir(io, worktree);
  if (!dir) return false;
  if ((await inspectPath(io, `${dir}/rebase-merge`)) !== "missing") return true;
  return (await inspectPath(io, `${dir}/rebase-apply`)) !== "missing";
}

/**
 * @param {string} worktree
 * @returns {LaneError}
 */
function rebaseConflictError(worktree) {
  return new LaneError(
    "error",
    `Rebase failed, likely due to conflicts.\n\nPlease resolve them manually inside the worktree at '${worktree}'.\nThen, run 'git rebase --continue' to proceed or 'git rebase --abort' to cancel.`,
  );
}

/**
 * @param {string} laneProject
 * @param {string} projectPart
 * @param {string | null} currentProject
 * @param {string | null} mainRootBase
 * @returns {boolean}
 */
function projectMatches(laneProject, projectPart, currentProject, mainRootBase) {
  if (laneProject === projectPart) return true;
  if (
    laneProject.includes("/") &&
    laneProject.slice(laneProject.lastIndexOf("/") + 1) === projectPart
  ) {
    return true;
  }
  if (
    currentProject &&
    laneProject === currentProject &&
    mainRootBase &&
    mainRootBase === projectPart
  ) {
    return true;
  }
  return false;
}

/**
 * @param {Lane[]} lanes
 * @param {string} name
 * @param {string | null} currentProject
 * @param {string | null} mainRootBase
 * @returns {Lane | null}
 */
function matchPulledLane(lanes, name, currentProject, mainRootBase) {
  const pulled = lanes.filter((l) => l.host !== "local" && l.homecoming?.stage === "pulled");
  let matches;
  if (name.includes(":")) {
    const colonIdx = name.indexOf(":");
    const proj = name.slice(0, colonIdx);
    const rest = name.slice(colonIdx + 1);
    matches = pulled.filter(
      (l) =>
        projectMatches(l.project, proj, currentProject, mainRootBase) &&
        (l.handle === rest || l.branch === rest),
    );
  } else {
    matches = pulled.filter(
      (l) =>
        (currentProject === null || l.project === currentProject) &&
        (l.handle === name || l.branch === name),
    );
  }
  if (matches.length > 1) {
    throw new LaneError("ambiguous", `Ambiguous target '${name}'`);
  }
  return matches[0] ?? null;
}

/**
 * Resolve a `merge` or `rebase` target selector against local worktrees, remote lanes,
 * pulled homecoming records, and unreachable-host pointers.
 * Every lookup stays within the current project unless the selector explicitly names another.
 *
 * @param {Context} context
 * @param {string | null} name
 * @param {{ action: "merge" | "rebase", config?: Config }} opts
 * @returns {Promise<Target>}
 */
export async function resolveCommandTarget(context, name, opts) {
  const { action } = opts;
  const isQualified = name !== null && name.includes(":");

  let cwdMainRoot = null;
  let currentProject = null;
  let mainRootBase = null;
  if (await probeGitDir(context.local, context.cwd)) {
    try {
      cwdMainRoot = await mainWorktreeRoot(context.local, context.cwd);
      currentProject = await projectOf(context.local, cwdMainRoot);
      mainRootBase = basename(normalizeGitPath(cwdMainRoot));
    } catch {}
  }

  /** @type {Target | null} */
  let target = null;

  if (currentProject !== null && cwdMainRoot !== null && name !== null && !isQualified) {
    const localItems = await listLanes(context.local, cwdMainRoot, { host: "local" });
    const { lanes: projLanes, unreachable } = await allLanes(context, {
      project: currentProject,
      pulled: true,
    });

    /** @type {Map<string, Lane>} */
    const trackedByKey = new Map();
    for (const l of projLanes) {
      const key = `${l.host}\0${normalizeGitPath(l.worktree)}`;
      trackedByKey.set(key, l);
    }
    for (const item of localItems) {
      if (item.foreign || !item.lane) continue;
      const key = `local\0${normalizeGitPath(item.worktree)}`;
      if (!trackedByKey.has(key)) {
        trackedByKey.set(key, item.lane);
      }
    }

    const tracked = [...trackedByKey.values()];
    const trackedByHandle = tracked.filter((l) => l.handle === name);
    const trackedMatches =
      trackedByHandle.length > 0 ? trackedByHandle : tracked.filter((l) => l.branch === name);

    if (trackedMatches.length > 1) {
      throw new LaneError("ambiguous", `Ambiguous target '${name}'`);
    }
    if (trackedMatches.length === 1) {
      const matched = trackedMatches[0];
      target = {
        lane: matched,
        worktree: matched.worktree,
        branch: matched.branch,
        host: matched.host,
      };
    } else {
      const untracked = localItems.filter((item) => !item.foreign && !item.lane);
      const untrackedByDir = untracked.filter(
        (item) => basename(normalizeGitPath(item.worktree)) === name,
      );
      const untrackedMatches =
        untrackedByDir.length > 0
          ? untrackedByDir
          : untracked.filter((item) => item.branch === name);

      if (untrackedMatches.length > 1) {
        throw new LaneError("ambiguous", `Ambiguous target '${name}'`);
      }
      if (untrackedMatches.length === 1) {
        const matched = untrackedMatches[0];
        target = {
          lane: null,
          worktree: matched.worktree,
          branch: matched.branch,
          host: "local",
        };
      } else {
        if (unreachable.length > 0) {
          const unreachableSet = new Set(unreachable);
          for (const ptr of await listPointers(context)) {
            if (
              ptr.host === "local" ||
              ptr.forgotten ||
              ptr.project !== currentProject ||
              !unreachableSet.has(ptr.host)
            ) {
              continue;
            }
            if (ptr.handle === name || ptr.branch === name) {
              throw new LaneError(
                "error",
                `Cannot reach '${ptr.host}' for lane '${ptr.handle}'`,
              );
            }
          }
        }
        throw new LaneError(
          "error",
          `Worktree '${name}' not found. Use 'lane list' to see available worktrees.`,
        );
      }
    }
  } else {
    let notFound = false;
    try {
      target = await findTarget(context, name);
    } catch (err) {
      if (err instanceof LaneError && err.kind === "ambiguous" && name !== null) {
        let candidate = null;
        try {
          const found = await findLane(context, name);
          if (found.host !== "local" && found.homecoming !== null) {
            candidate = found;
          }
        } catch {}
        if (!candidate) {
          throw err;
        }
        target = {
          lane: candidate,
          worktree: candidate.worktree,
          branch: candidate.branch,
          host: candidate.host,
        };
      } else if (err instanceof LaneError && err.kind === "notFound") {
        notFound = true;
      } else {
        throw err;
      }
    }

    if (notFound) {
      let pulled = null;
      if (name !== null) {
        const { lanes } = await allLanes(context, { pulled: true });
        pulled = matchPulledLane(lanes, name, currentProject, mainRootBase);
      }
      if (pulled) {
        target = {
          lane: pulled,
          worktree: pulled.worktree,
          branch: pulled.branch,
          host: pulled.host,
        };
      } else {
        const label = name ?? context.cwd;
        throw new LaneError(
          "error",
          `Worktree '${label}' not found. Use 'lane list' to see available worktrees.`,
        );
      }
    }
  }

  if (!target) {
    const label = name ?? context.cwd;
    throw new LaneError(
      "error",
      `Worktree '${label}' not found. Use 'lane list' to see available worktrees.`,
    );
  }

  if (target.host === "local" && !target.lane) {
    const mainRoot = await mainWorktreeRoot(context.local, target.worktree);
    const targetProject = await projectOf(context.local, mainRoot);
    const { lanes, unreachable } = await allLanes(context, {
      project: targetProject,
      pulled: true,
    });
    let matchedRemote = false;
    for (const l of lanes) {
      if (
        l.host !== "local" &&
        l.homecoming?.local &&
        (await samePath(l.homecoming.local, target.worktree))
      ) {
        target = {
          lane: l,
          worktree: l.worktree,
          branch: l.branch,
          host: l.host,
        };
        matchedRemote = true;
        break;
      }
    }
    if (!matchedRemote && unreachable.length > 0) {
      const unreachableSet = new Set(unreachable);
      const resolvedConfig = opts.config ?? (await context.config());
      const pointers = await listPointers(context);
      for (const ptr of pointers) {
        if (
          ptr.host === "local" ||
          ptr.forgotten ||
          ptr.project !== targetProject ||
          !unreachableSet.has(ptr.host)
        ) {
          continue;
        }
        let expectedLocal;
        try {
          expectedLocal = worktreePath(mainRoot, ptr.handle, {
            worktreeDir: resolvedConfig.worktree_dir,
            home: context.home,
          });
        } catch {
          continue;
        }
        if (await samePath(expectedLocal, target.worktree)) {
          throw new LaneError(
            "error",
            `Cannot ${action} '${target.worktree}' locally: remote lane '${ptr.handle}' on unreachable host '${ptr.host}' owns this local copy.`,
          );
        }
      }
    }
  }

  return target;
}

/**
 * Resolve the local base branch for rebasing `target`, refusing self-rebase or a missing base.
 *
 * @param {Context} context
 * @param {string} mainRoot
 * @param {Config} config
 * @param {Target & { branch: string }} target
 * @returns {Promise<string>}
 */
export async function resolveRebaseBase(context, mainRoot, config, target) {
  const mainBranch = config.main_branch ?? (await defaultBranch(context.local, mainRoot));
  const candidateBase = target.lane?.base;
  const baseBranch =
    candidateBase && (await localBranchExists(context.local, mainRoot, candidateBase))
      ? candidateBase
      : mainBranch;

  if (target.branch === baseBranch) {
    throw new LaneError("error", `Cannot rebase branch '${target.branch}' onto itself.`);
  }
  if (!(await localBranchExists(context.local, mainRoot, baseBranch))) {
    throw new LaneError("error", `Base branch '${baseBranch}' does not exist`);
  }

  return baseBranch;
}

/** @type {import("../types.mjs").Command} */
export const command = {
  name: "rebase",
  aliases: [],
  summary: "Rebase a worktree branch onto its base branch",
  flags: [],
  positionals: [{ name: "name", required: false }],
  subcommands: [],
  async run(context, args) {
    const rawName =
      typeof args?.positionals?.name === "string"
        ? args.positionals.name
        : typeof args?.name === "string"
          ? args.name
          : null;

    const target = await resolveCommandTarget(context, rawName, { action: "rebase" });

    if (!target.branch) {
      throw new LaneError(
        "error",
        `Worktree '${target.worktree}' is in detached HEAD state; check out a branch before rebasing.`,
      );
    }

    const branch = target.branch;
    const typedTarget = { ...target, branch };

    if (target.host !== "local" && target.lane) {
      const lane = target.lane;
      if (lane.homecoming) {
        if (lane.homecoming.stage === "merged") {
          throw new LaneError(
            "error",
            `'${lane.handle}' is already merged; \`lane merge ${lane.handle}\` finishes removing its remote workspace`,
          );
        }
        throw new LaneError(
          "error",
          `'${lane.handle}' is being merged or pulled; \`lane merge ${lane.handle}\` or \`lane remote pull ${lane.handle}\` finishes that first`,
        );
      }

      const config = await context.config();
      const cwdMainRoot = (await probeGitDir(context.local, context.cwd))
        ? await mainWorktreeRoot(context.local, context.cwd)
        : null;
      const cwdProject = cwdMainRoot ? await projectOf(context.local, cwdMainRoot) : null;
      if (!cwdMainRoot || cwdProject !== lane.project) {
        const fromLabel = cwdProject ?? "outside any git repository";
        throw new LaneError(
          "error",
          `Cannot rebase remote lane '${lane.handle}' for project '${lane.project}' from ${fromLabel}; run from a checkout of '${lane.project}'.`,
        );
      }
      const mainRoot = cwdMainRoot;
      const baseBranch = await resolveRebaseBase(context, mainRoot, config, typedTarget);

      await ensurePushed(context.local, mainRoot, baseBranch);

      const hostIo = await context.ioFor(lane.host, lane.mux);
      const hostBranch = await currentBranch(hostIo, lane.worktree);
      if (!hostBranch) {
        throw new LaneError(
          "error",
          `Remote worktree '${lane.worktree}' on '${lane.host}' is in detached HEAD state, expected branch '${branch}'.`,
        );
      }
      if (hostBranch !== branch) {
        throw new LaneError(
          "error",
          `Remote worktree '${lane.worktree}' on '${lane.host}' is on branch '${hostBranch}', expected '${branch}'.`,
        );
      }

      context.stdout.write(`Rebasing '${branch}' onto '${baseBranch}' on '${lane.host}'...\n`);
      await fetchRemote(hostIo, lane.worktree, "origin", {
        refspec: `refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`,
      });
      try {
        await rebaseOnto(hostIo, lane.worktree, `refs/remotes/origin/${baseBranch}`);
      } catch (err) {
        if (await hasRebaseConflict(hostIo, lane.worktree)) {
          throw rebaseConflictError(lane.worktree);
        }
        throw err;
      }

      context.stdout.write(`✓ Rebased '${branch}' onto '${baseBranch}'\n`);
      return 0;
    }

    const config = await context.config();
    const mainRoot = await mainWorktreeRoot(context.local, target.worktree);
    const baseBranch = await resolveRebaseBase(context, mainRoot, config, typedTarget);

    context.stdout.write(`Rebasing '${branch}' onto '${baseBranch}'...\n`);
    try {
      await rebaseOnto(context.local, target.worktree, `refs/heads/${baseBranch}`);
    } catch (err) {
      if (await hasRebaseConflict(context.local, target.worktree)) {
        throw rebaseConflictError(target.worktree);
      }
      throw err;
    }

    context.stdout.write(`✓ Rebased '${branch}' onto '${baseBranch}'\n`);
    return 0;
  },
};
