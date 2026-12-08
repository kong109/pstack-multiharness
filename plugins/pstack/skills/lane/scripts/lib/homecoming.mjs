import { LaneError } from "./errors.mjs";
import { syncFiles } from "./files.mjs";
import {
  branchDelete,
  bringHome,
  dropRemoteBranch,
  inspectPath,
  localBranchExists,
  mainWorktreeRoot,
  normalizeGitPath,
  pruneWorktrees,
  worktreeAdd,
  worktreeList,
  worktreeRemove,
} from "./git.mjs";
import { runHooks } from "./hooks.mjs";
import { worktreePath, writeLane } from "./lanes.mjs";

/**
 * @typedef {import("./types.mjs").Context} Context
 * @typedef {import("./types.mjs").Io} Io
 * @typedef {import("./types.mjs").Lane} Lane
 * @typedef {import("./types.mjs").Landing} Landing
 * @typedef {NonNullable<Lane["homecoming"]>} HomecomingRecord
 */

const VALID_STAGES = new Set(["hydrating", "conflicted", "merged", "pulled"]);

const RM_RF_SCRIPT =
  'const fs=require("node:fs");fs.rmSync(process.argv[1],{recursive:true,force:true});';

/**
 * @param {string} base
 * @param {string} child
 * @returns {string}
 */
function joinNormalized(base, child) {
  const normBase = normalizeGitPath(base);
  const normChild = normalizeGitPath(child).replace(/^\/+/, "");
  if (!normBase) return normChild;
  if (!normChild) return normBase;
  if (normBase === "/" || /^[A-Za-z]:\/$/.test(normBase)) {
    return `${normBase}${normChild}`;
  }
  return `${normBase}/${normChild}`;
}

/**
 * @param {unknown} err
 * @returns {string}
 */
function errorDetail(err) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * @param {Lane} lane
 */
function validateLane(lane) {
  if (!lane || typeof lane !== "object") {
    throw new LaneError("error", "Invalid lane: expected an object");
  }
  for (const field of ["handle", "host", "mux", "worktree", "branch"]) {
    const val = /** @type {Record<string, unknown>} */ (lane)[field];
    if (!isNonEmptyString(val)) {
      throw new LaneError("error", `Invalid lane: missing required field '${field}'`);
    }
  }
  if (lane.host === "local") {
    throw new LaneError("error", `'${lane.handle}' is already a local lane`);
  }
  if (lane.homecoming != null) {
    if (typeof lane.homecoming !== "object") {
      throw new LaneError("error", "Invalid homecoming record: expected an object");
    }
    if (!VALID_STAGES.has(lane.homecoming.stage)) {
      throw new LaneError(
        "error",
        `Unknown homecoming stage: ${String(lane.homecoming.stage)}`,
      );
    }
    if (!isNonEmptyString(lane.homecoming.local)) {
      throw new LaneError("error", "Invalid homecoming record: missing 'local' path");
    }
  }
}

/**
 * @param {{ hooks: boolean }} opts
 * @returns {{ hooks: boolean }}
 */
function validateHydrateOpts(opts) {
  if (!opts || typeof opts !== "object") {
    throw new LaneError("error", "hydrateLane requires an options object");
  }
  return { hooks: opts.hooks === true };
}

/**
 * @param {{ kind: "merge" | "pull", hooks: boolean, land: Landing }} opts
 * @returns {{ kind: "merge" | "pull", hooks: boolean, land: Landing }}
 */
function validateComeHomeOpts(opts) {
  if (!opts || typeof opts !== "object") {
    throw new LaneError("error", "comeHome requires an options object");
  }
  if (opts.kind !== "merge" && opts.kind !== "pull") {
    throw new LaneError("error", `Invalid homecoming kind: ${String(opts.kind)}`);
  }
  if (typeof opts.land !== "function") {
    throw new LaneError("error", "comeHome requires a 'land' callback function");
  }
  return { kind: opts.kind, hooks: opts.hooks === true, land: opts.land };
}

/**
 * @param {Lane} lane
 * @param {"merge" | "pull"} kind
 * @param {boolean} copyPresent
 * @returns {
 *   | { action: "startFresh" }
 *   | { action: "discardAndStart" }
 *   | { action: "resumeConflicted" }
 *   | { action: "alreadyLanded" }
 *   | { action: "refuse", message: string }
 * }
 */
