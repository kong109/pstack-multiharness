import { spawn } from "node:child_process";
import { realpath } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { UsageError } from "../cli.mjs";
import { LaneError } from "../errors.mjs";
import {
  abortMerge,
  currentBranch,
  defaultBranch,
  isClean,
  localBranchExists,
  mainWorktreeRoot,
  mergeInWorktree,
  normalizeGitPath,
  probeGitDir,
  rebaseOnto,
  resetHard,
  switchBranch,
  worktreeList,
} from "../git.mjs";
import { comeHome } from "../homecoming.mjs";
import { runHooks } from "../hooks.mjs";
import {
  allLanes,
  findLane,
  findTarget,
  listPointers,
  projectOf,
  readLane,
  sessionName,
  worktreePath,
  writeLane,
} from "../lanes.mjs";
import { removeLane } from "../teardown.mjs";

/**
 * @typedef {import("../types.mjs").Config} Config
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {import("../types.mjs").Target} Target
 * @typedef {"merge" | "rebase" | "squash"} MergeStrategy
 */

/**
 * Tagged error for merge/rebase conflicts so remote homecoming can distinguish
 * conflicts from unexpected failures without matching error strings.
 */
export class MergeConflictError extends LaneError {
  /**
   * @param {string} message
   */
  constructor(message) {
    super("error", message);
    this.name = "MergeConflictError";
  }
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
 * @param {unknown} err
 * @returns {string}
 */
function errorDetail(err) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * @param {string} detail
 * @returns {boolean}
 */
function isMergeConflictDetail(detail) {
  return /CONFLICT|Automatic merge failed|fix conflicts/i.test(detail);
}

/**
 * @param {Context} context
 * @param {string} targetWorktree
 * @returns {Promise<void>}
 */
async function abortIfMergeInProgress(context, targetWorktree) {
  try {
    const targetGitDir = await probeGitDir(context.local, targetWorktree);
    if (
      targetGitDir &&
      (await context.local.read(resolve(targetGitDir, "MERGE_HEAD"))) !== null
    ) {
      await abortMerge(context.local, targetWorktree);
    }
  } catch {}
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
 * @param {import("../types.mjs").Lane[]} lanes
 * @param {string} name
 * @param {string | null} currentProject
 * @param {string | null} mainRootBase
 * @returns {import("../types.mjs").Lane | null}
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
 * Resolve and validate CLI options for `lane merge` against config defaults.
 *
 * @param {Record<string, unknown>} args
 * @param {Config} config
 * @returns {{
 *   name: string | null,
 *   into: string | null,
 *   strategy: MergeStrategy,
 *   keep: boolean,
 *   flagKeep: boolean,
 *   flagCleanup: boolean,
 *   noVerify: boolean,
 *   noHooks: boolean,
 *   ignoreUncommitted: boolean,
 *   notification: boolean,
 * }}
 */
export function resolveMergeOptions(args, config) {
  const flags = /** @type {Record<string, unknown>} */ (args?.flags ?? args ?? {});
  const positionals = /** @type {Record<string, unknown>} */ (args?.positionals ?? {});

  const flagKeep = Boolean(flags.keep);
  const flagCleanup = Boolean(flags.cleanup);
  if (flagKeep && flagCleanup) {
    throw new UsageError('flags "--keep" and "--cleanup" cannot be used together');
  }

  const flagRebase = Boolean(flags.rebase);
  const flagSquash = Boolean(flags.squash);
  if (flagRebase && flagSquash) {
    throw new UsageError('flags "--rebase" and "--squash" cannot be used together');
  }

  /** @type {MergeStrategy} */
  let strategy = "merge";
  if (flagRebase) {
    strategy = "rebase";
  } else if (flagSquash) {
    strategy = "squash";
  } else if (
    config?.merge_strategy === "rebase" ||
    config?.merge_strategy === "squash" ||
    config?.merge_strategy === "merge"
  ) {
    strategy = config.merge_strategy;
  }

  const keep = flagCleanup ? false : flagKeep || Boolean(config?.merge_keep);

  const rawInto = flags.into;
  const into = typeof rawInto === "string" && rawInto.length > 0 ? rawInto : null;

  const rawName = positionals.name ?? args?.name;
  const name = typeof rawName === "string" && rawName.length > 0 ? rawName : null;

  return {
    name,
    into,
    strategy,
    keep,
    flagKeep,
    flagCleanup,
    noVerify: Boolean(flags["no-verify"]),
    noHooks: Boolean(flags["no-hooks"]),
    ignoreUncommitted: Boolean(flags["ignore-uncommitted"]),
    notification: Boolean(flags.notification),
  };
}

/**
 * Run `git commit` with inherited stdio when attached directly to the terminal,
 * or via `context.local.exec` when stdout/stderr are captured.
 *
 * @param {Context} context
 * @param {string} cwd
 * @param {string} failurePrefix
 * @returns {Promise<void>}
 */
async function runGitCommit(context, cwd, failurePrefix) {
  const useInheritedStdio =
    context.stdout === process.stdout && context.stderr === process.stderr;

  if (useInheritedStdio) {
    await new Promise((resolvePromise, reject) => {
      let child;
      try {
        child = spawn("git", ["commit"], {
          cwd,
          env: context.env,
          shell: false,
          stdio: "inherit",
        });
      } catch (err) {
        reject(new LaneError("error", `${failurePrefix}: ${errorDetail(err)}`));
        return;
      }

      let settled = false;
      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        reject(new LaneError("error", `${failurePrefix}: ${err.message}`));
      });

      child.on("close", (code, signal) => {
        if (settled) return;
        settled = true;
        if (code !== 0) {
          const detail = signal ? `signal ${signal}` : `exit ${code}`;
          reject(new LaneError("error", `${failurePrefix}: ${detail}`));
          return;
        }
        resolvePromise(undefined);
      });
    });
    return;
  }

