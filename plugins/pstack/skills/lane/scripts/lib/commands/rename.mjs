import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { UsageError } from "../cli.mjs";
import { LaneError } from "../errors.mjs";
import {
  branchRename,
  defaultBranch,
  inspectPath,
  localBranchExists,
  mainWorktreeRoot,
  normalizeGitPath,
  worktreeList,
  worktreeMove,
} from "../git.mjs";
import {
  assertFree,
  deriveHandle,
  findTarget,
  projectOf,
  removePointer,
  requireLocal,
  requireLocalRef,
  sessionName,
  writeLane,
  writePointer,
} from "../lanes.mjs";

/**
 * @typedef {import("../types.mjs").Lane} Lane
 * @typedef {import("../types.mjs").LaneDriver} LaneDriver
 */

/**
 * @param {string} p
 * @returns {string}
 */
function canonPath(p) {
  try {
    return normalizeGitPath(realpathSync(p));
  } catch {
    return normalizeGitPath(p);
  }
}

/**
 * @param {string} p
 * @returns {string}
 */
function pathBaseName(p) {
  const norm = normalizeGitPath(p);
  if (!norm || norm === "/" || /^[A-Za-z]:\/$/.test(norm)) return "";
  const idx = norm.lastIndexOf("/");
  return idx === -1 ? norm : norm.slice(idx + 1);
}

