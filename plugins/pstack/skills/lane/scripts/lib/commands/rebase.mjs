import { LaneError } from "../errors.mjs";
import {
  defaultBranch,
  ensurePushed,
  fetchRemote,
  localBranchExists,
  mainWorktreeRoot,
  rebaseOnto,
} from "../git.mjs";
import { findTarget } from "../lanes.mjs";

/**
 * @typedef {import("../types.mjs").Config} Config
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {import("../types.mjs").Target} Target
 */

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
      if (err instanceof LaneError && err.kind === "notFound") {
        const label = rawName ?? context.cwd;
        throw new LaneError(
          "error",
          `Worktree '${label}' not found. Use 'lane list' to see available worktrees.`,
        );
      }
      throw err;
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

      context.stdout.write(`Rebasing '${branch}' onto '${baseBranch}' on '${lane.host}'...\n`);
      const hostIo = await context.ioFor(lane.host, lane.mux);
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
