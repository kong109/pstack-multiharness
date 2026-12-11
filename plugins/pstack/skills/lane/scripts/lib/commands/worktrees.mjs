import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { UsageError } from "../cli.mjs";
import { selectDriver } from "../drivers/select.mjs";
import { LaneError } from "../errors.mjs";
import {
  defaultBranch,
  gitDir,
  hostBranchTip,
  inspectPath,
  isAbsolutePathAnyOs,
  isClean,
  isHostLaneMerged,
  isMerged,
  localBranchExists,
  mainWorktreeRoot,
  normalizeGitPath,
  probeGitDir,
  realpathManyOnHost,
  worktreeList,
} from "../git.mjs";
import { listPrs } from "../github.mjs";
import {
  clonePath,
  findTarget,
  listLanes,
  listPointers,
  projectOf,
  readLane,
  removePointer,
  writePointer,
} from "../lanes.mjs";
import { formatElapsed } from "../status.mjs";
import { removeLane } from "../teardown.mjs";

/**
 * @typedef {import("../types.mjs").Command} Command
 * @typedef {import("../types.mjs").Config} Config
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {import("../types.mjs").Io} Io
 * @typedef {import("../types.mjs").Lane} Lane
 * @typedef {import("../types.mjs").Pointer} Pointer
 * @typedef {import("../types.mjs").Pr} Pr
 */

/**
 * @typedef {"lane" | "foreign" | "forgotten" | "untracked"} WorktreeOwnership
 * @typedef {"merged" | "squash-merged" | "unmerged"} MergeState
 *
 * @typedef {object} WorktreeFact
 * @property {string} host
 * @property {Io} io
 * @property {string} repo
 * @property {string} worktree
 * @property {string | null} branch
 * @property {string | null} base
 * @property {string | null} head
 * @property {boolean} isMain
 * @property {boolean} isDefaultBranch
 * @property {boolean} corrupt
 * @property {Lane | null} lane
 * @property {WorktreeOwnership} ownership
 * @property {MergeState} mergeState
 * @property {boolean} clean
 * @property {number | null} ageSecs
 * @property {boolean} kept
 * @property {boolean} agentRunning
 *
 * @typedef {object} WorktreeClassification
 * @property {boolean} eligible
 * @property {string[]} reasons
 * @property {boolean} squashMerged
 */

const KEEP_FILE = "lane-keep";
const DEFAULT_MIN_AGE_SECS = 86_400;
const GIT_ENV = Object.freeze({ GIT_TERMINAL_PROMPT: "0" });

const UNLINK_IF_EXISTS_SCRIPT =
  'const fs=require("node:fs");try{fs.unlinkSync(process.argv[1]);}catch(e){if(!e||e.code!=="ENOENT"){process.stderr.write(String(e&&e.message||e));process.exit(1);}}';

/**
 * @param {unknown} err
 * @returns {string}
 */
function errMessage(err) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * @param {unknown} err
 * @returns {boolean}
 */
function isLocalGitFailure(err) {
  if (!(err instanceof LaneError)) return false;
  return /^(?:git |Could not )/.test(err.message);
}

/**
 * @param {string} ref
 * @returns {string}
 */
function shortBranchName(ref) {
  if (ref.startsWith("refs/heads/")) return ref.slice("refs/heads/".length);
  if (ref.startsWith("refs/remotes/origin/")) return ref.slice("refs/remotes/origin/".length);
  if (ref.startsWith("origin/")) return ref.slice("origin/".length);
  return ref;
}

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
 * @param {string} p
 * @returns {string}
 */
function canonOrSelf(p) {
  try {
    return normalizeGitPath(realpathSync(p));
  } catch {
    return normalizeGitPath(p);
  }
}

/**
 * @param {Pick<Lane, "project" | "handle" | "host">} item
 * @returns {string}
 */
function pointerKey(item) {
  return `${item.project}\0${item.handle}\0${item.host}`;
}