function planResume(lane, kind, copyPresent) {
  const record = lane.homecoming;
  if (record == null) {
    return { action: "startFresh" };
  }
  switch (record.stage) {
    case "hydrating":
      return { action: "discardAndStart" };
    case "conflicted":
      if (!copyPresent) {
        return { action: "discardAndStart" };
      }
      if (kind === "merge") {
        return { action: "resumeConflicted" };
      }
      return {
        action: "refuse",
        message: `'${lane.handle}' has a merge in progress in ${record.local}; finish it with \`lane merge ${lane.handle}\``,
      };
    case "merged":
      if (kind === "merge") {
        return { action: "alreadyLanded" };
      }
      return {
        action: "refuse",
        message: `'${lane.handle}' is already merged; \`lane merge ${lane.handle}\` finishes removing its remote workspace`,
      };
    case "pulled":
      if (kind === "pull") {
        return { action: "alreadyLanded" };
      }
      return {
        action: "refuse",
        message: `'${lane.handle}' was pulled to ${record.local}; merge that worktree instead`,
      };
    default:
      throw new LaneError("error", `Unknown homecoming stage: ${String(record.stage)}`);
  }
}

/**
 * @param {Io} io
 * @param {string} copyPath
 * @returns {Promise<boolean>}
 */
async function copyExists(io, copyPath) {
  if (!isNonEmptyString(copyPath)) return false;
  const dirState = await inspectPath(io, copyPath);
  if (dirState !== "nonempty") return false;
  return (await inspectPath(io, joinNormalized(copyPath, ".git"))) !== "missing";
}

/**
 * @param {Io} io
 * @param {string} copyPath
 * @param {string | null | undefined} relDir
 * @returns {Promise<string>}
 */
async function resolveWorkingDir(io, copyPath, relDir) {
  if (!isNonEmptyString(relDir)) return copyPath;
  const normalizedRel = normalizeGitPath(relDir).replace(/^\/+/, "");
  if (!normalizedRel || normalizedRel === ".") return copyPath;
  const candidate = joinNormalized(copyPath, normalizedRel);
  try {
    const state = await inspectPath(io, candidate);
    return state === "empty" || state === "nonempty" ? candidate : copyPath;
  } catch (err) {
    if (/ENOTDIR/i.test(errorDetail(err))) return copyPath;
    throw err;
  }
}

/**
 * @param {Io} localIo
 * @param {string} mainRoot
 * @param {string} branch
 * @returns {Promise<void>}
 */
async function deleteUnusedLocalBranch(localIo, mainRoot, branch) {
  const worktrees = await worktreeList(localIo, mainRoot);
  const checkedOut = worktrees.some((wt) => wt.branch === branch);
  if (!checkedOut && (await localBranchExists(localIo, mainRoot, branch))) {
    await branchDelete(localIo, mainRoot, { branch, force: true });
  }
}

/**
 * @param {Io} localIo
 * @param {string} mainRoot
 * @param {Lane} lane
 * @param {HomecomingRecord} homecoming
 * @param {Io | null} hostIo
 * @param {{ bestEffort?: boolean }} [opts]
 * @returns {Promise<void>}
 */
async function discardCopy(localIo, mainRoot, lane, homecoming, hostIo, opts = {}) {
  const bestEffort = opts.bestEffort === true;

  /** @param {() => Promise<void>} fn */
  const runStep = async (fn) => {
    if (!bestEffort) {
      await fn();
      return;
    }
    try {
      await fn();
    } catch {}
  };

  await runStep(async () => {
    if (await copyExists(localIo, homecoming.local)) {
      try {
        await worktreeRemove(localIo, mainRoot, { path: homecoming.local, force: true });
      } catch {
        const rmRes = await localIo.exec(["node", "-e", RM_RF_SCRIPT, "--", homecoming.local]);
        if (rmRes.code !== 0) {
          const detail = rmRes.stderr.trim() || rmRes.stdout.trim() || `exit ${rmRes.code}`;
          throw new LaneError("error", `Failed to remove '${homecoming.local}': ${detail}`);
        }
      }
    }
  });

  await runStep(async () => {
    await pruneWorktrees(localIo, mainRoot);
  });

  if (homecoming.createdBranch) {
    await runStep(async () => {
      await deleteUnusedLocalBranch(localIo, mainRoot, lane.branch);
    });
  }

  if (homecoming.createdOnOrigin) {
    await runStep(async () => {
      await dropRemoteBranch(localIo, mainRoot, lane.branch);
    });
  }

  if (hostIo) {
    await runStep(async () => {
      await writeLane(hostIo, { ...lane, homecoming: null });
    });
  }
}