  const commitRes = await context.local.exec(["git", "commit"], { cwd, env: context.env });
  if (commitRes.code !== 0) {
    const detail = commitRes.stderr.trim() || commitRes.stdout.trim() || `exit ${commitRes.code}`;
    throw new LaneError("error", `${failurePrefix}: ${detail}`);
  }
}

/**
 * @param {Context} context
 * @param {string} branch
 * @param {string} targetBranch
 * @returns {Promise<void>}
 */
async function sendMergeNotification(context, branch, targetBranch) {
  const title = "lane merge";
  const body = `Merged '${branch}' into '${targetBranch}'`;
  try {
    if (context.local.os === "macos") {
      const script = `display notification ${JSON.stringify(body)} with title ${JSON.stringify(title)}`;
      await context.local.exec(["osascript", "-e", script]);
    } else if (context.local.os === "linux") {
      await context.local.exec(["notify-send", title, body]);
    }
  } catch {
  }
}

/**
 * Execute the local merge pipeline for a branch in `sourceWorktree`.
 *
 * @param {Context} context
 * @param {{
 *   config: Config,
 *   mainRoot: string,
 *   sourceWorktree: string,
 *   branch: string,
 *   handle: string,
 *   base: string | null,
 *   into: string | null,
 *   strategy: MergeStrategy,
 *   effectiveKeep: boolean,
 *   isRemoteCopy?: boolean,
 *   flagKeep?: boolean,
 *   flagCleanup?: boolean,
 *   ignoreUncommitted: boolean,
 *   noVerify: boolean,
 *   noHooks: boolean,
 * }} opts
 * @returns {Promise<{
 *   branch: string,
 *   targetBranch: string,
 *   targetWorktree: string,
 *   targetWindowName: string,
 *   committedStaged: boolean,
 * }>}
 */