/**
 * @param {Io} io
 * @param {string} worktree
 * @param {Date} now
 * @returns {Promise<number | null>}
 */
async function readCommitAgeSecs(io, worktree, now) {
  const res = await io.exec(
    ["git", "--no-optional-locks", "-C", worktree, "log", "-1", "--format=%ct", "HEAD"],
    { env: GIT_ENV },
  );
  if (res.code !== 0) return null;
  const trimmed = res.stdout.trim();
  if (!/^-?\d+$/.test(trimmed)) return null;
  const commitSec = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(commitSec)) return null;
  const nowSec = Math.floor(now.getTime() / 1000);
  return Math.max(0, nowSec - commitSec);
}

/**
 * @param {Io} io
 * @param {string} keepPath
 * @returns {Promise<void>}
 */
async function writeKeepMark(io, keepPath) {
  const tmpPath = join(
    tmpdir(),
    `lane-keep-${process.pid}-${randomBytes(6).toString("hex")}`,
  );
  try {
    await writeFile(tmpPath, "keep\n", "utf8");
    await io.put(tmpPath, keepPath);
  } finally {
    await unlink(tmpPath).catch(() => {});
  }
}

/**
 * @param {Io} io
 * @param {string} keepPath
 * @returns {Promise<void>}
 */
async function removeKeepMark(io, keepPath) {
  const res = await io.exec(["node", "-e", UNLINK_IF_EXISTS_SCRIPT, "--", keepPath]);
  if (res.code !== 0) {
    throw new LaneError(
      "error",
      `Failed to remove keep mark '${keepPath}': ${res.stderr.trim() || `exit ${res.code}`}`,
    );
  }
}

/**
 * @param {Context} context
 * @param {string} rawTarget
 * @param {string | undefined} explicitMux
 * @returns {Promise<{ lane: Lane | null, worktree: string, branch: string | null, host: string, io: Io }>}
 */
