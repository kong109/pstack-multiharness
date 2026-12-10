import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageError } from "../cli.mjs";
import { loadConfig } from "../config.mjs";
import { defaultContext } from "../context.mjs";
import { LaneError } from "../errors.mjs";
import {
  branchExists,
  currentBranch,
  defaultBranch,
  goneBranches,
  isClean,
  isMerged,
  isPathIgnored,
  localBranchExists,
  mainWorktreeRoot,
  normalizeGitPath,
  probeGitDir,
  refreshOriginBase,
} from "../git.mjs";
import {
  clonePath,
  findTarget,
  listLanes,
  listPointers,
  projectOf,
  readLane,
  removePointer,
  resolveNameFromPath,
  sessionName,
  worktreePath,
} from "../lanes.mjs";
import { captureWorktreeIdentity, removeLane } from "../teardown.mjs";

/**
 * @typedef {import("../types.mjs").Config} Config
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {import("../types.mjs").Io} Io
 * @typedef {import("../types.mjs").Lane} Lane
 * @typedef {import("../types.mjs").Pointer & { branch?: string, repoDir?: string, controllerRoot?: string }} Pointer
 * @typedef {import("../types.mjs").Target} Target
 */

/**
 * @typedef {{
 *   kind: "bulk",
 *   mode: "all" | "gone",
 *   force: boolean,
 *   keepBranch: boolean,
 * } | {
 *   kind: "specified",
 *   names: Array<string | null>,
 *   force: boolean,
 *   keepBranch: boolean,
 * }} RemoveMode
 */

/**
 * @typedef {{
 *   kind: "local",
 *   handle: string,
 *   worktree: string,
 *   branch: string | null,
 *   lane: Lane | null,
 *   brokenAdmin: boolean,
 *   isMain: boolean,
 *   stalePointer: Pointer | null,
 *   pointer: Pointer | null,
 * } | {
 *   kind: "remote",
 *   handle: string,
 *   host: string,
 *   worktree: string,
 *   branch: string | null,
 *   lane: Lane | null,
 *   pointer: Pointer | null,
 *   unreachable: boolean,
 * }} ResolvedTarget
 */

/**
 * @typedef {{
 *   inRepo: boolean,
 *   mainRoot: string | null,
 *   project: string | null,
 *   repoBase: string | null,
 * }} LocalRepoInfo
 */

/**
 * @typedef {{
 *   target: ResolvedTarget,
 *   repoRoot: string | null,
 *   project: string | null,
 *   worktree: string,
 *   sameRepo: boolean,
 *   config: Config,
 *   mainBranch: string,
 *   wtExists: boolean,
 * }} TargetContext
 */

const BULK_MODE_SPEC = Object.freeze({
  all: Object.freeze({
    confirmationHeader: "The following worktrees will be removed:",
    emptyScanMessage: "No worktrees to remove.\n",
    noRemovableMessage: "No removable worktrees found.\n",
    allowUnmergedSkip: true,
    emphasizeAll: true,
  }),
  gone: Object.freeze({
    confirmationHeader: "The following worktrees have gone upstreams and will be removed:",
    emptyScanMessage: "No worktrees with gone upstreams found.\n",
    noRemovableMessage: "No worktrees to remove.\n",
    allowUnmergedSkip: false,
    emphasizeAll: false,
  }),
});

/** @type {WeakMap<object, string>} */
const STREAM_BUFFERS = new WeakMap();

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
 * @param {string} p
 * @returns {string}
 */
function pathDirName(p) {
  const norm = normalizeGitPath(p);
  if (!norm || norm === "/" || /^[A-Za-z]:\/$/.test(norm)) return norm;
  const idx = norm.lastIndexOf("/");
  if (idx === -1) return ".";
  if (idx === 0) return "/";
  if (idx === 2 && /^[A-Za-z]:/.test(norm)) return norm.slice(0, 3);
  return norm.slice(0, idx);
}

/**
 * @param {string} p
 * @returns {string}
 */
function canonLocal(p) {
  try {
    return normalizeGitPath(realpathSync(p));
  } catch {
    return normalizeGitPath(p);
  }
}

/**
 * @param {string | null | undefined} a
 * @param {string | null | undefined} b
 * @param {boolean} isWin
 * @returns {boolean}
 */
function sameLocalPath(a, b, isWin) {
  if (!a || !b) return false;
  const ca = canonLocal(a);
  const cb = canonLocal(b);
  return isWin ? ca.toLowerCase() === cb.toLowerCase() : ca === cb;
}

/**
 * @param {Pointer} ptr
 * @returns {string}
 */
function pointerKeyOf(ptr) {
  return `${ptr.project}\0${ptr.handle}\0${ptr.host}`;
}

/**
 * @param {Pointer} ptr
 * @returns {Lane}
 */
function pointerToSyntheticLane(ptr) {
  return {
    handle: ptr.handle,
    project: ptr.project,
    host: ptr.host,
    mux: ptr.mux,
    worktree: ptr.worktree,
    branch: ptr.branch ?? "",
    base: "",
    agent: null,
    session: null,
    launch: null,
    epoch: null,
    extraWindows: [],
    mode: "window",
    target: null,
    parentSession: null,
    headless: true,
    homecoming: null,
    createdAt: "",
  };
}

/**
 * @param {string} worktree
 * @returns {string | null}
 */
function containerRepoNameFromPath(worktree) {
  const parent = pathBaseName(pathDirName(worktree));
  if (parent.endsWith("__worktrees") && parent.length > "__worktrees".length) {
    return parent.slice(0, -"__worktrees".length);
  }
  return null;
}

/**
 * @param {string} laneProject
 * @param {string} projectPart
 * @param {Array<string | null>} aliases
 * @returns {boolean}
 */
function projectMatches(laneProject, projectPart, aliases) {
  if (laneProject === projectPart) return true;
  if (laneProject.includes("/")) {
    const shortName = laneProject.slice(laneProject.lastIndexOf("/") + 1);
    if (shortName === projectPart) return true;
  }
  for (const alias of aliases) {
    if (alias && alias === projectPart) return true;
  }
  return false;
}

/**
 * @param {Pointer[]} pointers
 * @param {string} rawName
 * @param {LocalRepoInfo} localRepo
 * @returns {Pointer[]}
 */
