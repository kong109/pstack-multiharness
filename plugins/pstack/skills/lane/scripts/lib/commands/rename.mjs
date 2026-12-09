import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { UsageError } from "../cli.mjs";
import { LaneError } from "../errors.mjs";
import {
  branchRename,
  defaultBranch,
  inspectPath,
  mainWorktreeRoot,
  normalizeGitPath,
  probeGitDir,
  worktreeList,
  worktreeMove,
} from "../git.mjs";
import {
  allLanes,
  assertFree,
  deriveHandle,
  findTarget,
  listPointers,
  projectOf,
  removePointer,
  requireLocal,
  requireLocalRef,
  sessionName,
  writeLane,
  writePointer,
} from "../lanes.mjs";

/**
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {import("../types.mjs").Lane} Lane
 * @typedef {import("../types.mjs").LaneDriver} LaneDriver
 * @typedef {import("../types.mjs").Pointer & { branch?: string, repoDir?: string }} ExtendedPointer
 */

/** @type {Record<Lane["mux"], string>} */
const MUX_LABELS = {
  rex: "Rex",
  tmux: "tmux",
  tuios: "tuios",
  herdr: "herdr",
};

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

/**
 * @param {string} laneProject
 * @param {string} projectPart
 * @param {string | null} repoDir
 * @returns {boolean}
 */
function pointerProjectMatches(laneProject, projectPart, repoDir) {
  if (laneProject === projectPart) return true;
  if (laneProject.includes("/")) {
    const shortName = laneProject.slice(laneProject.lastIndexOf("/") + 1);
    if (shortName === projectPart) return true;
  }
  if (repoDir && repoDir === projectPart) return true;
  return false;
}

/**
 * @param {Context} context
 * @param {string} name
 * @returns {Promise<void>}
 */
async function refuseOfflineRemotePointer(context, name) {
  const remotePointers = /** @type {ExtendedPointer[]} */ (
    (await listPointers(context)).filter((p) => !p.forgotten && p.host !== "local")
  );
  if (remotePointers.length === 0) return;

  const colonIdx = name.indexOf(":");
  if (colonIdx > 0 && colonIdx < name.length - 1) {
    const projectPart = name.slice(0, colonIdx);
    const handlePart = name.slice(colonIdx + 1);
    const match =
      remotePointers.find(
        (p) =>
          pointerProjectMatches(p.project, projectPart, p.repoDir ?? null) &&
          p.handle === handlePart,
      ) ??
      remotePointers.find(
        (p) =>
          pointerProjectMatches(p.project, projectPart, p.repoDir ?? null) &&
          p.branch === handlePart,
      );
    if (match) {
      requireLocal(/** @type {Lane} */ (/** @type {unknown} */ (match)), "rename");
    }
    return;
  }

  /** @type {string | null} */
  let currentProject = null;
  try {
    const dir = await probeGitDir(context.local, context.cwd);
    if (dir) {
      currentProject = await projectOf(context.local, context.cwd);
    }
  } catch {}

  const pool =
    currentProject !== null
      ? [
          ...remotePointers.filter((p) => p.project === currentProject),
          ...remotePointers.filter((p) => p.project !== currentProject),
        ]
      : remotePointers;

  const match = pool.find((p) => p.handle === name) ?? pool.find((p) => p.branch === name);
  if (match) {
    requireLocal(/** @type {Lane} */ (/** @type {unknown} */ (match)), "rename");
  }
}

/**
 * @param {Context} context
 * @param {string} project
 * @param {string} newName
 * @param {boolean} renameBranch
 * @returns {Promise<void>}
 */