export async function executeLocalMerge(context, opts) {
  const {
    config,
    mainRoot,
    sourceWorktree,
    branch,
    handle,
    base,
    into,
    strategy,
    effectiveKeep,
    isRemoteCopy = false,
    flagKeep = false,
    flagCleanup = false,
    ignoreUncommitted,
    noVerify,
    noHooks,
  } = opts;

  const mainBranch = config.main_branch || (await defaultBranch(context.local, mainRoot));

  /** @type {string} */
  let targetBranch;
  if (into) {
    targetBranch = into;
  } else if (base && (await localBranchExists(context.local, mainRoot, base))) {
    targetBranch = base;
  } else {
    targetBranch = mainBranch;
  }

  if (branch === targetBranch) {
    throw new LaneError("error", `Cannot merge branch '${branch}' into itself.`);
  }

  const worktrees = await worktreeList(context.local, mainRoot);
  const targetEntry = worktrees.find((wt) => !wt.bare && wt.branch === targetBranch) ?? null;

  let targetWorktree = mainRoot;
  let targetWindowName = mainBranch;
  if (targetEntry && !targetEntry.isMain && !(await samePath(targetEntry.path, mainRoot))) {
    targetWorktree = targetEntry.path;
    targetWindowName = basename(normalizeGitPath(targetEntry.path)) || targetBranch;
  }

  const sourceStatus = await isClean(context.local, sourceWorktree);
  if (
    !effectiveKeep &&
    !ignoreUncommitted &&
    (sourceStatus.unstaged.length > 0 || sourceStatus.untracked.length > 0)
  ) {
    throw new LaneError(
      "error",
      isRemoteCopy
        ? "Worktree has unstaged or untracked changes. Stage and commit them or use --ignore-uncommitted."
        : "Worktree has unstaged or untracked changes. Stage and commit them, use --ignore-uncommitted, or use --keep.",
    );
  }

  let committedStaged = false;
  if (sourceStatus.staged.length > 0 && !ignoreUncommitted) {
    await runGitCommit(context, sourceWorktree, "Failed to commit staged changes");
    committedStaged = true;
  }

  const targetStatus = await isClean(context.local, targetWorktree);
  if (targetStatus.staged.length > 0 || targetStatus.unstaged.length > 0) {
    throw new LaneError(
      "error",
      `Target worktree '${targetWorktree}' has uncommitted changes. Please commit or stash them first.`,
    );
  }

  await switchBranch(context.local, targetWorktree, targetBranch);

  const preMergeHooks = config.hooks?.pre_merge ?? [];
  if (!noVerify && !noHooks && preMergeHooks.length > 0) {
    context.stdout.write("Running pre-merge commands...\n");
    await runHooks(context.local, {
      hooks: preMergeHooks,
      vars: {
        kind: "pre_merge",
        handle,
        branchName: branch,
        targetBranch,
        worktreePath: sourceWorktree,
        projectRoot: mainRoot,
      },
      cwd: sourceWorktree,
      shell: config.hooks?.shell ?? null,
      remote: false,
    });
  }

  const retryParts = ["lane", "merge", handle];
  if (into) retryParts.push("--into", targetBranch);
  if (strategy === "rebase") retryParts.push("--rebase");
  if (strategy === "squash") retryParts.push("--squash");
  if (flagKeep) retryParts.push("--keep");
  if (flagCleanup) retryParts.push("--cleanup");
  const retryCmd = retryParts.join(" ");
  const conflictGuidance = `Merge failed due to conflicts. Target worktree kept clean.\n\nTo resolve, update your branch in worktree at ${sourceWorktree}:\n  git rebase ${targetBranch}  (recommended)\nOr:\n  git merge ${targetBranch}\n\nAfter resolving conflicts, retry: ${retryCmd}`;

  if (strategy === "rebase") {
    context.stdout.write(`Rebasing '${branch}' onto '${targetBranch}'...\n`);
    try {
      await rebaseOnto(context.local, sourceWorktree, targetBranch);
    } catch {
      throw new MergeConflictError(
        `Rebase of '${branch}' onto '${targetBranch}' failed due to conflicts. Resolve them in '${sourceWorktree}', run 'git rebase --continue', and try merging again.`,
      );
    }
    try {
      await mergeInWorktree(context.local, targetWorktree, branch, { noEdit: true });
    } catch (err) {
      const detail = errorDetail(err);
      if (isMergeConflictDetail(detail)) {
        try {
          await abortMerge(context.local, targetWorktree);
        } catch {}
        throw new MergeConflictError(conflictGuidance);
      }
      await abortIfMergeInProgress(context, targetWorktree);
      throw new LaneError("error", detail);
    }
  } else if (strategy === "squash") {
    try {
      await mergeInWorktree(context.local, targetWorktree, branch, { squash: true });
    } catch (err) {
      const detail = errorDetail(err);
      if (isMergeConflictDetail(detail)) {
        try {
          await resetHard(context.local, targetWorktree, "HEAD");
        } catch {}
        throw new MergeConflictError(conflictGuidance);
      }
      await abortIfMergeInProgress(context, targetWorktree);
      throw new LaneError("error", detail);
    }
    context.stdout.write("Staged squashed changes. Please provide a commit message in your editor.\n");
    await runGitCommit(context, targetWorktree, "Failed to commit squashed changes");
  } else {
    try {
      await mergeInWorktree(context.local, targetWorktree, branch, { noEdit: true });
    } catch (err) {
      const detail = errorDetail(err);
      if (isMergeConflictDetail(detail)) {
        try {
          await abortMerge(context.local, targetWorktree);
        } catch {}
        throw new MergeConflictError(conflictGuidance);
      }
      await abortIfMergeInProgress(context, targetWorktree);
      throw new LaneError("error", detail);
    }
  }

  return {
    branch,
    targetBranch,
    targetWorktree,
    targetWindowName,
    committedStaged,
  };
}