function matchPointersByName(pointers, rawName, localRepo) {
  const colonIdx = rawName.indexOf(":");
  const hasColon = colonIdx > 0 && colonIdx < rawName.length - 1;

  if (hasColon) {
    const projectPart = rawName.slice(0, colonIdx);
    const handlePart = rawName.slice(colonIdx + 1);
    const matchesProject = (/** @type {Pointer} */ p) => {
      /** @type {Array<string | null>} */
      const aliases = [p.repoDir ?? null];
      if (p.host === "local") aliases.push(containerRepoNameFromPath(p.worktree));
      if (p.host !== "local" && localRepo.project && p.project === localRepo.project) {
        aliases.push(localRepo.repoBase);
      }
      return projectMatches(p.project, projectPart, aliases);
    };
    const byHandle = pointers.filter((p) => p.handle === handlePart && matchesProject(p));
    if (byHandle.length > 0) return byHandle;
    return pointers.filter((p) => p.branch === handlePart && matchesProject(p));
  }

  const current = localRepo.project
    ? pointers.filter((p) => p.project === localRepo.project)
    : [];
  const other = localRepo.project
    ? pointers.filter((p) => p.project !== localRepo.project)
    : pointers;

  const currentByHandle = current.filter((p) => p.handle === rawName);
  if (currentByHandle.length > 0) return currentByHandle;

  const currentByBranch = current.filter((p) => p.branch === rawName);
  if (currentByBranch.length > 0) return currentByBranch;

  const otherByHandle = other.filter((p) => p.handle === rawName);
  if (otherByHandle.length > 0) return otherByHandle;

  return other.filter((p) => p.branch === rawName);
}

/**
 * @param {Record<string, unknown>} args
 * @returns {RemoveMode}
 */
function parseRemoveMode(args) {
  const flags = /** @type {Record<string, unknown>} */ (args.flags ?? {});
  const positionals = /** @type {Record<string, unknown>} */ (args.positionals ?? {});
  const gone = Boolean(flags.gone);
  const all = Boolean(flags.all);
  const force = Boolean(flags.force);
  const keepBranch = Boolean(flags["keep-branch"]);
  const rawNames = Array.isArray(positionals.names)
    ? positionals.names.filter((n) => typeof n === "string")
    : [];

  if (gone && all) {
    throw new UsageError("the argument '--gone' cannot be used with '--all'");
  }
  if (gone && rawNames.length > 0) {
    throw new UsageError("the argument '--gone' cannot be used with '[NAMES]...'");
  }
  if (all && rawNames.length > 0) {
    throw new UsageError("the argument '--all' cannot be used with '[NAMES]...'");
  }

  if (all) {
    return { kind: "bulk", mode: "all", force, keepBranch };
  }
  if (gone) {
    return { kind: "bulk", mode: "gone", force, keepBranch };
  }
  return {
    kind: "specified",
    names: rawNames.length > 0 ? rawNames : [null],
    force,
    keepBranch,
  };
}

/**
 * @param {NodeJS.ReadableStream & { readableEnded?: boolean, destroyed?: boolean, pause?: () => void, resume?: () => void }} stream
 * @returns {Promise<string>}
 */
function readLineFromStream(stream) {
  const existing = STREAM_BUFFERS.get(stream) ?? "";
  const existingNl = existing.indexOf("\n");
  if (existingNl !== -1) {
    STREAM_BUFFERS.set(stream, existing.slice(existingNl + 1));
    return Promise.resolve(existing.slice(0, existingNl).replace(/\r$/, ""));
  }
  if (stream.readableEnded || stream.destroyed) {
    STREAM_BUFFERS.set(stream, "");
    return Promise.resolve(existing.replace(/\r$/, ""));
  }

  return new Promise((resolve) => {
    let buffer = existing;
    let settled = false;

    const finish = (/** @type {string} */ line, /** @type {string} */ rest) => {
      if (settled) return;
      settled = true;
      STREAM_BUFFERS.set(stream, rest);
      stream.removeListener("data", onData);
      stream.removeListener("end", onEnd);
      stream.removeListener("close", onEnd);
      stream.removeListener("error", onEnd);
      if (typeof stream.pause === "function") {
        stream.pause();
      }
      resolve(line.replace(/\r$/, ""));
    };

    const onData = (/** @type {Buffer | string} */ chunk) => {
      buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const nl = buffer.indexOf("\n");
      if (nl !== -1) {
        finish(buffer.slice(0, nl), buffer.slice(nl + 1));
      }
    };

    const onEnd = () => {
      finish(buffer, "");
    };

    stream.on("data", onData);
    stream.once("end", onEnd);
    stream.once("close", onEnd);
    stream.once("error", onEnd);
    if (typeof stream.resume === "function") {
      stream.resume();
    }
  });
}

/**
 * @param {Context} context
 * @returns {Promise<string>}
 */
async function readConfirmLine(context) {
  const rawStdin = /** @type {{ stdin?: unknown }} */ (context).stdin;
  if (typeof rawStdin === "function") {
    const val = await rawStdin();
    return typeof val === "string" ? val : "";
  }
  if (rawStdin && typeof rawStdin === "object") {
    const obj = /** @type {{ readLine?: () => Promise<string> | string, on?: unknown }} */ (rawStdin);
    if (typeof obj.readLine === "function") {
      const val = await obj.readLine();
      return typeof val === "string" ? val : "";
    }
    if (typeof obj.on === "function") {
      return readLineFromStream(
        /** @type {NodeJS.ReadableStream & { readableEnded?: boolean, destroyed?: boolean, pause?: () => void, resume?: () => void }} */ (
          rawStdin
        ),
      );
    }
  }
  if (context.stdout !== process.stdout) {
    return "";
  }
  return readLineFromStream(process.stdin);
}

/**
 * @param {Context} context
 * @param {string} promptText
 * @returns {Promise<boolean>}
 */
async function confirmPrompt(context, promptText) {
  context.stdout.write(promptText);
  const answer = await readConfirmLine(context);
  return answer.trim().toLowerCase() === "y";
}

/**
 * @param {{ staged: string[], unstaged: string[], untracked: string[] }} status
 * @returns {boolean}
 */
function hasDirtyEntries(status) {
  return status.staged.length > 0 || status.unstaged.length > 0 || status.untracked.length > 0;
}

/**
 * @param {Io} io
 * @param {string} repo
 * @param {Config} config
 * @returns {Promise<string>}
 */
async function resolveMainBranch(io, repo, config) {
  if (typeof config?.main_branch === "string" && config.main_branch.trim().length > 0) {
    return config.main_branch.trim();
  }
  try {
    return await defaultBranch(io, repo);
  } catch {
    return "main";
  }
}

/**
 * @param {Io} io
 * @param {string} repo
 * @param {string | null | undefined} laneBase
 * @param {string} fallbackBase
 * @param {{ allowOriginRemote?: boolean }} [opts]
 * @returns {Promise<string>}
 */
async function resolveComparisonBase(io, repo, laneBase, fallbackBase, opts = {}) {
  if (typeof laneBase === "string" && laneBase.trim().length > 0) {
    const candidate = laneBase.trim();
    if (await localBranchExists(io, repo, candidate)) {
      return candidate;
    }
    if (opts.allowOriginRemote) {
      if (await branchExists(io, repo, `refs/remotes/origin/${candidate}`)) {
        return candidate;
      }
      if (candidate.startsWith("origin/")) {
        const stripped = candidate.slice("origin/".length);
        if (
          stripped.length > 0 &&
          (await branchExists(io, repo, `refs/remotes/origin/${stripped}`))
        ) {
          return stripped;
        }
      }
    }
  }
  return fallbackBase;
}