async function resolveKeepTarget(context, rawTarget, explicitMux) {
  const probedLocal = await probeGitDir(context.local, context.cwd);
  /** @type {string | null} */
  let mainRoot = null;
  if (probedLocal !== null) {
    mainRoot = await mainWorktreeRoot(context.local, context.cwd);
    const worktrees = await worktreeList(context.local, mainRoot);
    const resolvedInput = normalizeGitPath(resolve(context.cwd, rawTarget));
    const canonInput = canonOrSelf(resolvedInput);

    for (const wt of worktrees) {
      if (wt.bare) continue;
      const wtNorm = normalizeGitPath(wt.path);
      const wtCanon = canonOrSelf(wt.path);
      if (
        wtNorm === resolvedInput ||
        wtNorm === canonInput ||
        wtCanon === resolvedInput ||
        wtCanon === canonInput
      ) {
        const lane = await readLane(context.local, wt.path);
        if (lane && lane.host !== "local") {
          throw new LaneError(
            "error",
            `Worktree '${wt.path}' is managed elsewhere (host '${lane.host}')`,
          );
        }
        return {
          lane,
          worktree: wt.path,
          branch: wt.branch,
          host: "local",
          io: context.local,
        };
      }
    }
  }

  /** @type {LaneError | null} */
  let notFoundErr = null;
  try {
    const target = await findTarget(context, rawTarget);
    if (target.host === "local") {
      return { ...target, io: context.local };
    }
    if (!target.lane) {
      throw new LaneError(
        "error",
        `Cannot resolve multiplexer for remote worktree '${target.worktree}'`,
      );
    }
    const io = await context.ioFor(target.host, target.lane.mux);
    return { ...target, io };
  } catch (err) {
    if (err instanceof LaneError && err.kind === "notFound") {
      notFoundErr = err;
    } else {
      throw err;
    }
  }

  const normInput = normalizeGitPath(rawTarget);
  if (mainRoot !== null && isAbsolutePathAnyOs(normInput)) {
    const project = await projectOf(context.local, mainRoot);
    const config = await context.config();
    const remoteHosts = Object.keys(config.hosts ?? {})
      .filter((host) => host !== "local")
      .sort();

    /** @type {Array<{ lane: Lane | null, worktree: string, branch: string | null, host: string, io: Io }>} */
    const remoteMatches = [];

    for (const host of remoteHosts) {
      try {
        const driver = await selectDriver(context, { host, mux: explicitMux });
        const io = await context.ioFor(host, driver.id);
        const repo = clonePath(config.hosts[host], project);
        const probed = await probeGitDir(io, repo);
        if (probed === null) continue;
        if ((await projectOf(io, repo)).toLowerCase() !== project.toLowerCase()) continue;

        const nonBareWorktrees = (await worktreeList(io, repo)).filter((wt) => !wt.bare);
        const [canonInput, ...canonWtPaths] = await realpathManyOnHost(io, [
          rawTarget,
          ...nonBareWorktrees.map((wt) => wt.path),
        ]);
        const isWin = io.os === "windows";
        const toKey = (/** @type {string} */ p) => (isWin ? p.toLowerCase() : p);
        const targetNorm = toKey(normInput);
        const targetCanon = toKey(canonInput);
        for (let i = 0; i < nonBareWorktrees.length; i++) {
          const wt = nonBareWorktrees[i];
          const wtNorm = toKey(normalizeGitPath(wt.path));
          const wtCanon = toKey(canonWtPaths[i]);
          if (
            wtNorm === targetNorm ||
            wtNorm === targetCanon ||
            wtCanon === targetNorm ||
            wtCanon === targetCanon
          ) {
            const lane = await readLane(io, wt.path);
            if (lane && lane.host !== host) {
              throw new LaneError(
                "error",
                `Worktree '${wt.path}' is managed elsewhere (host '${lane.host}')`,
              );
            }
            remoteMatches.push({
              lane,
              worktree: wt.path,
              branch: wt.branch,
              host,
              io,
            });
          }
        }
      } catch (err) {
        if (
          err instanceof LaneError &&
          (err.message.includes("is managed elsewhere") ||
            err.message.includes("unknown multiplexer"))
        ) {
          throw err;
        }
      }
    }

    if (remoteMatches.length === 1) {
      return remoteMatches[0];
    }
    if (remoteMatches.length > 1) {
      const hosts = remoteMatches.map((m) => m.host).join(", ");
      throw new LaneError(
        "ambiguous",
        `Ambiguous worktree path '${rawTarget}': matches multiple remote hosts (${hosts})`,
      );
    }
  }

  throw notFoundErr;
}

/**
 * Pure classification of a worktree against the clean-up pass rules.
 *
 * @param {Pick<WorktreeFact, "isMain" | "isDefaultBranch" | "corrupt" | "ownership" | "lane" | "mergeState" | "clean" | "agentRunning" | "ageSecs" | "kept">} entry
 * @param {{ minAgeSecs: number, lanesOnly: boolean }} opts
 * @returns {WorktreeClassification}
 */
export function classifyWorktree(entry, { minAgeSecs, lanesOnly }) {
  /** @type {string[]} */
  const reasons = [];

  if (entry.isMain) reasons.push("main worktree");
  if (entry.isDefaultBranch) reasons.push("default branch");
  if (entry.corrupt) reasons.push("corrupt worktree");
  if (entry.ownership === "foreign") reasons.push("managed elsewhere");
  if (entry.ownership === "forgotten") reasons.push("forgotten");
  if (lanesOnly && entry.lane === null) reasons.push("no lane record");
  if (entry.mergeState === "unmerged") reasons.push("unmerged");
  if (!entry.clean) reasons.push("dirty");
  if (entry.agentRunning) reasons.push("agent running");
  if (entry.ageSecs === null || entry.ageSecs < minAgeSecs) reasons.push("too recent");
  if (entry.kept) reasons.push("kept");

  return {
    eligible: reasons.length === 0,
    reasons,
    squashMerged: entry.mergeState === "squash-merged",
  };
}