/**
 * @param {Context} context
 * @param {Lane} lane
 * @param {{
 *   hooks: boolean,
 *   onBeforeWorktree: ((hostIo: Io, record: HomecomingRecord) => Promise<void>) | null,
 *   clearHostOnFail: boolean,
 *   mainRoot?: string,
 *   hostIo?: Io,
 * }} opts
 * @returns {Promise<{ mainRoot: string, hostIo: Io, record: HomecomingRecord }>}
 */
async function materializeCopy(context, lane, opts) {
  const mainRoot = opts.mainRoot ?? (await mainWorktreeRoot(context.local, context.cwd));
  const config = await context.config();
  const copyPath = worktreePath(mainRoot, lane.handle, {
    worktreeDir: config.worktree_dir,
    home: context.home,
  });

  if (await copyExists(context.local, copyPath)) {
    throw new LaneError(
      "error",
      `A local worktree already exists at ${copyPath}; move it away to bring '${lane.handle}' home`,
    );
  }

  const hostIo = opts.hostIo ?? (await context.ioFor(lane.host, lane.mux));
  const {
    created: createdOnOrigin,
    head,
    createdLocal: createdBranch,
  } = await bringHome(hostIo, context.local, {
    hostWorktree: lane.worktree,
    localRepo: mainRoot,
    branch: lane.branch,
    mode: "hydrate",
    handle: lane.handle,
    host: lane.host,
  });

  /** @type {HomecomingRecord} */
  const record = {
    stage: "hydrating",
    head,
    local: copyPath,
    createdBranch,
    createdOnOrigin,
  };

  if (opts.onBeforeWorktree) {
    try {
      await opts.onBeforeWorktree(hostIo, record);
    } catch (err) {
      await discardCopy(context.local, mainRoot, lane, record, null, { bestEffort: true });
      throw err;
    }
  }

  try {
    try {
      await worktreeAdd(context.local, mainRoot, {
        path: copyPath,
        branch: lane.branch,
        createBranch: false,
      });
    } catch (err) {
      throw new LaneError("error", `Failed to create the local worktree: ${errorDetail(err)}`);
    }

    try {
      const from = config.location?.dir ?? mainRoot;
      const workingDir = await resolveWorkingDir(context.local, copyPath, config.location?.relDir);
      await syncFiles(context.local, {
        from,
        to: workingDir,
        copy: config.files?.copy ?? [],
        symlink: config.files?.symlink ?? [],
      });
      if (opts.hooks) {
        await runHooks(context.local, {
          hooks: config.hooks?.post_create ?? [],
          vars: {
            kind: "post_create",
            handle: lane.handle,
            worktreePath: copyPath,
            projectRoot: mainRoot,
            configDir: workingDir,
          },
          cwd: workingDir,
          shell: config.hooks?.shell ?? null,
          remote: false,
        });
      }
    } catch (err) {
      throw new LaneError(
        "error",
        `Failed to set up hydrated worktree (files and post_create; no pane commands): ${errorDetail(err)}`,
      );
    }
  } catch (err) {
    await discardCopy(
      context.local,
      mainRoot,
      lane,
      record,
      opts.clearHostOnFail ? hostIo : null,
      { bestEffort: true },
    );
    throw err;
  }

  return { mainRoot, hostIo, record };
}

/**
 * Materialize a local worktree copy for a lane hosted on another machine.
 *
 * @param {Context} context
 * @param {Lane} lane
 * @param {{ hooks: boolean }} opts
 * @returns {Promise<{ worktree: string, created: boolean }>}
 */