/**
 * @param {Context} context
 * @returns {Promise<LocalRepoInfo>}
 */
async function inspectLocalRepoInfo(context) {
  const dir = await probeGitDir(context.local, context.cwd);
  if (dir === null) {
    return { inRepo: false, mainRoot: null, project: null, repoBase: null };
  }
  const mainRoot = await mainWorktreeRoot(context.local, context.cwd);
  const project = await projectOf(context.local, mainRoot);
  return {
    inRepo: true,
    mainRoot,
    project,
    repoBase: pathBaseName(mainRoot) || null,
  };
}

/**
 * @param {Context} context
 * @param {Config} config
 * @param {string} mainRoot
 * @param {string} rawName
 * @returns {Promise<{ worktree: string } | null>}
 */
async function findBrokenAdminWorktree(context, config, mainRoot, rawName) {
  /** @type {string} */
  let candidate;
  try {
    candidate = worktreePath(mainRoot, rawName, {
      worktreeDir: config.worktree_dir,
      home: context.home,
    });
  } catch {
    return null;
  }

  try {
    const identity = await captureWorktreeIdentity(context.local, candidate, {
      repo: mainRoot,
      allowBrokenAdmin: true,
    });
    if (identity.exists && identity.brokenAdmin) {
      return { worktree: identity.worktree };
    }
  } catch {}
  return null;
}

/**
 * @param {Context} context
 * @param {Lane | null} lane
 * @returns {Promise<{ driver: import("../types.mjs").LaneDriver | null, willSchedule: boolean, closingRefs: Set<string> }>}
 */
async function inspectLocalSessionState(context, lane) {
  /** @type {Set<string>} */
  const closingRefs = new Set();
  if (!lane || lane.headless) {
    return { driver: null, willSchedule: false, closingRefs };
  }
  const driver = await context.driverFor(lane.mux);
  let willSchedule = false;
  for (const ref of [lane.session, ...(Array.isArray(lane.extraWindows) ? lane.extraWindows : [])]) {
    if (typeof ref === "string" && ref.length > 0 && !closingRefs.has(ref)) {
      closingRefs.add(ref);
      if (!willSchedule && (await driver.isCurrent(ref))) {
        willSchedule = true;
      }
    }
  }
  return { driver, willSchedule, closingRefs };
}

/**
 * @param {Context} context
 * @param {TargetContext & { target: Extract<ResolvedTarget, { kind: "local" }> }} targetCtx
 * @param {{ keepBranch: boolean }} opts
 * @returns {Promise<{ scheduled: boolean }>}
 */
async function executeLocalRemoval(context, targetCtx, opts) {
  const { target, config: targetConfig, repoRoot, mainBranch, worktree } = targetCtx;
  const { driver, willSchedule, closingRefs } = await inspectLocalSessionState(
    context,
    target.lane,
  );

  if ((targetConfig.hooks.pre_remove?.length ?? 0) > 0 && existsSync(worktree)) {
    context.stdout.write("Running pre-remove commands...\n");
  }

  const effectiveKeepBranch = opts.keepBranch || !target.branch;
  const effectiveCwd = repoRoot && existsSync(repoRoot) ? repoRoot : await findNonRepoDir(context);
  const effectiveContext = withConfigContext(context, targetConfig, effectiveCwd);

  await removeLane(
    effectiveContext,
    {
      lane: target.lane,
      worktree,
      branch: target.branch,
      host: "local",
    },
    {
      hooks: true,
      keepBranch: effectiveKeepBranch,
      checked: true,
    },
  );

  if (target.stalePointer) {
    await removePointer(context, target.stalePointer);
  }

  if (target.lane && !target.lane.headless && driver) {
    const mainWin = await driver.find(
      null,
      sessionName(targetConfig.layout.windowPrefix, mainBranch),
    );
    if (mainWin && !closingRefs.has(mainWin)) {
      await driver.focus(mainWin);
    }
  }

  if (willSchedule) {
    if (target.branch && opts.keepBranch) {
      context.stdout.write(
        `✓ Scheduled removal of worktree '${target.handle}' (branch '${target.branch}' will be kept)\n`,
      );
    } else if (target.branch) {
      context.stdout.write(
        `✓ Scheduled removal of worktree '${target.handle}' and branch '${target.branch}'\n`,
      );
    } else {
      context.stdout.write(`✓ Scheduled removal of worktree '${target.handle}'\n`);
    }
  } else if (target.branch && opts.keepBranch) {
    context.stdout.write(
      `✓ Removed worktree '${target.handle}' (branch '${target.branch}' kept)\n`,
    );
  } else if (target.branch) {
    context.stdout.write(
      `✓ Removed worktree '${target.handle}' and branch '${target.branch}'\n`,
    );
  } else {
    context.stdout.write(`✓ Removed worktree '${target.handle}'\n`);
  }

  return { scheduled: willSchedule };
}

/**
 * @param {Context} context
 * @param {"all" | "gone"} mode
 * @param {{ force: boolean, keepBranch: boolean }} opts
 * @returns {Promise<number>}
 */
