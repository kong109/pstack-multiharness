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

  if (currentProject !== null) {
    const currentPool = remotePointers.filter((p) => p.project === currentProject);
    const currentMatch =
      currentPool.find((p) => p.handle === name) ?? currentPool.find((p) => p.branch === name);
    if (currentMatch) {
      requireLocal(/** @type {Lane} */ (/** @type {unknown} */ (currentMatch)), "rename");
    }
  }

  const otherPool =
    currentProject !== null
      ? remotePointers.filter((p) => p.project !== currentProject)
      : remotePointers;
  const match =
    otherPool.find((p) => p.handle === name) ?? otherPool.find((p) => p.branch === name);
  if (match) {
    requireLocal(/** @type {Lane} */ (/** @type {unknown} */ (match)), "rename");
  }
}

/**
 * @param {Context} context
 * @param {string} project
 * @param {string} newName
 * @returns {Promise<void>}
 */
async function refuseRemoteNewName(context, project, newName) {
  const { lanes: allKnownLanes, unreachable } = await allLanes(context, { pulled: false });
  const unreachableHosts = new Set(unreachable);

  /** @type {string | null} */
  let derivedHandle = null;
  try {
    derivedHandle = deriveHandle(newName, { name: newName });
  } catch {
    derivedHandle = null;
  }

  for (const lane of allKnownLanes) {
    if (lane.host === "local") continue;
    if (
      lane.session === newName ||
      (Array.isArray(lane.extraWindows) && lane.extraWindows.includes(newName))
    ) {
      requireLocalRef(newName, "rename");
    }
  }

  const unreachablePointers =
    unreachableHosts.size > 0
      ? /** @type {ExtendedPointer[]} */ (
          (await listPointers(context)).filter(
            (p) => !p.forgotten && p.host !== "local" && unreachableHosts.has(p.host),
          )
        )
      : [];

  const colonIdx = newName.indexOf(":");
  if (colonIdx > 0 && colonIdx < newName.length - 1) {
    const qualProj = newName.slice(0, colonIdx);
    const qualName = newName.slice(colonIdx + 1);
    for (const lane of allKnownLanes) {
      if (lane.host === "local") continue;
      if (
        pointerProjectMatches(lane.project, qualProj, null) &&
        (lane.handle === qualName || lane.branch === qualName)
      ) {
        requireLocal(lane, "rename");
      }
    }
    for (const pointer of unreachablePointers) {
      if (
        pointerProjectMatches(pointer.project, qualProj, pointer.repoDir ?? null) &&
        (pointer.handle === qualName || pointer.branch === qualName)
      ) {
        requireLocal(/** @type {Lane} */ (/** @type {unknown} */ (pointer)), "rename");
      }
    }
  }

  /** @param {string | undefined} value */
  const matchesTarget = (value) =>
    typeof value === "string" &&
    (value === newName || (derivedHandle !== null && value === derivedHandle));

  for (const lane of allKnownLanes) {
    if (lane.host === "local" || lane.project !== project) continue;
    if (matchesTarget(lane.handle) || matchesTarget(lane.branch)) {
      requireLocal(lane, "rename");
    }
  }

  for (const pointer of unreachablePointers) {
    if (pointer.project !== project) continue;
    if (matchesTarget(pointer.handle) || matchesTarget(pointer.branch)) {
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
    await refuseRemoteNewName(context, project, newName);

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
      if (target.lane && target.lane.branch === newHandle) {
        const { lanes: activeLanes, unreachable } = await allLanes(context, {
          project,
          pulled: false,
        });
        for (const lane of activeLanes) {
          if (lane.host === "local" && canonPath(lane.worktree) === canonOld) continue;
          if (lane.branch === newHandle) {
            throw new LaneError(
              "error",
              `Branch '${newHandle}' is already in use by lane '${lane.handle}' in '${project}' on '${lane.host}'`,
            );
          }
        }
        if (unreachable.length > 0) {
          const unreachableHosts = new Set(unreachable);
          const pointers = /** @type {ExtendedPointer[]} */ (await listPointers(context));
          for (const pointer of pointers) {
            if (
              pointer.forgotten ||
              pointer.project !== project ||
              !unreachableHosts.has(pointer.host)
            ) {
              continue;
            }
            if (pointer.branch === newHandle) {
              throw new LaneError(
                "error",
                `Branch '${newHandle}' is already claimed by lane '${pointer.handle}' in '${project}' on unreachable host '${pointer.host}'`,
              );
            }
            if (typeof pointer.branch !== "string") {
              throw new LaneError(
                "error",
                `Cannot verify branch '${newHandle}' is free in '${project}' while host '${pointer.host}' is unreachable`,
              );
            }
          }
        }
      } else {
        await assertFree(context, {
          project,
          handle: "",
          branch: newHandle,
        });
      }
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
        ["git", "for-each-ref", "--format=%(refname)", "refs/heads"],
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
        .filter((line) => line.startsWith("refs/heads/"))
        .map((line) => line.slice("refs/heads/".length));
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
    if (willMoveWorktree && target.lane && !target.lane.headless) {
      if (target.lane.session) {
        muxRenames.push({ ref: target.lane.session, destName: newFull });
      }
      for (let i = 0; i < extras.length; i++) {
        const extraRef = extras[i];
        if (!extraRef) continue;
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
        if (context.local.os === "windows") {
          const primaryAlive = Boolean(
            target.lane.session && (await driver.alive(target.lane.session)),
          );
          let extraAlive = false;
          for (const extraRef of extras) {
            if (extraRef && (await driver.alive(extraRef))) {
              extraAlive = true;
              break;
            }
          }
          if (primaryAlive || extraAlive) {
            const colonIdx = oldName === null ? -1 : oldName.indexOf(":");
            const closeTarget =
              oldName !== null && colonIdx > 0 && colonIdx < oldName.length - 1
                ? `${oldName.slice(0, colonIdx)}:${oldHandle}`
                : oldHandle;
            if (primaryAlive && extraAlive) {
              throw new LaneError(
                "error",
                `Cannot move worktree '${oldHandle}' while its session and extra windows are open on Windows. Run 'lane close ${closeTarget}' and close each open extra window by running 'lane close' inside it, then rename again.`,
              );
            }
            if (extraAlive) {
              throw new LaneError(
                "error",
                `Cannot move worktree '${oldHandle}' while an extra window is open on Windows. Close each open extra window by running 'lane close' inside it, then rename again.`,
              );
            }
            throw new LaneError(
              "error",
              `Cannot move worktree '${oldHandle}' while its session is open on Windows. Run 'lane close ${closeTarget}', then rename again.`,
            );
          }
        }
        for (const { ref, destName } of muxRenames) {
          const existingSession = await driver.find(null, destName);
          if (existingSession !== null && existingSession !== ref) {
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
        try {
          const movedRef =
            (await localBranchExists(postMoveLocal, mainRoot, newHandle)) &&
            !(await localBranchExists(postMoveLocal, mainRoot, liveBranch));
          if (movedRef) {
            try {
              await branchRename(postMoveLocal, mainRoot, newHandle, liveBranch);
            } catch {
              const stillMoved =
                (await localBranchExists(postMoveLocal, mainRoot, newHandle)) &&
                !(await localBranchExists(postMoveLocal, mainRoot, liveBranch));
              if (stillMoved) {
                await postMoveLocal.exec(
                  ["git", "update-ref", `refs/heads/${liveBranch}`, `refs/heads/${newHandle}`],
                  { cwd: mainRoot },
                );
                await postMoveLocal.exec(
                  ["git", "symbolic-ref", "HEAD", `refs/heads/${liveBranch}`],
                  { cwd: finalPath },
                );
                await postMoveLocal.exec(
                  ["git", "update-ref", "-d", `refs/heads/${newHandle}`],
                  { cwd: mainRoot },
                );
              }
            }
          }
        } catch {}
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