/**
 * @param {Context} context
 * @param {{ branch: string, targetBranch: string, committedStaged: boolean }} result
 */
function printMergeSuccess(context, result) {
  if (result.committedStaged) {
    context.stdout.write("✓ Committed staged changes\n");
  }
  context.stdout.write(`Merging '${result.branch}' into '${result.targetBranch}'...\n`);
  context.stdout.write(`✓ Merged '${result.branch}'\n`);
}

/** @type {import("../types.mjs").Command} */
export const command = {
  name: "merge",
  aliases: [],
  summary: "Merge a lane branch into its base branch and clean up.",
  flags: [
    {
      long: "into",
      value: "INTO",
      summary: "Target branch to merge into",
    },
    {
      long: "ignore-uncommitted",
      summary: "Skip uncommitted changes check in the source worktree",
    },
    {
      long: "rebase",
      summary: "Rebase the branch onto the target branch before merging",
    },
    {
      long: "squash",
      summary: "Squash all commits from the branch into a single commit",
    },
    {
      long: "keep",
      short: "k",
      summary: "Keep the worktree, session, and branch after merging",
    },
    {
      long: "cleanup",
      summary: "Force cleanup after merging, overriding merge_keep in config",
    },
    {
      long: "no-verify",
      short: "n",
      summary: "Skip pre-merge hooks",
    },
    {
      long: "no-hooks",
      summary: "Skip all lifecycle hooks",
    },
    {
      long: "notification",
      summary: "Send a desktop notification on successful merge",
    },
  ],
  positionals: [
    {
      name: "name",
      required: false,
    },
  ],
  subcommands: [],
  async run(context, args) {
    const config = await context.config();
    const options = resolveMergeOptions(args, config);

    /** @type {Target} */
    let target;
    try {
      target = await findTarget(context, options.name);
    } catch (err) {
      if (err instanceof LaneError && err.kind === "notFound") {
        let pulledLane = null;
        if (options.name) {
          const { lanes } = await allLanes(context, { pulled: true });
          let currentProject = null;
          let mainRootBase = null;
          if (await probeGitDir(context.local, context.cwd)) {
            try {
              currentProject = await projectOf(context.local, context.cwd);
              mainRootBase = basename(
                normalizeGitPath(await mainWorktreeRoot(context.local, context.cwd)),
              );
            } catch {}
          }
          pulledLane = matchPulledLane(lanes, options.name, currentProject, mainRootBase);
        }
        if (pulledLane) {
          target = {
            lane: pulledLane,
            worktree: pulledLane.worktree,
            branch: pulledLane.branch,
            host: pulledLane.host,
          };
        } else {
          const label = options.name ?? context.cwd;
          throw new LaneError(
            "error",
            `Worktree '${label}' not found. Use 'lane list' to see available worktrees.`,
          );
        }
      } else if (err instanceof LaneError && err.kind === "ambiguous" && options.name) {
        let homecomingLane = null;
        try {
          const candidate = await findLane(context, options.name);
          if (
            candidate.host !== "local" &&
            (candidate.homecoming?.stage === "hydrating" ||
              candidate.homecoming?.stage === "conflicted" ||
              candidate.homecoming?.stage === "merged")
          ) {
            homecomingLane = candidate;
          }
        } catch {}
        if (!homecomingLane) {
          throw err;
        }
        target = {
          lane: homecomingLane,
          worktree: homecomingLane.worktree,
          branch: homecomingLane.branch,
          host: homecomingLane.host,
        };
      } else {
        throw err;
      }
    }

    if (target.host === "local" && !target.lane) {
      const { lanes, unreachable } = await allLanes(context, { pulled: true });
      let matchedRemote = false;
      for (const candidate of lanes) {
        if (
          candidate.host !== "local" &&
          candidate.homecoming?.local &&
          (await samePath(candidate.homecoming.local, target.worktree))
        ) {
          target = {
            lane: candidate,
            worktree: candidate.worktree,
            branch: candidate.branch,
            host: candidate.host,
          };
          matchedRemote = true;
          break;
        }
      }
      if (!matchedRemote && unreachable.length > 0) {
        const mainRoot = await mainWorktreeRoot(context.local, target.worktree);
        const unreachableSet = new Set(unreachable);
        for (const ptr of await listPointers(context)) {
          if (ptr.host === "local" || ptr.forgotten || !unreachableSet.has(ptr.host)) continue;
          let expectedCopy;
          try {
            expectedCopy = worktreePath(mainRoot, ptr.handle, {
              worktreeDir: config.worktree_dir,
              home: context.home,
            });
          } catch {
            continue;
          }
          if (await samePath(expectedCopy, target.worktree)) {
            throw new LaneError(
              "error",
              `Cannot merge '${target.worktree}' locally: remote lane '${ptr.handle}' on unreachable host '${ptr.host}' owns this local copy.`,
            );
          }
        }
      }
    }

    if (target.host !== "local" && target.lane) {
      const lane = target.lane;
      const branch = target.branch ?? lane.branch;
      if (!branch) {
        throw new LaneError("error", "Cannot merge a worktree in detached HEAD state.");
      }

      const mainRoot = await mainWorktreeRoot(context.local, context.cwd);
      const resumingConflicted =
        lane.homecoming?.stage === "conflicted" &&
        Boolean(lane.homecoming.local) &&
        (await probeGitDir(context.local, lane.homecoming.local)) !== null;
      let conflictMessage = "";
      /** @type {Awaited<ReturnType<typeof executeLocalMerge>> | null} */
      let mergeResult = null;

      const { worktree: copyWorktree, outcome } = await comeHome(context, lane, {
        kind: "merge",
        hooks: !options.noHooks,
        async land(copyPath) {
          try {
            mergeResult = await executeLocalMerge(context, {
              config,
              mainRoot,
              sourceWorktree: copyPath,
              branch,
              handle: lane.handle,
              base: lane.base ?? null,
              into: options.into,
              strategy: options.strategy,
              effectiveKeep: resumingConflicted ? false : true,
              isRemoteCopy: true,
              flagKeep: options.flagKeep,
              flagCleanup: options.flagCleanup,
              ignoreUncommitted: options.ignoreUncommitted,
              noVerify: options.noVerify,
              noHooks: options.noHooks,
            });
            return "landed";
          } catch (err) {
            if (err instanceof MergeConflictError) {
              conflictMessage = err.message;
              return "conflicted";
            }
            throw err;
          }
        },
      });

      if (outcome === "conflicted") {
        context.stderr.write(
          `lane: '${lane.handle}' on '${lane.host}' is untouched; after resolving the conflict in ${copyWorktree}, run \`lane merge ${lane.handle}\` again\n`,
        );
        throw new LaneError("error", conflictMessage || `Merge conflict in ${copyWorktree}`);
      }

      if (mergeResult) {
        printMergeSuccess(context, mergeResult);
        if (options.notification) {
          await sendMergeNotification(context, mergeResult.branch, mergeResult.targetBranch);
        }
      }

      const hostIo = await context.ioFor(lane.host, lane.mux);
      const freshLane = (await readLane(hostIo, lane.worktree)) ?? lane;
      const createdBranch =
        freshLane.homecoming?.createdBranch ?? lane.homecoming?.createdBranch ?? true;

      const copyGitDir = await probeGitDir(context.local, copyWorktree);
      if (copyGitDir !== null) {
        try {
          await removeLane(
            context,
            { lane: null, worktree: copyWorktree, branch, host: "local" },
            { hooks: !options.noHooks, keepBranch: !createdBranch, checked: true },
          );
        } catch (err) {
          throw new LaneError("error", `Merge completed, but cleanup failed: ${errorDetail(err)}`);
        }
      }

      if (options.keep) {
        await writeLane(hostIo, { ...freshLane, homecoming: null });
        context.stdout.write("Remote workspace, agent and branch kept\n");
      } else {
        const expectedHead = freshLane.homecoming?.head ?? lane.homecoming?.head ?? null;
        if (expectedHead) {
          const hostHeadRes = await hostIo.exec(["git", "rev-parse", "HEAD"], {
            cwd: lane.worktree,
          });
          const hostHead = hostHeadRes.code === 0 ? hostHeadRes.stdout.trim() : null;
          const hostBranch = await currentBranch(hostIo, lane.worktree);
          const hostClean = await isClean(hostIo, lane.worktree);
          if (
            hostHead !== expectedHead ||
            hostBranch !== branch ||
            hostClean.staged.length > 0 ||
            hostClean.unstaged.length > 0 ||
            hostClean.untracked.length > 0
          ) {
            await writeLane(hostIo, { ...freshLane, homecoming: null });
            context.stderr.write(
              `lane: '${lane.handle}' on '${lane.host}' changed after export (expected ${expectedHead.slice(0, 7)}); keeping remote workspace and branch (\`lane remove ${lane.handle}\` deletes it)\n`,
            );
            return 0;
          }
        }

        const preRemoveHooks = config.hooks?.pre_remove ?? [];
        if (!options.noHooks && preRemoveHooks.length > 0 && lane.homecoming?.stage !== "merged") {
          context.stdout.write("Running pre-remove commands...\n");
        }
        try {
          await removeLane(context, target, {
            hooks: !options.noHooks,
            keepBranch: false,
            checked: true,
          });
        } catch (err) {
          throw new LaneError("error", `Merge completed, but cleanup failed: ${errorDetail(err)}`);
        }
        context.stdout.write(`✓ Successfully merged and cleaned up '${branch}'\n`);
      }

      return 0;
    }

    const mainRoot = await mainWorktreeRoot(context.local, target.worktree);
    if (await samePath(target.worktree, mainRoot)) {
      throw new LaneError("error", "Cannot merge the main worktree.");
    }
    if (!target.branch) {
      throw new LaneError("error", "Cannot merge a worktree in detached HEAD state.");
    }

    const handle =
      target.lane?.handle || basename(normalizeGitPath(target.worktree)) || target.branch;

    const mergeResult = await executeLocalMerge(context, {
      config,
      mainRoot,
      sourceWorktree: target.worktree,
      branch: target.branch,
      handle,
      base: target.lane?.base ?? null,
      into: options.into,
      strategy: options.strategy,
      effectiveKeep: options.keep,
      flagKeep: options.flagKeep,
      flagCleanup: options.flagCleanup,
      ignoreUncommitted: options.ignoreUncommitted,
      noVerify: options.noVerify,
      noHooks: options.noHooks,
    });

    printMergeSuccess(context, mergeResult);

    if (options.notification) {
      await sendMergeNotification(context, mergeResult.branch, mergeResult.targetBranch);
    }

    if (options.keep) {
      context.stdout.write("Worktree, window, and branch kept\n");
      return 0;
    }

    const preRemoveHooks = config.hooks?.pre_remove ?? [];
    if (!options.noHooks && preRemoveHooks.length > 0) {
      context.stdout.write("Running pre-remove commands...\n");
    }

    try {
      if (target.lane && !target.lane.headless) {
        const driver = await context.driverFor(target.lane.mux);
        const found = await driver.find(
          null,
          sessionName(config.layout.windowPrefix, mergeResult.targetWindowName),
        );
        if (found) {
          await driver.focus(found);
        }
      }

      await removeLane(context, target, {
        hooks: !options.noHooks,
        keepBranch: false,
        checked: true,
      });
    } catch (err) {
      throw new LaneError("error", `Merge completed, but cleanup failed: ${errorDetail(err)}`);
    }

    context.stdout.write(`✓ Successfully merged and cleaned up '${mergeResult.branch}'\n`);
    return 0;
  },
};