async function runBulkRemoval(context, mode, { force, keepBranch }) {
  const spec = BULK_MODE_SPEC[mode];
  const isWin = context.local.os === "windows";
  const mainRoot = await mainWorktreeRoot(context.local, context.cwd);
  const project = await projectOf(context.local, mainRoot);
  const config = await loadCallerConfig(context, force);
  const mainBranch = await resolveMainBranch(context.local, mainRoot, config);

  /** @type {Set<string> | null} */
  let goneSet = null;
  if (mode === "gone") {
    const fetchRes = await context.local.exec(["git", "fetch", "--prune"], {
      cwd: context.cwd,
      env: { GIT_TERMINAL_PROMPT: "0" },
    });
    if (fetchRes.code !== 0) {
      const detail = fetchRes.stderr.trim() || fetchRes.stdout.trim() || `exit ${fetchRes.code}`;
      throw new LaneError("error", `Failed to fetch with prune: ${detail}`);
    }
    goneSet = new Set(await goneBranches(context.local, mainRoot));
    if (goneSet.size === 0) {
      context.stdout.write(spec.emptyScanMessage);
      return 0;
    }
  }

  const entries = await listLanes(context.local, mainRoot, { host: "local" });
  const localPointers = (await listPointers(context)).filter(
    (p) => !p.forgotten && p.host === "local",
  );

  const candidates = entries.filter((entry) => {
    if (sameLocalPath(entry.worktree, mainRoot, isWin)) return false;
    if (!entry.branch) return false;
    if (entry.branch === mainBranch) return false;
    if (entry.foreign) return false;
    if (goneSet && !goneSet.has(entry.branch)) return false;
    return true;
  });

  if (candidates.length === 0) {
    context.stdout.write(spec.emptyScanMessage);
    return 0;
  }

  const checkUnmerged =
    spec.allowUnmergedSkip && !force && !keepBranch && config.confirm_unmerged_removal;

  /** @type {typeof candidates} */
  const toRemove = [];
  /** @type {typeof candidates} */
  const skippedUncommitted = [];
  /** @type {typeof candidates} */
  const skippedUnmerged = [];

  for (const entry of candidates) {
    if (!force && (await probeGitDir(context.local, entry.worktree)) !== null) {
      const status = await isClean(context.local, entry.worktree);
      if (hasDirtyEntries(status)) {
        skippedUncommitted.push(entry);
        continue;
      }
    }
    if (checkUnmerged && entry.branch && (await localBranchExists(context.local, mainRoot, entry.branch))) {
      const base = await resolveComparisonBase(
        context.local,
        mainRoot,
        entry.lane?.base ?? null,
        mainBranch,
      );
      const merged =
        entry.branch === base ||
        (await isMerged(context.local, mainRoot, { branch: entry.branch, into: base }));
      if (!merged) {
        skippedUnmerged.push(entry);
        continue;
      }
    }
    toRemove.push(entry);
  }

  if (toRemove.length === 0) {
    context.stdout.write(spec.noRemovableMessage);
    if (skippedUncommitted.length > 0) {
      context.stdout.write(
        `\nSkipped ${skippedUncommitted.length} worktree(s) with uncommitted changes:\n`,
      );
      for (const entry of skippedUncommitted) {
        context.stdout.write(`  - ${entry.branch}\n`);
      }
    }
    if (skippedUnmerged.length > 0) {
      context.stdout.write(
        `\nSkipped ${skippedUnmerged.length} worktree(s) with unmerged commits:\n`,
      );
      for (const entry of skippedUnmerged) {
        context.stdout.write(`  - ${entry.branch}\n`);
      }
    }
    context.stdout.write("\nUse --force to remove these anyway.\n");
    return 0;
  }

  context.stdout.write(`${spec.confirmationHeader}\n`);
  for (const entry of toRemove) {
    context.stdout.write(`  - ${entry.branch}\n`);
  }
  if (skippedUncommitted.length > 0) {
    context.stdout.write(
      `\nSkipping ${skippedUncommitted.length} worktree(s) with uncommitted changes:\n`,
    );
    for (const entry of skippedUncommitted) {
      context.stdout.write(`  - ${entry.branch}\n`);
    }
  }
  if (skippedUnmerged.length > 0) {
    context.stdout.write(
      `\nSkipping ${skippedUnmerged.length} worktree(s) with unmerged commits:\n`,
    );
    for (const entry of skippedUnmerged) {
      context.stdout.write(`  - ${entry.branch}\n`);
    }
  }

  if (!force) {
    const allWord = spec.emphasizeAll ? "ALL " : "";
    const confirmed = await confirmPrompt(
      context,
      `\nAre you sure you want to remove ${allWord}${toRemove.length} worktree(s)? [y/N] `,
    );
    if (!confirmed) {
      context.stdout.write("Aborted.\n");
      return 0;
    }
  }

  /** @type {typeof candidates} */
  const nonCurrent = [];
  /** @type {typeof candidates} */
  const currentLast = [];
  for (const entry of toRemove) {
    const { willSchedule } = await inspectLocalSessionState(context, entry.lane);
    if (willSchedule) currentLast.push(entry);
    else nonCurrent.push(entry);
  }
  const ordered = [...nonCurrent, ...currentLast];

  let removedCount = 0;
  let scheduledCount = 0;
  /** @type {Array<{ label: string, error: string }>} */
  const failures = [];

  for (const entry of ordered) {
    const handle = entry.lane?.handle || pathBaseName(entry.worktree) || entry.branch || entry.worktree;
    const stalePointer =
      entry.lane === null
        ? localPointers.find((p) => sameLocalPath(p.worktree, entry.worktree, isWin)) ?? null
        : null;
    try {
      const { scheduled } = await executeLocalRemoval(
        context,
        {
          target: {
            kind: "local",
            handle,
            worktree: entry.worktree,
            branch: entry.branch,
            lane: entry.lane,
            brokenAdmin: false,
            isMain: false,
            stalePointer,
            pointer: stalePointer,
          },
          repoRoot: mainRoot,
          project,
          worktree: entry.worktree,
          sameRepo: true,
          config,
          mainBranch,
          wtExists: true,
        },
        { keepBranch },
      );
      if (scheduled) scheduledCount++;
      else removedCount++;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      failures.push({ label: entry.branch ?? handle, error: msg });
    }
  }

  if (removedCount > 0) {
    context.stdout.write(`\n✓ Successfully removed ${removedCount} worktree(s)\n`);
  }
  if (scheduledCount > 0) {
    context.stdout.write(`\n✓ Scheduled removal of ${scheduledCount} worktree(s)\n`);
  }
  if (failures.length > 0) {
    context.stderr.write(`\nFailed to remove ${failures.length} worktree(s):\n`);
    for (const f of failures) {
      context.stderr.write(`  - ${f.label}: ${f.error}\n`);
    }
  }

  return 0;
}

/**
 * @param {Context} context
 * @param {string | null} rawName
 * @param {LocalRepoInfo} localRepo
 * @param {Config} config
 * @param {Pointer[]} pointersBefore
 * @returns {Promise<ResolvedTarget>}
 */