/**
 * @param {Context} context
 * @param {{
 *   host: string,
 *   io: Io,
 *   repo: string,
 *   config: Config,
 *   prs: Pr[],
 *   pointerMap: Map<string, Pointer>,
 * }} params
 * @returns {Promise<WorktreeFact[]>}
 */
async function inspectHost(context, { host, io, repo, config, prs, pointerMap }) {
  const [worktrees, laneRows] = await Promise.all([
    worktreeList(io, repo),
    listLanes(io, repo, { host }),
  ]);

  /** @type {Map<string, { lane: Lane | null, foreign: boolean }>} */
  const laneByPath = new Map();
  for (const row of laneRows) {
    laneByPath.set(normalizeGitPath(row.worktree), {
      lane: row.lane,
      foreign: row.foreign,
    });
  }

  /** @type {string | null} */
  let defaultBranchName = config.main_branch?.trim() || null;
  if (!defaultBranchName) {
    try {
      defaultBranchName = await defaultBranch(io, repo);
    } catch (err) {
      if (err instanceof LaneError && (host !== "local" || err.message.includes("no commits yet"))) {
        defaultBranchName = null;
      } else {
        throw err;
      }
    }
  }

  /** @type {WorktreeFact[]} */
  const entries = [];
  /** @type {Lane[]} */
  const missingPointers = [];

  for (const wt of worktrees) {
    if (wt.bare) continue;

    const laneRow = laneByPath.get(normalizeGitPath(wt.path));
    const lane = laneRow?.lane ?? null;
    const foreign = laneRow?.foreign ?? false;

    /** @type {WorktreeOwnership} */
    let ownership;
    if (lane !== null && foreign) {
      ownership = "foreign";
    } else if (lane !== null) {
      const existing = pointerMap.get(pointerKey(lane));
      if (existing?.forgotten === true) {
        ownership = "forgotten";
      } else {
        ownership = "lane";
        if (!existing) {
          missingPointers.push({ ...lane, worktree: wt.path });
        }
      }
    } else {
      ownership = "untracked";
    }

    const defaultShortBranch =
      defaultBranchName !== null ? shortBranchName(defaultBranchName) : null;
    const unknownRemoteDefault = host !== "local" && !lane && defaultBranchName === null;
    const isDefaultBranch = Boolean(
      wt.branch && (unknownRemoteDefault || wt.branch === defaultBranchName || wt.branch === defaultShortBranch),
    );
    let corrupt = false;

    /** @type {MergeState} */
    let mergeState = "unmerged";
    if (host !== "local") {
      if (wt.branch && wt.head && await isHostLaneMerged(io, repo, {
        tip: wt.head,
        base: lane?.base,
        mainBranch: config.main_branch,
      })) {
        mergeState = "merged";
      }
    } else if (wt.branch && defaultBranchName !== null) {
      let mergedInGit = false;
      try {
        mergedInGit = await isMerged(io, repo, { branch: wt.branch, into: defaultBranchName });
      } catch (err) {
        if (isLocalGitFailure(err)) {
          corrupt = true;
        } else {
          throw err;
        }
      }
      if (mergedInGit) {
        mergeState = "merged";
      } else if (
        !corrupt &&
        Boolean(wt.head) &&
        prs.some(
          (pr) => pr.state === "merged" && pr.branch === wt.branch && pr.head === wt.head,
        )
      ) {
        mergeState = "squash-merged";
      }
    }

    const wtGitDir = wt.prunable ? null : await probeGitDir(io, wt.path);
    let clean = false;
    /** @type {number | null} */
    let ageSecs = null;
    let kept = false;
    if (wtGitDir !== null) {
      try {
        const status = await isClean(io, wt.path);
        clean =
          status.staged.length === 0 &&
          status.unstaged.length === 0 &&
          status.untracked.length === 0;
        ageSecs = await readCommitAgeSecs(io, wt.path, context.now());
      } catch (err) {
        if (isLocalGitFailure(err)) {
          corrupt = true;
          clean = false;
          ageSecs = null;
        } else {
          throw err;
        }
      }
      kept = (await io.read(joinNormalized(wtGitDir, KEEP_FILE))) !== null;
    }

    let agentRunning = false;
    if (lane !== null && !foreign && ownership !== "forgotten" && lane.session !== null) {
      const laneDriver = await context.driverFor(lane.mux);
      const obs = await laneDriver.status(lane.session);
      agentRunning = obs !== null;
    }

    entries.push({
      host,
      io,
      repo,
      worktree: wt.path,
      branch: wt.branch,
      base: host === "local" ? defaultBranchName : lane?.base ?? null,
      head: wt.head,
      isMain: wt.isMain,
      isDefaultBranch,
      corrupt,
      lane,
      ownership,
      mergeState,
      clean,
      ageSecs,
      kept,
      agentRunning,
    });
  }

  const hasOwnedLanes = entries.some(
    (entry) => entry.lane !== null && entry.ownership !== "foreign",
  );
  if (hasOwnedLanes) {
    const freshPointers = await listPointers(context);
    for (const p of freshPointers) {
      pointerMap.set(pointerKey(p), p);
    }
    for (const entry of entries) {
      if (entry.lane !== null && entry.ownership !== "foreign") {
        const current = pointerMap.get(pointerKey(entry.lane));
        if (current?.forgotten === true) {
          entry.ownership = "forgotten";
        }
      }
    }
    for (const lane of missingPointers) {
      const key = pointerKey(lane);
      if (!pointerMap.has(key)) {
        await writePointer(context, lane);
        pointerMap.set(key, {
          handle: lane.handle,
          project: lane.project,
          host: lane.host,
          mux: lane.mux,
          worktree: normalizeGitPath(lane.worktree),
        });
      }
    }
  }

  return entries;
}