async function refuseRemoteNewName(context, project, newName, renameBranch) {
  const { lanes: allKnownLanes } = await allLanes(context, { pulled: true });

  for (const lane of allKnownLanes) {
    if (lane.host === "local") continue;
    if (
      lane.session === newName ||
      (Array.isArray(lane.extraWindows) && lane.extraWindows.includes(newName))
    ) {
      requireLocalRef(newName, "rename");
    }
  }

  for (const lane of allKnownLanes) {
    if (lane.host === "local" || lane.project !== project) continue;
    if (lane.handle === newName || (renameBranch && lane.branch === newName)) {
      requireLocal(lane, "rename");
    }
  }

  const pointers = /** @type {ExtendedPointer[]} */ (await listPointers(context));
  for (const pointer of pointers) {
    if (pointer.forgotten || pointer.host === "local" || pointer.project !== project) continue;
    if (pointer.handle === newName || (renameBranch && pointer.branch === newName)) {
      requireLocal(/** @type {Lane} */ (/** @type {unknown} */ (pointer)), "rename");
    }
  }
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

    if (names.length === 2 && names[0] === "") {
      throw new LaneError(
        "error",
        "Worktree '' not found. Use 'lane list' to see available worktrees.",
      );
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
        if (
          oldName !== null &&
          err.kind === "error" &&
          err.message.startsWith("Cannot reach ")
        ) {
          await refuseOfflineRemotePointer(context, oldName);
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

    const project = target.lane?.project ?? (await projectOf(context.local, mainRoot));
    await refuseRemoteNewName(context, project, newName, renameBranch);

    const worktrees = await worktreeList(context.local, mainRoot);
    const liveWt = worktrees.find((wt) => !wt.bare && canonPath(wt.path) === canonOld);
    const liveBranch = liveWt ? liveWt.branch : target.branch;

    const oldHandle = target.lane?.handle ?? pathBaseName(oldPath);
    const newHandle = deriveHandle(liveBranch ?? oldHandle, { name: newName });

    if (renameBranch && !liveBranch) {
      throw new LaneError(
        "error",
        "Cannot rename the branch of a detached HEAD worktree. Omit --branch to rename only the worktree and session.",
      );
    }

    const willMoveWorktree = newHandle !== oldHandle;
    const willRenameBranch = renameBranch && liveBranch !== null && newHandle !== liveBranch;

    if (!willMoveWorktree && !willRenameBranch) {
      throw new LaneError(
        "error",
        `Nothing to rename: new name '${newHandle}' matches current handle`,
      );
    }

    const parent = dirname(oldPath);
    const newPath = normalizeGitPath(join(parent, newHandle));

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

      for (const wt of worktrees) {
        if (wt.bare || wt.isMain) continue;
        if (canonPath(wt.path) === canonOld) continue;
        if (pathBaseName(wt.path) === newHandle || wt.branch === newHandle) {
          throw new LaneError("error", `Worktree '${newHandle}' already exists`);
        }
      }
    }

    if (willRenameBranch) {
      const refCheck = await context.local.exec(
        ["git", "check-ref-format", "--branch", newHandle],
        { cwd: mainRoot },
      );
      if (refCheck.code !== 0) {
        throw new LaneError("error", `Invalid branch name '${newHandle}'`);
      }

      const refsRes = await context.local.exec(
        ["git", "for-each-ref", "--format=%(refname:short)", "refs/heads"],
        { cwd: mainRoot },
      );
      if (refsRes.code !== 0) {
        throw new LaneError(
          "error",
          `Failed to list branches: ${refsRes.stderr.trim() || `exit ${refsRes.code}`}`,
        );
      }
      const existingBranches = refsRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      for (const b of existingBranches) {
        if (b === liveBranch) continue;
        if (b === newHandle) {
          throw new LaneError("error", `Branch '${newHandle}' already exists`);
        }
        if (b.startsWith(`${newHandle}/`) || newHandle.startsWith(`${b}/`)) {
          throw new LaneError(
            "error",
            `Branch '${newHandle}' conflicts with existing branch '${b}'`,
          );
        }
      }

      const tagCheck = await context.local.exec(
        ["git", "rev-parse", "--verify", "--quiet", `refs/tags/${newHandle}`],
        { cwd: mainRoot },
      );
      if (tagCheck.code === 0) {
        throw new LaneError("error", `Tag '${newHandle}' already exists`);
      }
    }

    const cfg = await context.config({ cwd: mainRoot });
    const newFull = sessionName(cfg.layout.windowPrefix, newHandle);

    const extras =
      target.lane && Array.isArray(target.lane.extraWindows) ? target.lane.extraWindows : [];
    /** @type {Array<{ ref: string, destName: string }>} */
    const muxRenames = [];
    /** @type {Set<string>} */
    const ownRefs = new Set();
    if (willMoveWorktree && target.lane && !target.lane.headless) {
      if (target.lane.session) {
        ownRefs.add(target.lane.session);
        muxRenames.push({ ref: target.lane.session, destName: newFull });
      }
      for (let i = 0; i < extras.length; i++) {
        const extraRef = extras[i];
        if (!extraRef) continue;
        ownRefs.add(extraRef);
        muxRenames.push({ ref: extraRef, destName: `${newFull}-${i + 2}` });
      }
    }

    /** @type {LaneDriver | null} */
    let driver = null;
    let driverAvailable = false;
    if (muxRenames.length > 0 && target.lane) {
      driver = await context.driverFor(target.lane.mux);
      driverAvailable = await driver.available(null);
      if (driverAvailable) {
        for (const { destName } of muxRenames) {
          const existingSession = await driver.find(null, destName);
          if (existingSession !== null && !ownRefs.has(existingSession)) {
            throw new LaneError("error", `Session '${destName}' already exists`);
          }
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

    if (willRenameBranch && liveBranch !== null) {
      try {
        await branchRename(postMoveLocal, mainRoot, liveBranch, newHandle);
      } catch (err) {
        if (willMoveWorktree) {
          try {
            await worktreeMove(postMoveLocal, mainRoot, newPath, oldPath);
          } catch {}
        }
        throw err;
      }
    }

    let targetsRenamed = 0;
    if (muxRenames.length > 0 && driver && driverAvailable) {
      for (const { ref, destName } of muxRenames) {
        try {
          if (await driver.alive(ref)) {
            await driver.rename(ref, destName);
            targetsRenamed += 1;
          }
        } catch (err) {
          context.stderr.write(
            `Warning: failed to rename target '${ref}': ${err instanceof Error ? err.message : String(err)}\n`,
          );
        }
      }
    }

    const finalBranch = willRenameBranch ? newHandle : (liveBranch ?? "");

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
    if (willRenameBranch && liveBranch !== null) {
      context.stdout.write(`✓ Renamed branch '${liveBranch}' -> '${newHandle}'\n`);
    }
    if (targetsRenamed > 0 && target.lane) {
      const muxLabel = MUX_LABELS[target.lane.mux] ?? target.lane.mux;
      const noun = targetsRenamed === 1 ? "target" : "targets";
      context.stdout.write(`✓ Renamed ${targetsRenamed} ${muxLabel} ${noun}\n`);
    }
    if (willMoveWorktree && cwdWasInside) {
      context.stderr.write(
        `\nNote: your shell's working directory is stale. Run 'cd ${newPath}' (or 'cd .') to refresh.\n`,
      );
    }

    return 0;
  },
};