async function resolveSpecifiedTarget(context, rawName, localRepo, config, pointersBefore) {
  if (rawName === "") {
    throw new LaneError(
      "error",
      "Worktree '' not found. Use 'lane list' to see available worktrees.",
    );
  }
  const isWin = context.local.os === "windows";

  try {
    const found = await findTarget(context, rawName);
    if (found.host !== "local") {
      const matchingRemotePtr =
        pointersBefore.find(
          (p) =>
            p.host === found.host &&
            (normalizeGitPath(p.worktree) === normalizeGitPath(found.worktree) ||
              (found.lane &&
                p.project === found.lane.project &&
                p.handle === found.lane.handle)),
        ) ?? null;
      return {
        kind: "remote",
        handle: found.lane?.handle || pathBaseName(found.worktree) || String(rawName ?? ""),
        host: found.host,
        worktree: found.worktree,
        branch: found.branch ?? found.lane?.branch ?? null,
        lane: found.lane,
        pointer: matchingRemotePtr,
        unreachable: false,
      };
    }

    const existsWithGitDir = (await probeGitDir(context.local, found.worktree)) !== null;
    const isMain = Boolean(
      localRepo.mainRoot && sameLocalPath(found.worktree, localRepo.mainRoot, isWin),
    );
    const matchingLocalPtr =
      found.lane === null
        ? pointersBefore.find(
            (p) => p.host === "local" && sameLocalPath(p.worktree, found.worktree, isWin),
          ) ?? null
        : null;
    const handle =
      found.lane?.handle ||
      matchingLocalPtr?.handle ||
      pathBaseName(found.worktree) ||
      String(rawName ?? "");
    const branch = existsWithGitDir
      ? await currentBranch(context.local, found.worktree)
      : (found.branch ?? found.lane?.branch ?? null);

    return {
      kind: "local",
      handle,
      worktree: found.worktree,
      branch,
      lane: found.lane,
      brokenAdmin: false,
      isMain,
      stalePointer: matchingLocalPtr,
      pointer: matchingLocalPtr,
    };
  } catch (err) {
    if (!(err instanceof LaneError)) {
      throw err;
    }

    if (err.kind === "ambiguous") {
      throw new LaneError("error", err.message);
    }

    if (err.kind === "notFound") {
      const lookupName = rawName ?? resolveNameFromPath(context.cwd);
      const pointersAfter = (await listPointers(context)).filter((p) => !p.forgotten);
      const afterKeys = new Set(pointersAfter.map(pointerKeyOf));
      const disappeared = pointersBefore.filter((p) => !afterKeys.has(pointerKeyOf(p)));

      if (lookupName && disappeared.length > 0) {
        const vanishedMatches = matchPointersByName(disappeared, lookupName, localRepo);
        if (vanishedMatches.length === 1) {
          const ptr = vanishedMatches[0];
          if (ptr.host !== "local") {
            return {
              kind: "remote",
              handle: ptr.handle,
              host: ptr.host,
              worktree: ptr.worktree,
              branch: ptr.branch ?? null,
              lane: pointerToSyntheticLane(ptr),
              pointer: ptr,
              unreachable: false,
            };
          }
          return {
            kind: "local",
            handle: ptr.handle,
            worktree: ptr.worktree,
            branch: ptr.branch ?? null,
            lane: pointerToSyntheticLane(ptr),
            brokenAdmin: false,
            isMain: false,
            stalePointer: null,
            pointer: ptr,
          };
        }
      }

      if (lookupName && pointersAfter.length > 0) {
        const remoteAfter = pointersAfter.filter((p) => p.host !== "local");
        const pulledCandidates = matchPointersByName(remoteAfter, lookupName, localRepo);
        if (pulledCandidates.length === 1) {
          const ptr = pulledCandidates[0];
          try {
            const hostIo = await context.ioFor(ptr.host, ptr.mux);
            const lane = await readLane(hostIo, ptr.worktree);
            if (lane && lane.homecoming?.stage === "pulled") {
              return {
                kind: "remote",
                handle: lane.handle,
                host: lane.host,
                worktree: lane.worktree,
                branch: lane.branch || ptr.branch || null,
                lane,
                pointer: ptr,
                unreachable: false,
              };
            }
          } catch {}
        }
      }

      if (rawName !== null && localRepo.inRepo && localRepo.mainRoot) {
        const broken = await findBrokenAdminWorktree(context, config, localRepo.mainRoot, rawName);
        if (broken) {
          const stalePtr =
            pointersBefore.find(
              (p) => p.host === "local" && sameLocalPath(p.worktree, broken.worktree, isWin),
            ) ?? null;
          return {
            kind: "local",
            handle: rawName,
            worktree: broken.worktree,
            branch: null,
            lane: null,
            brokenAdmin: true,
            isMain: false,
            stalePointer: stalePtr,
            pointer: stalePtr,
          };
        }
      } else if (rawName === null && !localRepo.inRepo) {
        try {
          const cwdIdentity = await captureWorktreeIdentity(context.local, context.cwd, {
            allowBrokenAdmin: true,
          });
          if (cwdIdentity.exists && cwdIdentity.brokenAdmin) {
            const stalePtr =
              pointersBefore.find(
                (p) =>
                  p.host === "local" && sameLocalPath(p.worktree, cwdIdentity.worktree, isWin),
              ) ?? null;
            return {
              kind: "local",
              handle: stalePtr?.handle || pathBaseName(cwdIdentity.worktree) || context.cwd,
              worktree: cwdIdentity.worktree,
              branch: null,
              lane: null,
              brokenAdmin: true,
              isMain: false,
              stalePointer: stalePtr,
              pointer: stalePtr,
            };
          }
        } catch {}
      }

      const display = rawName ?? context.cwd;
      throw new LaneError(
        "error",
        `Worktree '${display}' not found. Use 'lane list' to see available worktrees.`,
      );
    }

    if (err.kind === "error" && rawName !== null) {
      const remotePointers = pointersBefore.filter((p) => p.host !== "local");
      const matches = matchPointersByName(remotePointers, rawName, localRepo);
      if (matches.length === 1) {
        const ptr = matches[0];
        return {
          kind: "remote",
          handle: ptr.handle,
          host: ptr.host,
          worktree: ptr.worktree,
          branch: ptr.branch ?? null,
          lane: pointerToSyntheticLane(ptr),
          pointer: ptr,
          unreachable: true,
        };
      }
      if (matches.length > 1) {
        const labels = matches.map((p) => `${p.project}:${p.handle} (${p.host})`).join(", ");
        throw new LaneError("error", `Ambiguous target '${rawName}': matches ${labels}`);
      }
    }

    throw err;
  }
}

/**
 * @param {Context} context
 * @param {TargetContext & { target: Extract<ResolvedTarget, { kind: "remote" }> }} targetCtx
 * @param {{ force: boolean, keepBranch: boolean }} opts
 * @returns {Promise<void>}
 */