/**
 * @param {WorktreeFact} entry
 * @returns {string}
 */
function formatRecordColumn(entry) {
  let base;
  if (entry.ownership === "foreign") {
    base = "managed elsewhere";
  } else if (entry.ownership === "forgotten") {
    base = "forgotten";
  } else if (entry.ownership === "lane" && entry.lane) {
    base = `lane:${entry.lane.handle}`;
  } else {
    base = "no record";
  }

  /** @type {string[]} */
  const tags = [];
  if (entry.isMain) tags.push("main");
  if (entry.kept) tags.push("keep");
  if (entry.agentRunning) tags.push("running");

  return tags.length > 0 ? `${base} [${tags.join(", ")}]` : base;
}

/**
 * @param {WorktreeFact[]} entries
 * @param {boolean} lanesOnly
 * @returns {string}
 */
function formatReport(entries, lanesOnly) {
  const visible = lanesOnly ? entries.filter((e) => e.lane !== null) : entries;
  if (visible.length === 0) {
    return lanesOnly ? "No lane worktrees found.\n" : "No worktrees found.\n";
  }

  const headers = ["HOST", "BRANCH", "MERGED", "CLEAN", "AGE", "RECORD", "PATH"];
  const rows = visible.map((entry) => [
    entry.host,
    entry.branch ?? "(detached)",
    entry.mergeState,
    entry.clean ? "clean" : "dirty",
    entry.ageSecs !== null ? formatElapsed(entry.ageSecs * 1000, "coarse") : "-",
    formatRecordColumn(entry),
    entry.worktree,
  ]);

  const widths = headers.map((header, idx) =>
    rows.reduce((max, row) => Math.max(max, row[idx].length), header.length),
  );

  /** @param {string[]} cols */
  const renderRow = (cols) =>
    cols
      .map((col, idx) => (idx === cols.length - 1 ? col : col.padEnd(widths[idx])))
      .join("  ");

  const lines = [renderRow(headers), ...rows.map(renderRow)];
  return `${lines.join("\n")}\n`;
}

/**
 * @param {Io} io
 * @param {string} repo
 * @param {string} worktree
 * @param {string | null} branch
 * @param {string} host
 * @returns {Promise<boolean>}
 */
