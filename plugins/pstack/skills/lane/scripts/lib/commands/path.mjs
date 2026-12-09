import { LaneError } from "../errors.mjs";
import { probeGitDir } from "../git.mjs";
import {
  findTarget,
  listPointers,
  projectOf,
  requireLocal,
  requireLocalRef,
} from "../lanes.mjs";

/**
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {import("../types.mjs").Lane} Lane
 * @typedef {import("../types.mjs").Pointer & { branch?: string, repoDir?: string }} ExtendedPointer
 */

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
      requireLocal(/** @type {Lane} */ (/** @type {unknown} */ (match)), "path");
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
      requireLocal(/** @type {Lane} */ (/** @type {unknown} */ (currentMatch)), "path");
    }
  }

  const otherPool =
    currentProject !== null
      ? remotePointers.filter((p) => p.project !== currentProject)
      : remotePointers;
  const match =
    otherPool.find((p) => p.handle === name) ?? otherPool.find((p) => p.branch === name);
  if (match) {
    requireLocal(/** @type {Lane} */ (/** @type {unknown} */ (match)), "path");
  }
}

/** @type {import("../types.mjs").Command} */
export const command = {
  name: "path",
  aliases: [],
  summary: "Print the filesystem path of a lane worktree.",
  flags: [],
  positionals: [{ name: "name", required: true }],
  subcommands: [],
  async run(context, args) {
    const name = String(args.name ?? "");
    if (name === "") {
      throw new LaneError(
        "error",
        "Worktree '' not found. Use 'lane list' to see available worktrees.",
      );
    }

    let target;
    try {
      target = await findTarget(context, name);
    } catch (err) {
      if (err instanceof LaneError) {
        if (err.kind === "notFound") {
          throw new LaneError(
            "error",
            `Worktree '${name}' not found. Use 'lane list' to see available worktrees.`,
          );
        }
        if (err.kind === "ambiguous") {
          throw new LaneError("error", err.message);
        }
        if (err.kind === "error" && err.message.startsWith("Cannot reach ")) {
          await refuseOfflineRemotePointer(context, name);
        }
      }
      throw err;
    }

    if (target.lane && target.lane.host !== "local") {
      if (
        name === target.lane.session ||
        (Array.isArray(target.lane.extraWindows) && target.lane.extraWindows.includes(name))
      ) {
        requireLocalRef(name, "path");
      }
      requireLocal(target.lane, "path");
    }

    context.stdout.write(`${target.worktree}\n`);
    return 0;
  },
};