async function executeRemoteRemoval(context, targetCtx, { force, keepBranch }) {
  const { target, config, repoRoot, worktree } = targetCtx;
  const lane = target.lane;
  const stage = lane?.homecoming?.stage ?? null;

  if ((stage === "hydrating" || stage === "conflicted") && !force) {
    const localCopy = lane?.homecoming?.local ?? "<unknown>";
    throw new LaneError(
      "error",
      `A merge of '${target.handle}' is in progress in ${localCopy}; finish it with \`lane merge ${target.handle}\`, or pass --force to remove the remote workspace and keep that copy`,
    );
  }

  const isCleanupOnly = stage === "merged" || stage === "pulled";
  let unreachable = target.unreachable;
  let existed = false;
  const branch = target.branch || lane?.branch || null;
  const effectiveCwd = repoRoot && existsSync(repoRoot) ? repoRoot : await findNonRepoDir(context);
  const effectiveContext = withConfigContext(context, config, effectiveCwd);

  if (!isCleanupOnly && !unreachable && (!force || keepBranch)) {
    const hostEntry =
      config?.hosts && Object.hasOwn(config.hosts, target.host) ? config.hosts[target.host] : null;
    if (!hostEntry) {
      unreachable = true;
    } else {
      const mux = lane?.mux ?? target.pointer?.mux ?? "rex";
      /** @type {Io | null} */
      let hostIo = null;
      /** @type {import("../teardown.mjs").WorktreeIdentity | null} */
      let identity = null;
      const configuredClone = lane?.project ? clonePath(hostEntry, lane.project) : null;

      try {
        hostIo = await effectiveContext.ioFor(target.host, mux);
        identity = await captureWorktreeIdentity(hostIo, worktree, {
          repo: configuredClone,
          allowBrokenAdmin: true,
        });
      } catch (err) {
        if (err instanceof LaneError && err.message.startsWith("Refusing to clean up")) {
          throw err;
        }
        unreachable = true;
      }

      if (!unreachable && hostIo && identity) {
        existed = identity.exists;

        if (!force && identity.exists) {
          const status = await isClean(hostIo, worktree);
          /** @type {string[]} */
          const dirtyPaths = [];
          const seen = new Set();
          const addDirty = (/** @type {string} */ p) => {
            if (!seen.has(p)) {
              seen.add(p);
              dirtyPaths.push(p);
            }
          };

          for (const p of status.staged) addDirty(p);
          for (const p of status.unstaged) addDirty(p);
          for (const p of status.untracked) {
            if (repoRoot) {
              if (await isPathIgnored(context.local, repoRoot, p)) {
                continue;
              }
            }
            addDirty(p);
          }

          if (dirtyPaths.length > 0) {
            const lines = dirtyPaths.map((p) => `  - ${p}`).join("\n");
            throw new LaneError(
              "error",
              `Remote workspace '${target.handle}' on '${target.host}' has uncommitted changes:\n${lines}\nCannot remove it; use --force to override.`,
            );
          }

          if (!keepBranch && config.confirm_unmerged_removal && branch) {
            const hostRepo =
              identity.repo ?? configuredClone ?? (await mainWorktreeRoot(hostIo, worktree));
            if (await localBranchExists(hostIo, hostRepo, branch)) {
              const hostDefault = await resolveMainBranch(hostIo, hostRepo, config);
              const laneBase =
                typeof lane?.base === "string" && lane.base.trim().length > 0
                  ? lane.base.trim()
                  : null;
              let laneRefresh = null;
              if (laneBase) {
                laneRefresh = await refreshOriginBase(hostIo, hostRepo, laneBase);
              }
              const base = await resolveComparisonBase(
                hostIo,
                hostRepo,
                laneBase,
                hostDefault,
                { allowOriginRemote: true },
              );
              const refreshResult =
                laneRefresh && (base === laneBase || base === laneRefresh.shortBase)
                  ? laneRefresh
                  : await refreshOriginBase(hostIo, hostRepo, base);
              const refreshFailed =
                refreshResult.hasOrigin && refreshResult.hasCachedRef && !refreshResult.ok;
              const merged =
                branch === base ||
                (!refreshFailed &&
                  (await isMerged(hostIo, hostRepo, { branch, into: base, preferOrigin: true })));
              if (!merged) {
                context.stdout.write(
                  `The following branches have commits not merged into their base:\n  - ${branch} (base: ${base})\n\nThis will delete the remote worktree on '${target.host}', its agent and branch.\n`,
                );
                const confirmed = await confirmPrompt(
                  context,
                  "Are you sure you want to continue? [y/N] ",
                );
                if (!confirmed) {
                  context.stdout.write("Aborted.\n");
                  return;
                }
              }
            }
          }
        }
      }
    }
  }

  await removeLane(
    effectiveContext,
    {
      lane,
      worktree,
      branch,
      host: target.host,
    },
    {
      hooks: true,
      keepBranch: isCleanupOnly ? false : keepBranch,
      checked: true,
      forget: force,
    },
  );

  const wasForgotten = Boolean(
    lane &&
      (await listPointers(context)).some(
        (p) =>
          p.forgotten === true &&
          p.project === lane.project &&
          p.handle === lane.handle &&
          p.host === lane.host,
      ),
  );
  if (wasForgotten) {
    return;
  }

  if (keepBranch && !isCleanupOnly && existed && branch) {
    context.stdout.write(`✓ Kept branch '${branch}' locally\n`);
  }
  if (lane?.homecoming?.local && existsSync(join(lane.homecoming.local, ".git"))) {
    context.stdout.write(
      `The local copy at ${lane.homecoming.local} stays a local worktree (\`lane remove ${target.handle}\` removes it)\n`,
    );
  }
  context.stdout.write(`✓ Removed remote workspace '${target.handle}' from '${target.host}'\n`);
}

/**
 * @param {Context} context
 * @param {Extract<ResolvedTarget, { kind: "local" }>} target
 * @param {LocalRepoInfo} localRepo
 * @returns {Promise<string | null>}
 */
async function resolveTargetMainRoot(context, target, localRepo) {
  if (!target.brokenAdmin && (await probeGitDir(context.local, target.worktree)) !== null) {
    try {
      return await mainWorktreeRoot(context.local, target.worktree);
    } catch {}
  }

  if (target.brokenAdmin) {
    try {
      const identity = await captureWorktreeIdentity(context.local, target.worktree, {
        allowBrokenAdmin: true,
      });
      if (identity.repo) return identity.repo;
    } catch {}
  }

  const controllerRoot =
    target.pointer?.controllerRoot ?? target.stalePointer?.controllerRoot ?? null;
  if (controllerRoot && (await probeGitDir(context.local, controllerRoot)) !== null) {
    try {
      return await mainWorktreeRoot(context.local, controllerRoot);
    } catch {}
  }

  const containerRepo = containerRepoNameFromPath(target.worktree);
  if (containerRepo) {
    const siblingRepo = join(pathDirName(pathDirName(target.worktree)), containerRepo);
    if ((await probeGitDir(context.local, siblingRepo)) !== null) {
      try {
        return await mainWorktreeRoot(context.local, siblingRepo);
      } catch {}
    }
  }

  if (
    localRepo.inRepo &&
    localRepo.mainRoot &&
    (!target.lane?.project || !localRepo.project || target.lane.project === localRepo.project)
  ) {
    return localRepo.mainRoot;
  }

  return null;
}

/**
 * @param {Context} context
 * @returns {Promise<string>}
 */
async function findNonRepoDir(context) {
  /** @type {string[]} */
  const candidates = [context.dirs.config, tmpdir(), "/"];
  for (const dir of candidates) {
    if (dir && existsSync(dir) && (await probeGitDir(context.local, dir)) === null) {
      return dir;
    }
  }
  return context.dirs.config;
}

/**
 * @param {Context} context
 * @returns {Promise<Config>}
 */
async function loadUserOnlyConfig(context) {
  const dir = await findNonRepoDir(context);
  return loadConfig(context.local, { configDir: context.dirs.config, cwd: dir });
}

/**
 * @param {Context} context
 * @param {boolean} force
 * @returns {Promise<Config>}
 */