async function isRemovalAlreadyComplete(io, repo, worktree, branch, host) {
  try {
    const state = await inspectPath(io, worktree);
    const treeGone = state === "missing" || (await probeGitDir(io, worktree)) === null;
    if (!treeGone) return false;
    if (branch === null) return true;
    if (host === "local") return !(await localBranchExists(io, repo, branch));
    return (await hostBranchTip(io, repo, branch)).state === "missing";
  } catch {
    return false;
  }
}

/** @type {Command} */
export const command = {
  name: "worktrees",
  aliases: [],
  summary: "Report or prune stale worktrees across hosts.",
  flags: [
    {
      long: "prune",
      summary: "Remove finished worktrees that pass every safety check",
    },
    {
      long: "lanes",
      summary: "Limit output or pruning to worktrees with a Lane record",
    },
    {
      long: "keep",
      value: "TARGET",
      summary: "Mark a worktree to keep by handle or path",
    },
    {
      long: "no-keep",
      value: "TARGET",
      summary: "Remove the keep mark from a worktree by handle or path",
    },
    {
      long: "mux",
      value: "MUX",
      summary: "Multiplexer to use when contacting other hosts",
    },
  ],
  positionals: [],
  subcommands: [],
  async run(context, args) {
    const flags = /** @type {Record<string, unknown>} */ (args?.flags ?? {});
    const prune = Boolean(flags.prune);
    const lanesOnly = Boolean(flags.lanes);
    const keepTarget = typeof flags.keep === "string" ? flags.keep : undefined;
    const noKeepTarget = typeof flags["no-keep"] === "string" ? flags["no-keep"] : undefined;
    const explicitMux = typeof flags.mux === "string" ? flags.mux : undefined;

    if (keepTarget !== undefined && noKeepTarget !== undefined) {
      throw new UsageError('flags "--keep" and "--no-keep" cannot be used together');
    }
    if ((keepTarget !== undefined || noKeepTarget !== undefined) && prune) {
      throw new UsageError('flags "--keep" and "--no-keep" cannot be used with "--prune"');
    }
    if ((keepTarget !== undefined || noKeepTarget !== undefined) && lanesOnly) {
      throw new UsageError('flags "--keep" and "--no-keep" cannot be used with "--lanes"');
    }

    if (keepTarget !== undefined) {
      if (keepTarget.trim().length === 0) {
        throw new UsageError('flag "--keep" requires a non-empty target');
      }
      const target = await resolveKeepTarget(context, keepTarget, explicitMux);
      const dir = await gitDir(target.io, target.worktree);
      await writeKeepMark(target.io, joinNormalized(dir, KEEP_FILE));
      const label = target.lane ? target.lane.handle : target.worktree;
      context.stdout.write(`Marked ${label} (${target.host}) to keep.\n`);
      return 0;
    }

    if (noKeepTarget !== undefined) {
      if (noKeepTarget.trim().length === 0) {
        throw new UsageError('flag "--no-keep" requires a non-empty target');
      }
      const target = await resolveKeepTarget(context, noKeepTarget, explicitMux);
      const dir = await gitDir(target.io, target.worktree);
      await removeKeepMark(target.io, joinNormalized(dir, KEEP_FILE));
      const label = target.lane ? target.lane.handle : target.worktree;
      context.stdout.write(`Removed keep mark from ${label} (${target.host}).\n`);
      return 0;
    }

    const mainRoot = await mainWorktreeRoot(context.local, context.cwd);
    const project = await projectOf(context.local, mainRoot);
    const config = await context.config();

    /** @type {Pr[]} */
    let prs = [];
    try {
      prs = await listPrs(context.local, { cwd: mainRoot });
    } catch {
      prs = [];
    }

    const pointers = await listPointers(context);
    /** @type {Map<string, Pointer>} */
    const pointerMap = new Map();
    for (const p of pointers) {
      pointerMap.set(pointerKey(p), p);
    }

    /** @type {WorktreeFact[]} */
    const allEntries = [];
    /** @type {Array<{ host: string, reason: string }>} */
    const unreachable = [];

    try {
      const localEntries = await inspectHost(context, {
        host: "local",
        io: context.local,
        repo: mainRoot,
        config,
        prs,
        pointerMap,
      });
      allEntries.push(...localEntries);
    } catch (err) {
      unreachable.push({ host: "local", reason: errMessage(err) });
    }

    const remoteHosts = Object.keys(config.hosts ?? {})
      .filter((host) => host !== "local")
      .sort();

    for (const host of remoteHosts) {
      try {
        const driver = await selectDriver(context, { host, mux: explicitMux });
        const io = await context.ioFor(host, driver.id);
        const repo = clonePath(config.hosts[host], project);
        const probed = await probeGitDir(io, repo);
        if (probed === null) {
          continue;
        }
        if ((await projectOf(io, repo)).toLowerCase() !== project.toLowerCase()) {
          continue;
        }
        const hostEntries = await inspectHost(context, {
          host,
          io,
          repo,
          config,
          prs,
          pointerMap,
        });
        allEntries.push(...hostEntries);
      } catch (err) {
        unreachable.push({ host, reason: errMessage(err) });
      }
    }

    if (!prune) {
      context.stdout.write(formatReport(allEntries, lanesOnly));
      for (const item of unreachable) {
        context.stderr.write(
          `Warning: host '${item.host}' is unreachable (${item.reason}); skipped\n`,
        );
      }
      return 0;
    }

    const minAgeSecs = config.cleanup?.min_age_secs ?? DEFAULT_MIN_AGE_SECS;
    let hadErrors = false;

    for (const entry of allEntries) {
      if (
        entry.host !== "local" && entry.mergeState === "unmerged" && entry.branch && entry.head &&
        prs.some((pr) => pr.state === "merged" && pr.branch === entry.branch && pr.head === entry.head)
      ) {
        entry.mergeState = "squash-merged";
      }
      const classification = classifyWorktree(entry, { minAgeSecs, lanesOnly });
      if (!classification.eligible) {
        if (entry.host !== "local" && entry.mergeState === "unmerged" && !entry.isMain &&
            (!lanesOnly || entry.lane)) {
          context.stdout.write(
            `Kept ${entry.worktree} (${entry.host}): unmerged into a freshly fetched origin branch.\n`,
          );
        }
        continue;
      }

      const label = entry.lane ? entry.lane.handle : entry.worktree;
      const branchLabel = entry.branch ?? "(detached)";
      const commitLabel = entry.head ?? "unknown";

      try {
        await removeLane(
          context,
          {
            lane: entry.lane,
            worktree: entry.worktree,
            branch: entry.branch,
            host: entry.host,
          },
          {
            hooks: true,
            keepBranch: false,
            checked: false,
            base: entry.base,
            mainBranch: config.main_branch,
            squashMerged: entry.host === "local" && classification.squashMerged,
            mergedPrHead: entry.host !== "local" && classification.squashMerged ? entry.head : null,
          },
        );
        context.stdout.write(
          `Removed ${label} (${entry.host}) branch=${branchLabel} commit=${commitLabel}\n`,
        );
      } catch (err) {
        if (await isRemovalAlreadyComplete(entry.io, entry.repo, entry.worktree, entry.branch, entry.host)) {
          if (entry.lane) {
            await removePointer(context, entry.lane).catch(() => {});
          }
          context.stdout.write(
            `Removed ${label} (${entry.host}) branch=${branchLabel} commit=${commitLabel} (already removed)\n`,
          );
        } else {
          hadErrors = true;
          context.stderr.write(
            `Error removing ${label} (${entry.host}): ${errMessage(err)}\n`,
          );
        }
      }
    }

    for (const item of unreachable) {
      context.stderr.write(
        `Warning: host '${item.host}' is unreachable (${item.reason}); skipped\n`,
      );
    }

    return hadErrors ? 1 : 0;
  },
};
