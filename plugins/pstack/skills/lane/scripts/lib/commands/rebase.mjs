import { realpath } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { LaneError } from "../errors.mjs";
import {
  currentBranch,
  defaultBranch,
  ensurePushed,
  fetchRemote,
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
    matches = pulled.filter((l) => l.handle === name || l.branch === name);
  }
  if (matches.length > 1) {
    throw new LaneError("ambiguous", `Ambiguous target '${name}'`);
  }
  return matches[0] ?? null;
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

    /** @type {Target} */
    let target;
    try {
      target = await findTarget(context, rawName);
    } catch (err) {
      if (err instanceof LaneError && err.kind === "ambiguous" && rawName !== null) {
        let candidate = null;
        try {
          const found = await findLane(context, rawName);
          if (found.host !== "local" && found.homecoming !== null) {
            candidate = found;
          }
        } catch {}
        if (candidate) {
          target = {
            lane: candidate,
            worktree: candidate.worktree,
            branch: candidate.branch,
            host: candidate.host,
          };
        } else {
          throw err;
        }
      } else if (err instanceof LaneError && err.kind === "notFound") {
        let pulled = null;
        if (rawName !== null) {
          const { lanes } = await allLanes(context, { pulled: true });
          let currentProject = null;
          let mainRootBase = null;
          if (await probeGitDir(context.local, context.cwd)) {
            currentProject = await projectOf(context.local, context.cwd);
            mainRootBase = basename(normalizeGitPath(await mainWorktreeRoot(context.local, context.cwd)));
          }
          pulled = matchPulledLane(lanes, rawName, currentProject, mainRootBase);
        }
        if (pulled) {
          target = {
            lane: pulled,
            worktree: pulled.worktree,
            branch: pulled.branch,
            host: pulled.host,
          };
        } else {
          const label = rawName ?? context.cwd;
          throw new LaneError(
            "error",
            `Worktree '${label}' not found. Use 'lane list' to see available worktrees.`,
          );
        }
      } else {
        throw err;
      }
    }

    if (target.host === "local" && !target.lane) {
      const { lanes, unreachable } = await allLanes(context, { pulled: true });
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
        const config = await context.config();
        const mainRoot = await mainWorktreeRoot(context.local, target.worktree);
        const pointers = await listPointers(context);
        for (const ptr of pointers) {
          if (ptr.host === "local" || ptr.forgotten || !unreachableSet.has(ptr.host)) continue;
          const expectedLocal = worktreePath(mainRoot, ptr.handle, {
            worktreeDir: config.worktree_dir,
            home: context.home,
          });
          if (await samePath(expectedLocal, target.worktree)) {
            throw new LaneError(
              "error",
              `Cannot rebase '${target.worktree}' locally: remote lane '${ptr.handle}' on unreachable host '${ptr.host}' owns this local copy.`,
            );
          }
        }
      }
    }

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
      const mainRoot = await mainWorktreeRoot(context.local, context.cwd);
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
        await rebaseOnto(hostIo, lane.worktree, `origin/${baseBranch}`);
      } catch {
        throw rebaseConflictError(lane.worktree);
      }

      context.stdout.write(`✓ Rebased '${branch}' onto '${baseBranch}'\n`);
      return 0;
    }

    const config = await context.config();
    const mainRoot = await mainWorktreeRoot(context.local, target.worktree);
    const baseBranch = await resolveRebaseBase(context, mainRoot, config, typedTarget);

    context.stdout.write(`Rebasing '${branch}' onto '${baseBranch}'...\n`);
    try {
      await rebaseOnto(context.local, target.worktree, baseBranch);
    } catch {
      throw rebaseConflictError(target.worktree);
    }

    context.stdout.write(`✓ Rebased '${branch}' onto '${baseBranch}'\n`);
    return 0;
  },
};