async function loadCallerConfig(context, force) {
  try {
    return await context.config();
  } catch (err) {
    if (!force) throw err;
    return loadUserOnlyConfig(context);
  }
}

/**
 * @param {Context} context
 * @param {Config} config
 * @param {string} [cwd]
 * @returns {Context}
 */
function withConfigContext(context, config, cwd = context.cwd) {
  const next = defaultContext({
    cwd,
    home: context.home,
    env: context.env,
    dirs: context.dirs,
    local: context.local,
    self: context.self,
    stdout: context.stdout,
    stderr: context.stderr,
    now: context.now,
    driverFor: context.driverFor,
    config: async () => config,
  });
  if ("stdin" in context) {
    /** @type {Record<string, unknown>} */ (next).stdin =
      /** @type {Record<string, unknown>} */ (context).stdin;
  }
  return next;
}

/**
 * @param {Context} context
 * @param {boolean} force
 * @returns {Promise<{ config: Config, error: Error | null, usedFallback: boolean }>}
 */
async function tryLoadCallerConfig(context, force) {
  try {
    return { config: await context.config(), error: null, usedFallback: false };
  } catch (err) {
    const fallback = await loadUserOnlyConfig(context);
    if (force) {
      return { config: fallback, error: null, usedFallback: true };
    }
    return {
      config: fallback,
      error: err instanceof Error ? err : new Error(String(err)),
      usedFallback: true,
    };
  }
}

/**
 * @param {Context} context
 * @param {{ config: Config, error: Error | null }} callerState
 * @param {LocalRepoInfo} localRepo
 * @param {ResolvedTarget} target
 * @param {{ force: boolean, isWin: boolean }} opts
 * @returns {Promise<TargetContext>}
 */
async function resolveTargetContext(context, callerState, localRepo, target, { force, isWin }) {
  if (target.kind === "remote") {
    const project = target.lane?.project ?? target.pointer?.project ?? null;
    const sameRepo = Boolean(
      localRepo.inRepo &&
        localRepo.mainRoot &&
        localRepo.project &&
        project &&
        localRepo.project === project,
    );
    let repoRoot = sameRepo ? localRepo.mainRoot : null;
    if (!repoRoot && target.pointer?.controllerRoot) {
      if ((await probeGitDir(context.local, target.pointer.controllerRoot)) !== null) {
        try {
          repoRoot = await mainWorktreeRoot(context.local, target.pointer.controllerRoot);
        } catch {}
      }
    }

    /** @type {Config} */
    let config;
    if (sameRepo) {
      if (callerState.error) throw callerState.error;
      config = callerState.config;
    } else {
      try {
        config = repoRoot
          ? await loadConfig(context.local, { configDir: context.dirs.config, cwd: repoRoot })
          : await loadUserOnlyConfig(context);
      } catch (err) {
        if (!force) throw err;
        config = await loadUserOnlyConfig(context);
      }
    }

    return {
      target,
      repoRoot,
      project,
      worktree: target.worktree,
      sameRepo,
      config,
      mainBranch: config.main_branch?.trim() || "main",
      wtExists: false,
    };
  }

  const repoRoot = await resolveTargetMainRoot(context, target, localRepo);
  const wtExists = !target.brokenAdmin && (await probeGitDir(context.local, target.worktree)) !== null;
  const sameRepo = Boolean(
    repoRoot && localRepo.mainRoot && sameLocalPath(repoRoot, localRepo.mainRoot, isWin),
  );

  let project = sameRepo
    ? (localRepo.project ?? target.lane?.project ?? target.pointer?.project ?? null)
    : (target.lane?.project ?? target.pointer?.project ?? null);
  if (!project && repoRoot) {
    try {
      project = await projectOf(context.local, repoRoot);
    } catch {}
  }

  /** @type {Config} */
  let config;
  if (sameRepo) {
    if (callerState.error) throw callerState.error;
    config = callerState.config;
  } else {
    try {
      if (wtExists) {
        config = await loadConfig(context.local, {
          configDir: context.dirs.config,
          cwd: target.worktree,
        });
      } else if (repoRoot) {
        config = await loadConfig(context.local, {
          configDir: context.dirs.config,
          cwd: repoRoot,
        });
      } else {
        config = await loadUserOnlyConfig(context);
      }
    } catch (err) {
      if (!force) throw err;
      config = await loadUserOnlyConfig(context);
    }
  }

  const mainBranch = repoRoot
    ? await resolveMainBranch(context.local, repoRoot, config)
    : config.main_branch?.trim() || "main";

  return {
    target,
    repoRoot,
    project,
    worktree: target.worktree,
    sameRepo,
    config,
    mainBranch,
    wtExists,
  };
}

/**
 * @param {TargetContext & { target: Extract<ResolvedTarget, { kind: "local" }> }} item
 * @param {boolean} isWin
 * @returns {boolean}
 */
function isMainWorktreeTarget(item, isWin) {
  return Boolean(
    item.target.isMain ||
      (item.repoRoot && sameLocalPath(item.worktree, item.repoRoot, isWin)),
  );
}

/**
 * @param {TargetContext & { target: Extract<ResolvedTarget, { kind: "local" }> }} item
 * @param {{ keepBranch: boolean, isWin: boolean }} opts
 */
function assertLocalTargetRemovable(item, { keepBranch, isWin }) {
  const { target, repoRoot, mainBranch } = item;
  if (isMainWorktreeTarget(item, isWin)) {
    const msg =
      target.branch && repoRoot
        ? `Cannot remove branch '${target.branch}' because it is checked out in the main worktree at '${repoRoot}'. Switch the main worktree to a different branch first, or create a linked worktree for '${target.branch}'.`
        : "Cannot remove the main worktree";
    throw new LaneError("error", msg);
  }
  if (target.brokenAdmin && !keepBranch) {
    throw new LaneError(
      "error",
      `Worktree '${target.handle}' has broken Git metadata, so its branch cannot be determined. Use --keep-branch to remove only the worktree directory.`,
    );
  }
  if (target.branch && target.branch === mainBranch) {
    throw new LaneError("error", `Cannot delete the main branch ('${mainBranch}')`);
  }
}

/**
 * @param {Context} context
 * @param {Array<string | null>} names
 * @param {{ force: boolean, keepBranch: boolean }} opts
 * @returns {Promise<number>}
 */
