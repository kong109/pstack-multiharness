import { LaneError } from "../errors.mjs";
import { normalizeGitPath, probeGitDir, worktreeList } from "../git.mjs";
import { findLane, listPointers, projectOf, sessionName } from "../lanes.mjs";
import { closeSession, planSessionClose } from "../teardown.mjs";

/**
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {import("../types.mjs").Lane} Lane
 * @typedef {import("../types.mjs").Pointer & { branch?: string, repoDir?: string }} Pointer
 */

/**
 * @param {string} handle
 * @param {Lane["mux"]} mux
 * @returns {string}
 */
function remoteCloseMessage(handle, mux) {
  const muxTitle = mux === "rex" ? "Rex" : mux;
  return `Remote workspace '${handle}' runs in ${muxTitle}; select another ${muxTitle} session to leave its agent running, or run \`lane remove ${handle}\` to end it`;
}

/**
 * @param {string} mainRoot
 * @param {boolean} isBare
 * @returns {string}
 */
function repoBaseName(mainRoot, isBare) {
  const norm = normalizeGitPath(mainRoot);
  const idx = norm.lastIndexOf("/");
  const base = idx === -1 ? norm : norm.slice(idx + 1);
  if (isBare) {
    if (base.startsWith(".") && idx > 0) {
      const parent = norm.slice(0, idx);
      const pIdx = parent.lastIndexOf("/");
      return (pIdx === -1 ? parent : parent.slice(pIdx + 1)) || base;
    }
    if (base.endsWith(".git") && base.length > 4) {
      return base.slice(0, -4);
    }
  }
  return base;
}

/**
 * @param {string} pointerProject
 * @param {string} projectPart
 * @param {string | null} repoDir
 * @param {string | null} localRepoBase
 * @returns {boolean}
 */
function matchesProject(pointerProject, projectPart, repoDir, localRepoBase) {
  if (pointerProject === projectPart) return true;
  if (pointerProject.includes("/")) {
    const shortName = pointerProject.slice(pointerProject.lastIndexOf("/") + 1);
    if (shortName === projectPart) return true;
  }
  if (repoDir && repoDir === projectPart) return true;
  if (localRepoBase && localRepoBase === projectPart) return true;
  return false;
}

/**
 * @param {Context} context
 * @param {string} rawName
 * @returns {Promise<Pointer | null>}
 */
async function findUnreachableRemotePointer(context, rawName) {
  const remotePointers = (await listPointers(context)).filter(
    (p) => !p.forgotten && p.host !== "local",
  );
  if (remotePointers.length === 0) return null;

  /** @type {string | null} */
  let localProject = null;
  /** @type {string | null} */
  let localRepoBase = null;
  const dir = await probeGitDir(context.local, context.cwd);
  if (dir) {
    try {
      localProject = await projectOf(context.local, context.cwd);
      const list = await worktreeList(context.local, context.cwd);
      if (list.length > 0) {
        localRepoBase = repoBaseName(list[0].path, list[0].bare);
      }
    } catch {}
  }

  const colonIdx = rawName.indexOf(":");
  if (colonIdx > 0 && colonIdx < rawName.length - 1) {
    const projectPart = rawName.slice(0, colonIdx);
    const handlePart = rawName.slice(colonIdx + 1);
    const inProject = remotePointers.filter((p) =>
      matchesProject(
        p.project,
        projectPart,
        p.repoDir ?? null,
        localProject && p.project === localProject ? localRepoBase : null,
      ),
    );
    const byHandle = inProject.filter((p) => p.handle === handlePart);
    if (byHandle.length === 1) return byHandle[0];
    if (byHandle.length > 1) return null;
    const byBranch = inProject.filter((p) => p.branch === handlePart);
    return byBranch.length === 1 ? byBranch[0] : null;
  }

  const scopes = localProject
    ? [
        remotePointers.filter((p) => p.project === localProject),
        remotePointers.filter((p) => p.project !== localProject),
      ]
    : [remotePointers];

  for (const scope of scopes) {
    const byHandle = scope.filter((p) => p.handle === rawName);
    if (byHandle.length === 1) return byHandle[0];
    if (byHandle.length > 1) return null;
    const byBranch = scope.filter((p) => p.branch === rawName);
    if (byBranch.length === 1) return byBranch[0];
    if (byBranch.length > 1) return null;
  }

  return null;
}

/**
 * @param {Context} context
 * @param {string | null} rawName
 * @returns {Promise<Lane>}
 */
async function resolveLaneForClose(context, rawName) {
  try {
    return await findLane(context, rawName);
  } catch (err) {
    if (err instanceof LaneError) {
      if (err.kind === "notFound") {
        throw new LaneError(
          "error",
          rawName
            ? `Worktree '${rawName}' not found. Use 'lane list' to see available worktrees.`
            : err.message,
        );
      }
      if (err.kind === "ambiguous") {
        throw new LaneError("error", err.message);
      }
      if (err.kind === "error" && rawName && err.message.startsWith("Cannot reach ")) {
        const remote = await findUnreachableRemotePointer(context, rawName);
        if (remote) {
          throw new LaneError("error", remoteCloseMessage(remote.handle, remote.mux));
        }
      }
    }
    throw err;
  }
}

/** @type {import("../types.mjs").Command} */
export const command = {
  name: "close",
  aliases: [],
  summary: "Close a worktree's multiplexer session (keeps the worktree and branch)",
  flags: [],
  positionals: [{ name: "name", required: false }],
  subcommands: [],
  async run(context, args) {
    const hasName = typeof args?.positionals?.name === "string";
    const rawName = hasName ? /** @type {string} */ (args.positionals.name) : null;
    if (rawName === "") {
      throw new LaneError(
        "error",
        "Worktree '' not found. Use 'lane list' to see available worktrees.",
      );
    }

    const lane = await resolveLaneForClose(context, rawName);

    if (lane.host !== "local") {
      throw new LaneError("error", remoteCloseMessage(lane.handle, lane.mux));
    }

    if (lane.headless === true) {
      throw new LaneError(
        "error",
        `Worktree '${lane.handle}' has no lane-managed multiplexer target`,
      );
    }

    const which = rawName ? "agent" : "current";
    const config = await context.config();
    const driver = await context.driverFor(lane.mux);

    /** @type {string[]} */
    const candidates = [];
    const seen = new Set();
    for (const ref of [lane.session, ...(Array.isArray(lane.extraWindows) ? lane.extraWindows : [])]) {
      if (typeof ref === "string" && ref.length > 0 && !seen.has(ref)) {
        seen.add(ref);
        candidates.push(ref);
      }
    }

    /** @type {Set<string>} */
    const currentRefs = new Set();
    for (const ref of candidates) {
      if (await driver.isCurrent(ref)) {
        currentRefs.add(ref);
      }
    }

    const plan = planSessionClose(lane, which, currentRefs);
    const targetRef = plan.currentToClose ?? plan.nonCurrent[0] ?? null;
    const isCurrentTarget = plan.currentToClose !== null;
    const kind = lane.mode === "session" ? "session" : "window";
    const fullTargetName = sessionName(config.layout.windowPrefix, lane.target ?? lane.handle);

    if (!targetRef || !(await driver.alive(targetRef))) {
      throw new LaneError(
        "error",
        `No active ${kind} found for '${fullTargetName}'. The worktree exists but has no open ${kind}.`,
      );
    }

    await closeSession(context, lane, { which });

    if (!isCurrentTarget) {
      context.stdout.write(`✓ Closed ${kind} '${fullTargetName}' (worktree kept)\n`);
    }

    return 0;
  },
};