/** @type {import("../types.mjs").Command} */
export const command = {
  name: "rename",
  aliases: [],
  summary: "Rename a lane, its branch, and its session.",
  flags: [
    {
      long: "branch",
      short: "b",
      summary: "Also rename the underlying git branch to match the new handle",
    },
  ],
  positionals: [{ name: "names", required: true, variadic: true }],
  subcommands: [],
  async run(context, args) {
    const names = Array.isArray(args.names) ? args.names.map(String) : [];
    const renameBranch = Boolean(args.branch);

    if (names.length < 1 || names.length > 2) {
      throw new UsageError("Expected 1 or 2 positional arguments");
    }

    const oldName = names.length === 2 ? names[0] : null;
    const newName = names.length === 2 ? names[1] : names[0];

    let target;
    try {
      target = await findTarget(context, oldName);
    } catch (err) {
      if (err instanceof LaneError) {
        if (err.kind === "notFound") {
          const label = oldName ?? context.cwd;
          throw new LaneError(
            "error",
            `Worktree '${label}' not found. Use 'lane list' to see available worktrees.`,
          );
        }
        if (err.kind === "ambiguous") {
          throw new LaneError("error", err.message);
        }
      }
      throw err;
    }

    if (target.lane && target.lane.host !== "local") {
      if (
        oldName !== null &&
        (oldName === target.lane.session ||
          (Array.isArray(target.lane.extraWindows) && target.lane.extraWindows.includes(oldName)))
      ) {
        requireLocalRef(oldName, "rename");
      }
      requireLocal(target.lane, "rename");
    }

    const oldPath = normalizeGitPath(target.worktree);
    const mainRoot = normalizeGitPath(await mainWorktreeRoot(context.local, oldPath));
    const canonOld = canonPath(oldPath);
    if (canonOld === canonPath(mainRoot)) {
      throw new LaneError("error", "Cannot rename the main worktree");
    }

    const oldHandle = target.lane?.handle ?? pathBaseName(oldPath);
    const newHandle = deriveHandle(target.branch ?? oldHandle, { name: newName });

    if (newHandle === oldHandle && !renameBranch) {
      throw new LaneError(
        "error",
        `Nothing to rename: new name '${newHandle}' matches current handle`,
      );
    }

    if (renameBranch && !target.branch) {
      throw new LaneError(
        "error",
        "Cannot rename the branch of a detached HEAD worktree. Omit --branch to rename only the worktree and session.",
      );
    }

    const parent = dirname(oldPath);
    const newPath = normalizeGitPath(join(parent, newHandle));
    const project = target.lane?.project ?? (await projectOf(context.local, mainRoot));
    const willMoveWorktree = newHandle !== oldHandle;
    const willRenameBranch = renameBranch && target.branch !== null && newHandle !== target.branch;

    if (willMoveWorktree) {
      await assertFree(context, {
        project,
        handle: newHandle,
        ...(willRenameBranch ? { branch: newHandle } : {}),
      });
    } else if (willRenameBranch) {
      await assertFree(context, {
        project,
        handle: "",
        branch: newHandle,
      });
    }

    if (willMoveWorktree) {
      const destState = await inspectPath(context.local, newPath);
      if (destState !== "missing") {
        throw new LaneError("error", `Target path '${newPath}' already exists`);
      }

      const worktrees = await worktreeList(context.local, mainRoot);
      for (const wt of worktrees) {
        if (wt.bare || wt.isMain) continue;
        if (canonPath(wt.path) === canonOld) continue;
        if (pathBaseName(wt.path) === newHandle) {
          throw new LaneError("error", `Worktree '${newHandle}' already exists`);
        }
      }
    }

    if (willRenameBranch) {
      if (await localBranchExists(context.local, mainRoot, newHandle)) {
        throw new LaneError("error", `Branch '${newHandle}' already exists`);
      }
    }

    const cfg = await context.config();
    const newFull = sessionName(cfg.layout.windowPrefix, newHandle);

    /** @type {LaneDriver | null} */
    let driver = null;
    let driverAvailable = false;
    if (willMoveWorktree && target.lane && !target.lane.headless && target.lane.session) {
      driver = await context.driverFor(target.lane.mux);
      driverAvailable = await driver.available(null);
      if (driverAvailable) {
        const existingSession = await driver.find(null, newFull);
        if (existingSession !== null && existingSession !== target.lane.session) {
          throw new LaneError("error", `Session '${newFull}' already exists`);
        }
      }
    }

    const canonCwd = canonPath(context.cwd);
    const cwdWasInside =
      canonCwd === canonOld ||
      (canonOld === "/" ? canonCwd.startsWith("/") : canonCwd.startsWith(`${canonOld}/`));

    if (willMoveWorktree) {
      await worktreeMove(context.local, mainRoot, oldPath, newPath);
    }

    const finalPath = willMoveWorktree ? newPath : oldPath;
    const postMoveLocal =
      cwdWasInside && willMoveWorktree
        ? {
            ...context.local,
            /**
             * @param {string[]} argv
             * @param {{ cwd?: string, env?: Record<string, string>, timeoutMs?: number }} [opts]
             */
            exec(argv, opts = {}) {
              return context.local.exec(argv, { cwd: mainRoot, ...opts });
            },
          }
        : context.local;
    const postMoveContext =
      postMoveLocal === context.local
        ? context
        : { ...context, cwd: finalPath, local: postMoveLocal };

    const oldBranch = target.branch;
    if (willRenameBranch && oldBranch !== null) {
      await branchRename(postMoveLocal, mainRoot, oldBranch, newHandle);
    }

    let targetsRenamed = 0;
    if (willMoveWorktree && target.lane && !target.lane.headless && target.lane.session && driver && driverAvailable) {
      try {
        if (await driver.alive(target.lane.session)) {
          await driver.rename(target.lane.session, newFull);
          targetsRenamed += 1;
        }
      } catch (err) {
        context.stderr.write(
          `Warning: failed to rename target '${target.lane.session}': ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }

      const extras = Array.isArray(target.lane.extraWindows) ? target.lane.extraWindows : [];
      for (let i = 0; i < extras.length; i++) {
        const extraRef = extras[i];
        const extraName = `${newFull}-${i + 2}`;
        try {
          if (await driver.alive(extraRef)) {
            await driver.rename(extraRef, extraName);
            targetsRenamed += 1;
          }
        } catch (err) {
          context.stderr.write(
            `Warning: failed to rename target '${extraRef}': ${err instanceof Error ? err.message : String(err)}\n`,
          );
        }
      }
    }

    const finalBranch = willRenameBranch ? newHandle : (oldBranch ?? "");

    /** @type {Lane} */
    let updatedLane;
    if (target.lane) {
      updatedLane = {
        ...target.lane,
        handle: newHandle,
        worktree: finalPath,
        branch: finalBranch,
      };
    } else {
      let base = cfg.main_branch ?? "";
      if (!base) {
        try {
          base = await defaultBranch(postMoveLocal, mainRoot);
        } catch {
          base = "";
        }
      }
      updatedLane = {
        handle: newHandle,
        project,
        host: "local",
        mux: "rex",
        worktree: finalPath,
        branch: finalBranch,
        base,
        agent: null,
        session: null,
        launch: null,
        epoch: null,
        extraWindows: [],
        mode: cfg.layout.mode,
        target: null,
        parentSession: null,
        headless: true,
        homecoming: null,
        createdAt: context.now().toISOString(),
      };
    }

    await writeLane(postMoveLocal, updatedLane);
    if (target.lane && willMoveWorktree) {
      await removePointer(postMoveContext, target.lane);
    }
    await writePointer(postMoveContext, updatedLane);

    if (willMoveWorktree) {
      context.stdout.write(`✓ Renamed worktree '${oldHandle}' -> '${newHandle}'\n`);
    }
    if (willRenameBranch && oldBranch !== null) {
      context.stdout.write(`✓ Renamed branch '${oldBranch}' -> '${newHandle}'\n`);
    }
    if (targetsRenamed > 0) {
      const noun = targetsRenamed === 1 ? "target" : "targets";
      context.stdout.write(`✓ Renamed ${targetsRenamed} ${noun}\n`);
    }
    if (willMoveWorktree && cwdWasInside) {
      context.stderr.write(
        `\nNote: your shell's working directory is stale. Run 'cd ${newPath}' (or 'cd .') to refresh.\n`,
      );
    }

    return 0;
  },
};