async function runSpecifiedRemoval(context, names, { force, keepBranch }) {
  const isWin = context.local.os === "windows";
  const callerState = await tryLoadCallerConfig(context, force);
  const lookupContext = callerState.usedFallback
    ? withConfigContext(context, callerState.config)
    : context;
  const localRepo = await inspectLocalRepoInfo(context);
  const batchPointersBefore = (await listPointers(context)).filter((p) => !p.forgotten);

  /** @type {ResolvedTarget[]} */
  const resolved = [];
  const seenKeys = new Set();

  for (const rawName of names) {
    const target = await resolveSpecifiedTarget(
      lookupContext,
      rawName,
      localRepo,
      callerState.config,
      batchPointersBefore,
    );
    const key =
      target.kind === "local"
        ? `local\0${canonLocal(target.worktree)}`
        : `${target.host}\0${normalizeGitPath(target.worktree)}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      resolved.push(target);
    }
  }

  /** @type {Array<TargetContext & { target: Extract<ResolvedTarget, { kind: "remote" }> }>} */
  const remoteContexts = [];
  /** @type {Array<TargetContext & { target: Extract<ResolvedTarget, { kind: "local" }> }>} */
  const localContexts = [];

  for (const target of resolved) {
    const targetCtx = await resolveTargetContext(context, callerState, localRepo, target, {
      force,
      isWin,
    });
    if (targetCtx.target.kind === "remote") {
      remoteContexts.push(
        /** @type {TargetContext & { target: Extract<ResolvedTarget, { kind: "remote" }> }} */ (
          targetCtx
        ),
      );
    } else {
      localContexts.push(
        /** @type {TargetContext & { target: Extract<ResolvedTarget, { kind: "local" }> }} */ (
          targetCtx
        ),
      );
    }
  }

  let remoteFailures = 0;
  for (const remoteCtx of remoteContexts) {
    try {
      await executeRemoteRemoval(context, remoteCtx, {
        force,
        keepBranch,
      });
    } catch (err) {
      if (resolved.length === 1) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      context.stderr.write(`✗ ${msg}\n`);
      remoteFailures++;
    }
  }

  if (localContexts.length > 0) {
    /** @type {typeof localContexts} */
    let executionQueue = localContexts;

    if (!force) {
      /** @type {Array<Extract<ResolvedTarget, { kind: "local" }>>} */
      const uncommitted = [];
      /** @type {Array<{ item: (typeof localContexts)[number], base: string }>} */
      const unmerged = [];
      /** @type {typeof localContexts} */
      const safe = [];

      for (const item of localContexts) {
        const { target, repoRoot, mainBranch, config: targetConfig, wtExists, worktree } = item;
        if (wtExists) {
          const status = await isClean(context.local, worktree);
          if (hasDirtyEntries(status)) {
            uncommitted.push(target);
            continue;
          }
        }
        if (target.brokenAdmin && !keepBranch) {
          throw new LaneError(
            "error",
            `Worktree '${target.handle}' has broken Git metadata, so its branch cannot be determined. Use --keep-branch to remove only the worktree directory.`,
          );
        }
        if (
          !isMainWorktreeTarget(item, isWin) &&
          !keepBranch &&
          targetConfig.confirm_unmerged_removal &&
          target.branch &&
          repoRoot &&
          (await localBranchExists(context.local, repoRoot, target.branch))
        ) {
          const base = await resolveComparisonBase(
            context.local,
            repoRoot,
            target.lane?.base ?? null,
            mainBranch,
          );
          const merged =
            target.branch === base ||
            (await isMerged(context.local, repoRoot, { branch: target.branch, into: base }));
          if (!merged) {
            unmerged.push({ item, base });
            continue;
          }
        }
        safe.push(item);
      }

      if (uncommitted.length > 0) {
        context.stderr.write("The following worktrees have uncommitted changes:\n");
        for (const t of uncommitted) {
          context.stderr.write(`  - ${t.handle}\n`);
        }
        throw new LaneError(
          "error",
          "Cannot remove worktrees with uncommitted changes. Use --force to override.",
        );
      }

      if (unmerged.length > 0) {
        context.stdout.write("The following branches have commits not merged into their base:\n");
        for (const entry of unmerged) {
          context.stdout.write(`  - ${entry.item.target.branch} (base: ${entry.base})\n`);
        }
        context.stdout.write("\nThis will delete the worktree, window, and local branch.\n");
        const confirmed = await confirmPrompt(
          context,
          "Are you sure you want to continue? [y/N] ",
        );
        if (!confirmed) {
          context.stdout.write("Aborted.\n");
          if (remoteFailures > 0) {
            throw new LaneError(
              "error",
              `${remoteFailures} remote workspace(s) could not be removed`,
            );
          }
          return 0;
        }
        for (const entry of unmerged) {
          safe.push(entry.item);
        }
      }

      executionQueue = safe;
    }

    /** @type {typeof localContexts} */
    const nonCurrent = [];
    /** @type {typeof localContexts} */
    const currentLast = [];
    for (const item of executionQueue) {
      const { willSchedule } = await inspectLocalSessionState(context, item.target.lane);
      if (willSchedule) currentLast.push(item);
      else nonCurrent.push(item);
    }

    const orderedLocals = [...nonCurrent, ...currentLast];
    if (force && orderedLocals.length > 1) {
      /** @type {Array<{ handle: string, error: string }>} */
      const failed = [];
      for (const item of orderedLocals) {
        try {
          assertLocalTargetRemovable(item, { keepBranch, isWin });
          await executeLocalRemoval(context, item, { keepBranch });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          failed.push({ handle: item.target.handle, error: msg });
        }
      }
      if (failed.length > 0) {
        context.stderr.write(`\nFailed to remove ${failed.length} worktree(s):\n`);
        for (const f of failed) {
          context.stderr.write(`  - ${f.handle}: ${f.error}\n`);
        }
        throw new LaneError("error", "Some worktrees could not be removed");
      }
    } else {
      for (const item of orderedLocals) {
        assertLocalTargetRemovable(item, { keepBranch, isWin });
        await executeLocalRemoval(context, item, { keepBranch });
      }
    }
  }

  if (remoteFailures > 0) {
    throw new LaneError(
      "error",
      `${remoteFailures} remote workspace(s) could not be removed`,
    );
  }

  return 0;
}

/** @type {import("../types.mjs").Command} */
export const command = {
  name: "remove",
  aliases: ["rm"],
  summary: "Remove worktrees, their sessions, and their branches",
  flags: [
    {
      long: "gone",
      summary: "Remove worktrees whose upstream remote branch is gone",
    },
    {
      long: "all",
      summary: "Remove all linked worktrees except the main worktree",
    },
    {
      long: "force",
      short: "f",
      summary: "Skip confirmation prompts and uncommitted-changes checks",
    },
    {
      long: "keep-branch",
      short: "k",
      summary: "Keep the local branch after removing the worktree",
    },
  ],
  positionals: [
    {
      name: "names",
      required: false,
      variadic: true,
    },
  ],
  subcommands: [],
  async run(context, args) {
    const mode = parseRemoveMode(args);
    if (mode.kind === "bulk") {
      return runBulkRemoval(context, mode.mode, {
        force: mode.force,
        keepBranch: mode.keepBranch,
      });
    }
    return runSpecifiedRemoval(context, mode.names, {
      force: mode.force,
      keepBranch: mode.keepBranch,
    });
  },
};