export async function hydrateLane(context, lane, opts) {
  validateLane(lane);
  const { hooks } = validateHydrateOpts(opts);

  const { record } = await materializeCopy(context, lane, {
    hooks,
    onBeforeWorktree: null,
    clearHostOnFail: false,
  });

  return { worktree: record.local, created: record.createdBranch };
}

/**
 * Bring a remote lane home and run its landing step, resuming from `lane.homecoming`.
 *
 * @param {Context} context
 * @param {Lane} lane
 * @param {{ kind: "merge" | "pull", hooks: boolean, land: Landing }} opts
 * @returns {Promise<{ worktree: string, outcome: "landed" | "conflicted" }>}
 */
export async function comeHome(context, lane, opts) {
  validateLane(lane);
  const { kind, hooks, land } = validateComeHomeOpts(opts);

  const copyPresent =
    lane.homecoming?.stage === "conflicted"
      ? await copyExists(context.local, lane.homecoming.local)
      : false;
  const plan = planResume(lane, kind, copyPresent);

  if (plan.action === "refuse") {
    throw new LaneError("error", plan.message);
  }

  if (plan.action === "alreadyLanded") {
    const existing = /** @type {HomecomingRecord} */ (lane.homecoming);
    if (existing.createdOnOrigin) {
      const mainRoot = await mainWorktreeRoot(context.local, context.cwd);
      await dropRemoteBranch(context.local, mainRoot, lane.branch);
    }
    return { worktree: existing.local, outcome: "landed" };
  }

  /** @type {Lane} */
  let activeLane = lane;
  /** @type {string} */
  let mainRoot;
  /** @type {Io} */
  let hostIo;
  /** @type {HomecomingRecord} */
  let record;
  let resumed = false;

  if (plan.action === "resumeConflicted") {
    mainRoot = await mainWorktreeRoot(context.local, context.cwd);
    hostIo = await context.ioFor(lane.host, lane.mux);
    record = /** @type {HomecomingRecord} */ (lane.homecoming);
    resumed = true;
  } else {
    /** @type {string | undefined} */
    let preResolvedMainRoot;
    /** @type {Io | undefined} */
    let preResolvedHostIo;
    if (plan.action === "discardAndStart") {
      preResolvedMainRoot = await mainWorktreeRoot(context.local, context.cwd);
      preResolvedHostIo = await context.ioFor(lane.host, lane.mux);
      await discardCopy(
        context.local,
        preResolvedMainRoot,
        lane,
        /** @type {HomecomingRecord} */ (lane.homecoming),
        preResolvedHostIo,
      );
      activeLane = { ...lane, homecoming: null };
    }
    const materialized = await materializeCopy(context, activeLane, {
      hooks,
      onBeforeWorktree: async (io, hydratingRecord) => {
        await writeLane(io, { ...activeLane, homecoming: hydratingRecord });
      },
      clearHostOnFail: true,
      mainRoot: preResolvedMainRoot,
      hostIo: preResolvedHostIo,
    });
    mainRoot = materialized.mainRoot;
    hostIo = materialized.hostIo;
    record = materialized.record;
  }

  let outcome;
  try {
    outcome = await land(record.local);
  } catch (err) {
    if (!resumed) {
      await discardCopy(context.local, mainRoot, activeLane, record, hostIo, { bestEffort: true });
    }
    throw err;
  }

  if (outcome !== "landed" && outcome !== "conflicted") {
    const err = new LaneError("error", `Invalid landing outcome: ${String(outcome)}`);
    if (!resumed) {
      await discardCopy(context.local, mainRoot, activeLane, record, hostIo, { bestEffort: true });
    }
    throw err;
  }

  if (outcome === "conflicted") {
    /** @type {HomecomingRecord} */
    const conflicted = { ...record, stage: "conflicted" };
    await writeLane(hostIo, { ...activeLane, homecoming: conflicted });
    return { worktree: record.local, outcome: "conflicted" };
  }

  const finalStage = kind === "merge" ? "merged" : "pulled";
  /** @type {HomecomingRecord} */
  const landed = { ...record, stage: finalStage };
  await writeLane(hostIo, { ...activeLane, homecoming: landed });
  if (record.createdOnOrigin) {
    await dropRemoteBranch(context.local, mainRoot, activeLane.branch);
  }
  return { worktree: record.local, outcome: "landed" };
}
