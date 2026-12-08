import { createHash, randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { readdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LaneError } from "./errors.mjs";
import {
  gitCommonDir,
  gitDir,
  mainWorktreeRoot,
  normalizeGitPath,
  parseForkBranchSpec,
  parseRemoteBranchSpec,
  parseRemoteProject,
  probeGitDir,
  remoteUrl,
  resolveGitRelative,
  worktreeList,
} from "./git.mjs";

/**
 * @typedef {import("./types.mjs").Context} Context
 * @typedef {import("./types.mjs").Host} Host
 * @typedef {import("./types.mjs").Io} Io
 * @typedef {import("./types.mjs").Lane} Lane
 * @typedef {{ repoDir: string, controllerRoot: string }} ControllerCheckout
 * @typedef {import("./types.mjs").Pointer & { branch?: string, repoDir?: string, controllerRoot?: string }} Pointer
 * @typedef {import("./types.mjs").SentTurn} SentTurn
 * @typedef {import("./types.mjs").Target} Target
 */

/**
 * Placeholder token supported inside `worktree_dir` templates.
 */
export const PROJECT_PLACEHOLDER = "{project}";

const TRANSLITERATE_MAP = new Map([
  ["ß", "ss"],
  ["æ", "ae"],
  ["Æ", "ae"],
  ["œ", "oe"],
  ["Œ", "oe"],
  ["ø", "o"],
  ["Ø", "o"],
  ["ł", "l"],
  ["Ł", "l"],
  ["đ", "d"],
  ["Đ", "d"],
  ["ð", "d"],
  ["Ð", "d"],
  ["þ", "th"],
  ["Þ", "th"],
]);

/**
 * @param {string} p
 * @returns {boolean}
 */
function isAbsPath(p) {
  return p.startsWith("/") || /^[A-Za-z]:\//.test(p);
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
 * @param {string} host
 * @param {string} worktree
 * @returns {string}
 */
function dedupKey(host, worktree) {
  const normalized = host === "local" ? canonOrSelf(worktree) : normalizeGitPath(worktree);
  return `${host}\0${normalized}`;
}

/**
 * @param {Io} io
 * @param {string} hostPath
 * @param {unknown} value
 * @returns {Promise<void>}
 */
async function atomicWriteJson(io, hostPath, value) {
  const tmpPath = join(
    tmpdir(),
    `lane-json-${process.pid}-${randomBytes(6).toString("hex")}.json`,
  );
  try {
    try {
      await writeFile(tmpPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    } catch (err) {
      throw new LaneError(
        "error",
        `Failed to write temporary file '${tmpPath}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    await io.put(tmpPath, hostPath);
  } finally {
    await unlink(tmpPath).catch(() => {});
  }
}

/**
 * @param {unknown} val
 * @returns {val is Lane}
 */
function isLaneRecord(val) {
  if (!val || typeof val !== "object") return false;
  const obj = /** @type {Record<string, unknown>} */ (val);
  return (
    typeof obj.handle === "string" &&
    typeof obj.project === "string" &&
    typeof obj.host === "string" &&
    typeof obj.worktree === "string" &&
    typeof obj.branch === "string"
  );
}

/**
 * @param {unknown} val
 * @returns {val is SentTurn}
 */
function isSentRecord(val) {
  if (!val || typeof val !== "object") return false;
  const obj = /** @type {Record<string, unknown>} */ (val);
  return typeof obj.at === "string";
}

/**
 * @param {unknown} val
 * @returns {val is Pointer}
 */
function isPointerRecord(val) {
  if (!val || typeof val !== "object") return false;
  const obj = /** @type {Record<string, unknown>} */ (val);
  return (
    typeof obj.handle === "string" &&
    typeof obj.project === "string" &&
    typeof obj.host === "string" &&
    typeof obj.mux === "string" &&
    typeof obj.worktree === "string"
  );
}

/**
 * Read `lane.json` for a worktree, or return `null` if the worktree or file does not exist
 * or contains invalid JSON. Never swallows transport errors thrown by `io.exec` or `io.read`.
 *
 * @param {Io} io
 * @param {string} worktree
 * @returns {Promise<Lane | null>}
 */
export async function readLane(io, worktree) {
  const dir = await probeGitDir(io, worktree);
  if (!dir) return null;
  const raw = await io.read(joinNormalized(dir, "lane.json"));
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw);
    return isLaneRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Write `lane.json` for a lane atomically inside its worktree git directory.
 *
 * @param {Io} io
 * @param {Lane} lane
 * @returns {Promise<void>}
 */
export async function writeLane(io, lane) {
  const dir = await gitDir(io, lane.worktree);
  await atomicWriteJson(io, joinNormalized(dir, "lane.json"), lane);
}

/**
 * Read `sent.json` beside `lane.json`, or return `null` if absent or invalid.
 * Never swallows transport errors thrown by `io.exec` or `io.read`.
 *
 * @param {Io} io
 * @param {string} worktree
 * @returns {Promise<SentTurn | null>}
 */
export async function readSent(io, worktree) {
  const dir = await probeGitDir(io, worktree);
  if (!dir) return null;
  const raw = await io.read(joinNormalized(dir, "sent.json"));
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw);
    return isSentRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Atomically replace `sent.json` beside `lane.json`.
 *
 * @param {Io} io
 * @param {string} worktree
 * @param {SentTurn} sent
 * @returns {Promise<void>}
 */
export async function writeSent(io, worktree, sent) {
  const dir = await gitDir(io, worktree);
  await atomicWriteJson(io, joinNormalized(dir, "sent.json"), sent);
}

/**
 * List non-bare worktrees in a repository along with any lane records and foreign flags.
 *
 * @param {Io} io
 * @param {string} repo
 * @param {{ host: string }} opts
 * @returns {Promise<Array<{ worktree: string, branch: string | null, lane: Lane | null, foreign: boolean }>>}
 */
export async function listLanes(io, repo, opts) {
  const host = opts.host;
  const worktrees = await worktreeList(io, repo);
  /** @type {Array<{ worktree: string, branch: string | null, lane: Lane | null, foreign: boolean }>} */
  const results = [];
  for (const wt of worktrees) {
    if (wt.bare) continue;
    const lane = await readLane(io, wt.path);
    const foreign = lane !== null && lane.host !== host;
    results.push({
      worktree: wt.path,
      branch: wt.branch,
      lane,
      foreign,
    });
  }
  return results;
}

/**
 * @param {Context} context
 * @returns {string}
 */
function pointersDir(context) {
  return join(context.dirs.state, "pointers");
}

/**
 * @param {Context} context
 * @param {Pick<Lane, "project" | "handle" | "host">} lane
 * @returns {string}
 */
function pointerFilePath(context, lane) {
  const digest = createHash("sha256")
    .update(`${lane.project}\0${lane.handle}\0${lane.host}`)
    .digest("hex")
    .slice(0, 16);
  const safePrefix =
    `${lane.project}-${lane.handle}-${lane.host}`
      .replace(/[^A-Za-z0-9._-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 48) || "lane";
  return join(pointersDir(context), `${safePrefix}-${digest}.json`);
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
 * @param {Io} io
 * @param {string} worktree
 * @returns {Promise<string | null>}
 */
async function resolveRepoBaseForWorktree(io, worktree) {
  try {
    const list = await worktreeList(io, worktree);
    if (list.length > 0) {
      if (list[0].bare) {
        const common = await gitCommonDir(io, worktree);
        return projectDirName(common, true);
      }
      return projectDirName(list[0].path, false);
    }
  } catch {}
  return containerRepoNameFromPath(worktree);
}

/**
 * @param {Io} io
 * @param {string} path
 * @returns {Promise<boolean>}
 */
async function directoryGone(io, path) {
  const probe = await io.exec(["node", "-e", `
    try {
      const stat = require("node:fs").statSync(process.argv[1]);
      process.stdout.write(stat.isDirectory() ? "directory" : "gone");
    } catch (error) {
      if (!["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code)) throw error;
      process.stdout.write("gone");
    }
  `, "--", path]);
  if (probe.code !== 0) throw new LaneError("error", probe.stderr);
  return probe.stdout.trim() === "gone";
}

/**
 * @param {Context} context
 * @param {string} worktree
 * @param {string} project
 * @param {string} [recordedDir]
 * @returns {Promise<ControllerCheckout | null>}
 */
async function controllerCheckout(context, worktree, project, recordedDir) {
  try {
    const entries = await worktreeList(context.local, worktree);
    const recordedRoot = recordedDir && canonOrSelf(worktree);
    if (!recordedRoot || entries.some((entry) => entry.path === recordedRoot)) {
      const main = entries[0];
      if (!main || (await projectOf(context.local, worktree)) !== project) return null;
      return { repoDir: projectDirName(main.path, main.bare), controllerRoot: main.path };
    }
  } catch {}
  if (recordedDir) {
    const gone = await directoryGone(context.local, worktree).catch(() => false);
    if (!gone) return { repoDir: recordedDir, controllerRoot: worktree };
  }
  return null;
}

/**
 * @param {Context} context
 * @param {Lane} lane
 * @returns {Promise<{ repoDir: string, controllerRoot?: string } | null>}
 */
async function controllerAliasForLane(context, lane) {
  const current = await controllerCheckout(context, context.cwd, lane.project);
  if (current) return current;

  const pointers = await listPointers(context);
  const previous = pointers.find((p) =>
    p.project === lane.project && p.host === lane.host && p.handle === lane.handle
  );
  if (typeof previous?.controllerRoot === "string") {
    const checkout = await controllerCheckout(context, previous.controllerRoot, lane.project, previous.repoDir);
    if (checkout?.controllerRoot === previous.controllerRoot) return checkout;
  } else if (previous?.repoDir && previous.repoDir !== containerRepoNameFromPath(previous.worktree)) {
    return { repoDir: previous.repoDir };
  }

  const checkouts = new Map();
  for (const p of pointers) {
    if (p.forgotten || p.project !== lane.project) continue;
    const root = p.host === "local" ? p.worktree : p.controllerRoot;
    if (!root) continue;
    const checkout = await controllerCheckout(
      context, root, lane.project, p.host === "local" ? undefined : p.repoDir,
    );
    if (checkout && (p.host === "local" || checkout.controllerRoot === root)) {
      checkouts.set(checkout.controllerRoot, checkout);
    }
  }
  if (checkouts.size === 1) return [...checkouts.values()][0];
  return null;
}

/**
 * Write or replace the local pointer file for `(lane.project, lane.handle, lane.host)`.
 * Clears any previous `forgotten` flag on that pointer.
 *
 * @param {Context} context
 * @param {Lane} lane
 * @returns {Promise<void>}
 */
export async function writePointer(context, lane) {
  /** @type {Pointer} */
  const pointer = {
    handle: lane.handle,
    project: lane.project,
    host: lane.host,
    mux: lane.mux,
    worktree: normalizeGitPath(lane.worktree),
  };
  if (typeof lane.branch === "string" && lane.branch.length > 0) {
    pointer.branch = lane.branch;
  }
  if (lane.host === "local") {
    const repoDir = await resolveRepoBaseForWorktree(context.local, lane.worktree);
    if (repoDir) pointer.repoDir = repoDir;
  } else {
    Object.assign(pointer, await controllerAliasForLane(context, lane));
  }
  await atomicWriteJson(context.local, pointerFilePath(context, lane), pointer);
}

/**
 * Remove only the local pointer matching `(lane.project, lane.handle, lane.host)`.
 *
 * @param {Context} context
 * @param {Pick<Lane, "project" | "handle" | "host">} lane
 * @returns {Promise<void>}
 */
export async function removePointer(context, lane) {
  try {
    await unlink(pointerFilePath(context, lane));
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
      return;
    }
    throw new LaneError(
      "error",
      `Failed to remove pointer for '${lane.handle}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Mark only the pointer matching `(lane.project, lane.handle, lane.host)` as `forgotten: true`
 * and keep it on disk.
 *
 * @param {Context} context
 * @param {Pick<Lane, "project" | "handle" | "host"> & Partial<Pick<Lane, "mux" | "worktree">>} lane
 * @returns {Promise<void>}
 */
export async function forgetPointer(context, lane) {
  const filePath = pointerFilePath(context, lane);
  const existingRaw = await context.local.read(filePath);
  /** @type {Pointer | null} */
  let parsedExisting = null;
  if (existingRaw !== null) {
    try {
      const parsed = JSON.parse(existingRaw);
      if (isPointerRecord(parsed)) {
        parsedExisting = parsed;
      }
    } catch {}
  }

  if (parsedExisting) {
    /** @type {Pointer} */
    const updated = {
      handle: parsedExisting.handle,
      project: parsedExisting.project,
      host: parsedExisting.host,
      mux: parsedExisting.mux,
      worktree: parsedExisting.worktree,
      forgotten: true,
    };
    if (typeof parsedExisting.branch === "string") updated.branch = parsedExisting.branch;
    if (typeof parsedExisting.repoDir === "string") updated.repoDir = parsedExisting.repoDir;
    if (typeof parsedExisting.controllerRoot === "string") {
      updated.controllerRoot = parsedExisting.controllerRoot;
    }
    await atomicWriteJson(context.local, filePath, updated);
    return;
  }

  if (typeof lane.mux === "string" && typeof lane.worktree === "string") {
    /** @type {Pointer} */
    const pointer = {
      handle: lane.handle,
      project: lane.project,
      host: lane.host,
      mux: lane.mux,
      worktree: normalizeGitPath(lane.worktree),
      forgotten: true,
    };
    await atomicWriteJson(context.local, filePath, pointer);
  }
}

/**
 * List every pointer file on this machine, including forgotten ones, without contacting any host.
 *
 * @param {Context} context
 * @returns {Promise<Pointer[]>}
 */
export async function listPointers(context) {
  const dir = pointersDir(context);
  /** @type {string[]} */
  let entries;
  try {
    entries = (await readdir(dir)).filter((name) => name.endsWith(".json")).sort();
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
      return [];
    }
    throw new LaneError(
      "error",
      `Failed to read pointers directory '${dir}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  /** @type {Pointer[]} */
  const pointers = [];
  for (const name of entries) {
    const raw = await context.local.read(join(dir, name));
    if (raw === null) continue;
    try {
      const parsed = JSON.parse(raw);
      if (isPointerRecord(parsed)) {
        pointers.push(parsed);
      }
    } catch {}
  }
  return pointers;
}

/**
 * @param {string} mainRoot
 * @param {boolean} isBare
 * @returns {string}
 */
function projectDirName(mainRoot, isBare) {
  const norm = normalizeGitPath(mainRoot);
  const base = pathBaseName(norm);
  if (isBare) {
    if (base.startsWith(".")) {
      return pathBaseName(pathDirName(norm)) || base;
    }
    if (base.endsWith(".git") && base.length > 4) {
      return base.slice(0, -4);
    }
  }
  return base;
}

/**
 * Resolve the `<owner>/<name>` project identifier for a repository from `origin`,
 * falling back to the main worktree root's project directory name.
 *
 * @param {Io} io
 * @param {string} repo
 * @returns {Promise<string>}
 */
export async function projectOf(io, repo) {
  const origin = await remoteUrl(io, repo, "origin");
  if (origin) {
    const parsed = parseRemoteProject(origin);
    if (parsed) {
      return `${parsed.owner}/${parsed.name}`;
    }
  }
  const list = await worktreeList(io, repo);
  if (list.length > 0) {
    if (list[0].bare) {
      const common = await gitCommonDir(io, repo);
      return projectDirName(common, true);
    }
    return projectDirName(list[0].path, false);
  }
  const root = await mainWorktreeRoot(io, repo);
  return projectDirName(root, false);
}

/**
 * Find the worktree whose path is the deepest component-wise prefix of `dirPath`.
 *
 * @template {{ path: string } | { worktree: string } | string} T
 * @param {string} dirPath
 * @param {T[]} worktrees
 * @returns {T | null}
 */
export function owningWorktree(dirPath, worktrees) {
  const target = canonOrSelf(dirPath);
  /** @type {T | null} */
  let best = null;
  let bestLen = -1;

  for (const item of worktrees) {
    const rawPath =
      typeof item === "string"
        ? item
        : "worktree" in item
          ? item.worktree
          : item.path;
    const wt = canonOrSelf(rawPath);
    if (!wt) continue;
    const isMatch =
      target === wt ||
      (wt === "/"
        ? target.startsWith("/")
        : target.startsWith(wt.endsWith("/") ? wt : `${wt}/`));
    if (isMatch && wt.length > bestLen) {
      best = item;
      bestLen = wt.length;
    }
  }

  return best;
}

/**
 * Extract a worktree name from a directory path:
 * the immediate child of the nearest `*__worktrees` ancestor, else the path's basename.
 *
 * @param {string} dirPath
 * @returns {string | null}
 */
export function resolveNameFromPath(dirPath) {
  const norm = normalizeGitPath(dirPath);
  if (!norm || norm === "/" || /^[A-Za-z]:\/$/.test(norm)) return null;
  const segments = norm.split("/").filter((s) => s.length > 0 && !/^[A-Za-z]:$/.test(s));
  if (segments.length === 0) return null;

  for (let i = segments.length - 2; i >= 0; i--) {
    if (segments[i].endsWith("__worktrees")) {
      return segments[i + 1];
    }
  }
  return segments[segments.length - 1];
}

/**
 * @param {string} laneProject
 * @param {string} projectPart
 * @param {Array<string | null>} repoAliases
 * @returns {boolean}
 */
function projectMatches(laneProject, projectPart, repoAliases) {
  if (laneProject === projectPart) return true;
  if (laneProject.includes("/")) {
    const shortName = laneProject.slice(laneProject.lastIndexOf("/") + 1);
    if (shortName === projectPart) return true;
  }
  for (const alias of repoAliases) {
    if (alias && alias === projectPart) return true;
  }
  return false;
}

/**
 * @param {Candidate & { repoBase?: string | null }} candidate
 * @param {LocalRepoState} localRepo
 * @returns {Array<string | null>}
 */
function candidateProjectAliases(candidate, localRepo) {
  /** @type {Array<string | null>} */
  const aliases = [candidate.repoBase ?? null];
  if (
    candidate.lane &&
    candidate.lane.host !== "local" &&
    localRepo.project &&
    candidate.lane.project === localRepo.project
  ) {
    aliases.push(localRepo.repoBase);
  }
  return aliases;
}

/**
 * @param {Pointer} pointer
 * @param {string} projectPart
 * @param {string} handlePart
 * @param {LocalRepoState} localRepo
 * @returns {boolean}
 */
function unreachableMatchesQualified(pointer, projectPart, handlePart, localRepo) {
  if (pointer.handle !== handlePart && pointer.branch !== handlePart) {
    return false;
  }
  /** @type {Array<string | null>} */
  const aliases = [pointer.repoDir ?? null];
  if (pointer.host === "local") aliases.push(containerRepoNameFromPath(pointer.worktree));
  if (pointer.host !== "local" && localRepo.project && pointer.project === localRepo.project) {
    aliases.push(localRepo.repoBase);
  }
  return projectMatches(pointer.project, projectPart, aliases);
}

/**
 * @typedef {object} LocalRepoState
 * @property {boolean} inRepo
 * @property {string | null} project
 * @property {string | null} repoBase
 * @property {Array<{ worktree: string, branch: string | null, isMain: boolean, lane: Lane | null, foreign: boolean, pulled: boolean }>} entries
 */

/**
 * @param {Context} context
 * @returns {Promise<LocalRepoState>}
 */
async function inspectLocalRepo(context) {
  const dir = await probeGitDir(context.local, context.cwd);
  if (!dir) {
    return { inRepo: false, project: null, repoBase: null, entries: [] };
  }

  const worktrees = await worktreeList(context.local, context.cwd);
  const project = await projectOf(context.local, context.cwd);
  const repoBase =
    worktrees.length > 0 ? projectDirName(worktrees[0].path, worktrees[0].bare) : null;

  /** @type {LocalRepoState["entries"]} */
  const entries = [];
  for (const wt of worktrees) {
    if (wt.bare) continue;
    const raw = await readLane(context.local, wt.path);
    const foreign = raw !== null && raw.host !== "local";
    const pulled = raw !== null && !foreign && raw.homecoming?.stage === "pulled";
    const lane = raw !== null && !foreign && !pulled ? raw : null;
    entries.push({
      worktree: wt.path,
      branch: wt.branch,
      isMain: wt.isMain,
      lane,
      foreign,
      pulled,
    });
  }

  return { inRepo: true, project, repoBase, entries };
}

/**
 * @typedef {object} Candidate
 * @property {Lane | null} lane
 * @property {string} worktree
 * @property {string | null} branch
 * @property {string} host
 * @property {boolean} isMain
 */

/**
 * @param {Context} context
 * @param {Pointer} pointer
 * @param {{ includePulled?: boolean, resolveRepoBase?: boolean }} [opts]
 * @returns {Promise<{ status: "ok", lane: Lane, repoBase: string | null } | { status: "skip" } | { status: "unreachable" }>}
 */
async function resolvePointer(context, pointer, opts = {}) {
  /** @type {Io} */
  let io;
  /** @type {Lane | null} */
  let lane;
  let gone = false;
  try {
    io = await context.ioFor(pointer.host, pointer.mux);
    lane = await readLane(io, pointer.worktree);
    if (lane === null) {
      gone = await directoryGone(io, pointer.worktree);
    }
  } catch {
    return { status: "unreachable" };
  }
  if (lane === null) {
    if (gone) await removePointer(context, pointer);
    return { status: "skip" };
  }
  if (lane.host !== pointer.host) {
    return { status: "skip" };
  }
  if (!opts.includePulled && lane.homecoming?.stage === "pulled") {
    return { status: "skip" };
  }
  const pointerRepoDir =
    typeof pointer.repoDir === "string" && pointer.project === lane.project
      ? pointer.repoDir
      : null;
  let repoBase = pointerRepoDir;
  if (opts.resolveRepoBase && lane.host === "local") {
    repoBase = (await resolveRepoBaseForWorktree(io, lane.worktree)) ?? pointerRepoDir;
  }
  return { status: "ok", lane, repoBase };
}

/**
 * @param {Candidate} c
 * @returns {string}
 */
function describeCandidate(c) {
  if (c.lane) {
    return `${c.lane.project}:${c.lane.handle} (${c.lane.host})`;
  }
  return `${pathBaseName(c.worktree) || c.worktree} (${c.host})`;
}

/**
 * @param {Candidate[]} matches
 * @param {string} name
 * @returns {Candidate}
 */
function pickSingle(matches, name) {
  if (matches.length === 1) return matches[0];
  const labels = matches.map(describeCandidate).join(", ");
  throw new LaneError("ambiguous", `Ambiguous target '${name}': matches ${labels}`);
}

/**
 * @param {Candidate[]} rawCandidates
 * @returns {Candidate[]}
 */
function deduplicateCandidates(rawCandidates) {
  /** @type {Map<string, Candidate>} */
  const map = new Map();
  for (const c of rawCandidates) {
    const key = dedupKey(c.host, c.worktree);
    const existing = map.get(key);
    if (!existing || (!existing.lane && c.lane)) {
      map.set(key, c);
    }
  }
  return [...map.values()];
}

/**
 * @param {Candidate[]} candidates
 * @param {string} ref
 * @returns {Candidate | null}
 */
function matchBySession(candidates, ref) {
  const matches = candidates.filter(
    (c) =>
      c.lane !== null &&
      (c.lane.session === ref ||
        (Array.isArray(c.lane.extraWindows) && c.lane.extraWindows.includes(ref))),
  );
  if (matches.length === 0) return null;
  return pickSingle(matches, ref);
}

/**
 * @param {Candidate[]} candidates
 * @param {{ raw: string, handle: string }} selector
 * @param {boolean} allowUntracked
 * @param {Pointer[]} unreachable
 * @returns {Candidate | null}
 */
function matchHandle(candidates, selector, allowUntracked, unreachable) {
  let byHandle = candidates.filter((c) => {
    if (c.lane) return c.lane.handle === selector.handle;
    if (!allowUntracked) return false;
    return pathBaseName(c.worktree) === selector.handle;
  });
  if (byHandle.length > 1 && allowUntracked) {
    const linked = byHandle.filter((c) => !c.isMain);
    if (linked.length > 0) {
      byHandle = linked;
    }
  }
  const offlineHandles = unreachable.filter((p) =>
    p.handle === selector.handle && !byHandle.some((c) => c.lane?.project === p.project),
  );
  if (offlineHandles.length) throwUnreachableLookup(offlineHandles, selector.raw);
  return byHandle.length ? pickSingle(byHandle, selector.raw) : null;
}

/**
 * @param {Candidate[]} rawCandidates
 * @param {{ raw: string, handle: string, qualified: boolean }} selector
 * @param {boolean} allowUntracked
 * @param {Array<Pointer>} [unreachable]
 * @returns {Candidate | null}
 */
function matchCandidates(rawCandidates, selector, allowUntracked, unreachable = []) {
  const candidates = deduplicateCandidates(rawCandidates);

  if (!selector.qualified) {
    const bySession = matchBySession(candidates, selector.raw);
    if (bySession) return bySession;
  }

  const byHandle = matchHandle(candidates, selector, allowUntracked, unreachable);
  if (byHandle) return byHandle;

  const offlineBranches = unreachable.filter((p) =>
    p.branch === selector.handle &&
    !candidates.some((c) => c.lane?.project === p.project && c.lane?.handle === p.handle),
  );
  if (offlineBranches.length) throwUnreachableLookup(offlineBranches, selector.raw);

  const byBranch = candidates.filter((c) => {
    const branch = c.lane ? c.lane.branch : c.branch;
    return branch === selector.handle;
  });
  if (byBranch.length > 0) {
    return pickSingle(byBranch, selector.raw);
  }

  return null;
}

/**
 * @param {Context} context
 * @param {Array<Pointer>} pointers
 * @param {Set<string>} seenKeys
 * @param {string} [projectPart]
 * @returns {Promise<{ candidates: Array<Candidate & { repoBase?: string | null }>, unreachable: Array<Pointer> }>}
 */
async function loadPointerCandidates(context, pointers, seenKeys, projectPart) {
  /** @type {Array<Candidate & { repoBase?: string | null }>} */
  const candidates = [];
  /** @type {Array<Pointer>} */
  const unreachable = [];
  for (let pointer of pointers) {
    const key = dedupKey(pointer.host, pointer.worktree);
    if (seenKeys.has(key)) continue;
    if (
      projectPart && pointer.repoDir === projectPart && typeof pointer.controllerRoot === "string" &&
      !projectMatches(pointer.project, projectPart, [])
    ) {
      const checkout = await controllerCheckout(
        context, pointer.controllerRoot, pointer.project, pointer.repoDir,
      );
      if (checkout?.controllerRoot !== pointer.controllerRoot) {
        pointer = { ...pointer, repoDir: undefined };
      }
    }
    const res = await resolvePointer(context, pointer, { resolveRepoBase: Boolean(projectPart) });
    if (res.status === "ok") {
      seenKeys.add(dedupKey(res.lane.host, res.lane.worktree));
      candidates.push({
        lane: res.lane,
        worktree: res.lane.worktree,
        branch: res.lane.branch,
        host: res.lane.host,
        isMain: false,
        repoBase: res.repoBase,
      });
    } else if (res.status === "unreachable") {
      unreachable.push(pointer);
    }
  }
  return { candidates, unreachable };
}

/**
 * @param {Array<Pointer>} unreachable
 * @param {string} name
 * @returns {never}
 */
function throwUnreachableLookup(unreachable, name) {
  if (unreachable.length === 1) {
    const p = unreachable[0];
    throw new LaneError("error", `Cannot reach '${p.host}' for lane '${p.handle}'`);
  }
  const hosts = [...new Set(unreachable.map((p) => p.host))].join(", ");
  throw new LaneError("error", `Cannot reach host(s) ${hosts} while looking up '${name}'`);
}

/**
 * @param {Context} context
 * @param {string | null | undefined} name
 * @param {boolean} allowUntracked
 * @returns {Promise<Candidate>}
 */
async function resolveTargetInternal(context, name, allowUntracked) {
  const localRepo = await inspectLocalRepo(context);

  const localCandidates = localRepo.entries
    .filter((e) => !e.foreign && !e.pulled && (allowUntracked || e.lane !== null))
    .map((e) => ({
      lane: e.lane,
      worktree: e.worktree,
      branch: e.branch,
      host: "local",
      isMain: e.isMain,
    }));

  if (name === null || name === undefined || name === "") {
    if (localRepo.inRepo) {
      const owned = owningWorktree(context.cwd, localRepo.entries);
      if (owned) {
        if (!owned.foreign && !owned.pulled && (owned.lane || allowUntracked)) {
          return {
            lane: owned.lane,
            worktree: owned.worktree,
            branch: owned.branch,
            host: "local",
            isMain: owned.isMain,
          };
        }
        throw new LaneError("notFound", `No lane found for '${context.cwd}'`);
      }
    }
    if (allowUntracked) {
      const inferred = resolveNameFromPath(context.cwd);
      if (inferred) {
        return resolveTargetInternal(context, inferred, true);
      }
    }
    throw new LaneError("notFound", `No lane found for '${context.cwd}'`);
  }

  const localSession = matchBySession(localCandidates, name);
  if (localSession) return localSession;

  const allPointers = (await listPointers(context)).filter((p) => !p.forgotten);
  const currentPointers = localRepo.inRepo
    ? allPointers.filter((p) => p.project === localRepo.project)
    : [];
  const otherPointers = localRepo.inRepo
    ? allPointers.filter((p) => p.project !== localRepo.project)
    : allPointers;

  const seenLocalKeys = new Set(localRepo.entries.map((e) => dedupKey("local", e.worktree)));

  const colonIdx = name.indexOf(":");
  const hasColon = colonIdx > 0 && colonIdx < name.length - 1;

  if (hasColon) {
    const projectPart = name.slice(0, colonIdx);
    const handlePart = name.slice(colonIdx + 1);
    const selector = { raw: name, handle: handlePart, qualified: true };

    /** @type {Set<Pointer>} */
    const inspectedPointers = new Set();

    if (
      localRepo.inRepo &&
      localRepo.project &&
      projectMatches(localRepo.project, projectPart, [localRepo.repoBase])
    ) {
      for (const p of currentPointers) inspectedPointers.add(p);
      const resCurrent = await loadPointerCandidates(
        context,
        currentPointers,
        new Set(seenLocalKeys),
        projectPart,
      );
      const verifiedCurrent = resCurrent.candidates.filter(
        (c) =>
          c.lane &&
          projectMatches(c.lane.project, projectPart, candidateProjectAliases(c, localRepo)),
      );
      const scope = [...localCandidates, ...verifiedCurrent];
      const bySession = matchBySession(scope, name);
      if (bySession) return bySession;
      const offline = resCurrent.unreachable.filter((p) =>
        unreachableMatchesQualified(p, projectPart, handlePart, localRepo),
      );
      const matched = matchCandidates(scope, selector, allowUntracked, offline);
      if (matched) return matched;
    }

    const uninspectedPointers = allPointers.filter((p) => !inspectedPointers.has(p));
    const candidateOtherPointers = uninspectedPointers.filter(
      (p) =>
        projectMatches(p.project, projectPart, [
          p.repoDir ?? null,
          p.host === "local" ? containerRepoNameFromPath(p.worktree) : null,
        ]) ||
        p.handle === handlePart ||
        p.branch === handlePart,
    );
    if (candidateOtherPointers.length > 0) {
      for (const p of candidateOtherPointers) inspectedPointers.add(p);
      const resOther = await loadPointerCandidates(
        context,
        candidateOtherPointers,
        new Set(seenLocalKeys),
        projectPart,
      );
      const bySession = matchBySession(resOther.candidates, name);
      if (bySession) return bySession;
      const verifiedOther = resOther.candidates.filter(
        (c) =>
          c.lane &&
          projectMatches(c.lane.project, projectPart, candidateProjectAliases(c, localRepo)),
      );
      const offline = resOther.unreachable.filter((p) =>
        unreachableMatchesQualified(p, projectPart, handlePart, localRepo),
      );
      const matched = matchCandidates(verifiedOther, selector, false, offline);
      if (matched) return matched;
    }

    const remainingPointers = allPointers.filter((p) => !inspectedPointers.has(p));
    if (remainingPointers.length > 0) {
      const resRemaining = await loadPointerCandidates(
        context,
        remainingPointers,
        new Set(seenLocalKeys),
      );
      const bySession = matchBySession(resRemaining.candidates, name);
      if (bySession) return bySession;
    }

    throw new LaneError("notFound", `Lane '${name}' not found`);
  }

  const selector = { raw: name, handle: name, qualified: false };
  const currentSeenKeys = new Set(seenLocalKeys);
  const currentHandlePointers = currentPointers.filter((p) => p.handle === name);
  const resCurrentHandle = await loadPointerCandidates(
    context,
    currentHandlePointers,
    currentSeenKeys,
  );
  const currentHandleScope = deduplicateCandidates([
    ...localCandidates,
    ...resCurrentHandle.candidates,
  ]);

  const currentByHandle = matchHandle(
    currentHandleScope, selector, allowUntracked, resCurrentHandle.unreachable,
  );
  if (currentByHandle) return currentByHandle;

  const localByBranch = deduplicateCandidates(localCandidates).filter((c) => {
    const branch = c.lane ? c.lane.branch : c.branch;
    return branch === name;
  });
  if (localByBranch.length > 0) {
    return pickSingle(localByBranch, name);
  }

  const remainingCurrentPointers = currentPointers.filter((p) => p.handle !== name);
  const resCurrentRest = await loadPointerCandidates(
    context,
    remainingCurrentPointers,
    currentSeenKeys,
  );
  const currentRestMatch = matchCandidates(
    [...resCurrentHandle.candidates, ...resCurrentRest.candidates],
    selector,
    false,
    resCurrentRest.unreachable,
  );
  if (currentRestMatch) return currentRestMatch;

  const otherSeenKeys = new Set();
  const otherHandlePointers = otherPointers.filter((p) => p.handle === name);
  const resOtherHandle = await loadPointerCandidates(context, otherHandlePointers, otherSeenKeys);
  const otherHandleMatch = matchCandidates(
    resOtherHandle.candidates,
    selector,
    false,
    resOtherHandle.unreachable,
  );
  if (otherHandleMatch) return otherHandleMatch;

  const remainingOtherPointers = otherPointers.filter((p) => p.handle !== name);
  const resOtherRest = await loadPointerCandidates(context, remainingOtherPointers, otherSeenKeys);
  const otherRestMatch = matchCandidates(
    [...resOtherHandle.candidates, ...resOtherRest.candidates],
    selector,
    false,
    resOtherRest.unreachable,
  );
  if (otherRestMatch) return otherRestMatch;

  throw new LaneError("notFound", `Lane '${name}' not found`);
}

/**
 * Find one lane by name or current directory, throwing `notFound` or `ambiguous`.
 *
 * @param {Context} context
 * @param {string | null} name
 * @returns {Promise<Lane>}
 */
export async function findLane(context, name) {
  const found = await resolveTargetInternal(context, name, false);
  if (!found.lane) {
    throw new LaneError("notFound", `Lane '${name ?? context.cwd}' not found`);
  }
  return found.lane;
}

/**
 * Find one lane or untracked worktree target by name or current directory.
 *
 * @param {Context} context
 * @param {string | null} name
 * @returns {Promise<Target>}
 */
export async function findTarget(context, name) {
  const found = await resolveTargetInternal(context, name, true);
  return {
    lane: found.lane,
    worktree: found.worktree,
    branch: found.branch,
    host: found.host,
  };
}

/**
 * @param {Context} context
 * @param {{ project?: string, pulled?: boolean }} [opts]
 * @returns {Promise<{ lanes: Lane[], unreachable: string[], unreachableEndpoints: Set<string> }>}
 */
async function allLanesDetailed(context, opts = {}) {
  const filterProject = opts?.project ?? null;
  const includePulled = Boolean(opts?.pulled);

  /** @type {Map<string, Lane>} */
  const laneMap = new Map();
  /** @type {Set<string>} */
  const unreachable = new Set();
  /** @type {Set<string>} */
  const unreachableEndpoints = new Set();

  const dir = await probeGitDir(context.local, context.cwd);
  if (dir) {
    const localProject = await projectOf(context.local, context.cwd);
    if (!filterProject || localProject === filterProject) {
      const localList = await listLanes(context.local, context.cwd, { host: "local" });
      for (const item of localList) {
        if (!item.lane || item.foreign) continue;
        if (!includePulled && item.lane.homecoming?.stage === "pulled") continue;
        laneMap.set(dedupKey("local", item.lane.worktree), item.lane);
      }
    }
  }

  const pointers = await listPointers(context);
  for (const pointer of pointers) {
    if (pointer.forgotten) continue;
    if (filterProject && pointer.project !== filterProject) continue;
    const endpointKey = `${pointer.host}\0${pointer.mux}`;
    if (unreachableEndpoints.has(endpointKey)) continue;

    const ptrKey = dedupKey(pointer.host, pointer.worktree);
    if (laneMap.has(ptrKey)) continue;

    const res = await resolvePointer(context, pointer, { includePulled });
    if (res.status === "unreachable") {
      unreachableEndpoints.add(endpointKey);
      unreachable.add(pointer.host);
    } else if (res.status === "ok") {
      if (filterProject && res.lane.project !== filterProject) continue;
      laneMap.set(dedupKey(res.lane.host, res.lane.worktree), res.lane);
    }
  }

  return {
    lanes: [...laneMap.values()],
    unreachable: [...unreachable],
    unreachableEndpoints,
  };
}

/**
 * List lanes across the current local repository and all non-forgotten pointers,
 * reporting unreachable hosts without dropping their pointers.
 *
 * @param {Context} context
 * @param {{ project?: string, pulled?: boolean }} [opts]
 * @returns {Promise<{ lanes: Lane[], unreachable: string[] }>}
 */
export async function allLanes(context, opts = {}) {
  const { lanes, unreachable } = await allLanesDetailed(context, opts);
  return { lanes, unreachable };
}

/**
 * List sorted unique lane handles from local repository records and non-forgotten local pointers.
 * Never calls `context.ioFor`.
 *
 * @param {Context} context
 * @returns {Promise<string[]>}
 */
export async function knownHandles(context) {
  /** @type {Set<string>} */
  const handles = new Set();

  const dir = await probeGitDir(context.local, context.cwd);
  if (dir) {
    const localList = await listLanes(context.local, context.cwd, { host: "local" });
    for (const item of localList) {
      if (!item.lane || item.foreign) continue;
      if (item.lane.homecoming?.stage === "pulled") continue;
      handles.add(item.lane.handle);
    }
  }

  const pointers = await listPointers(context);
  for (const pointer of pointers) {
    if (pointer.forgotten) continue;
    handles.add(pointer.handle);
  }

  return [...handles].sort();
}

/**
 * Assert that a handle (and optional branch) is not already claimed in `project` on any host.
 *
 * @param {Context} context
 * @param {{ project: string, handle: string, branch?: string }} opts
 * @returns {Promise<void>}
 */
export async function assertFree(context, opts) {
  const { project, handle, branch } = opts;
  const { lanes, unreachableEndpoints } = await allLanesDetailed(context, { project });

  for (const lane of lanes) {
    if (lane.handle === handle) {
      throw new LaneError(
        "error",
        `Handle '${handle}' is already in use in '${project}' on '${lane.host}'`,
      );
    }
    if (branch && lane.branch === branch) {
      throw new LaneError(
        "error",
        `Branch '${branch}' is already in use by lane '${lane.handle}' in '${project}' on '${lane.host}'`,
      );
    }
  }

  if (unreachableEndpoints.size > 0) {
    const resolvedKeys = new Set(lanes.map((l) => dedupKey(l.host, l.worktree)));
    const pointers = await listPointers(context);
    for (const pointer of pointers) {
      if (
        pointer.forgotten ||
        pointer.project !== project ||
        !unreachableEndpoints.has(`${pointer.host}\0${pointer.mux}`) ||
        resolvedKeys.has(dedupKey(pointer.host, pointer.worktree))
      ) {
        continue;
      }
      if (pointer.handle === handle) {
        throw new LaneError(
          "error",
          `Handle '${handle}' is already claimed in '${project}' on unreachable host '${pointer.host}'`,
        );
      }
      if (branch) {
        if (pointer.branch === branch) {
          throw new LaneError(
            "error",
            `Branch '${branch}' is already claimed by lane '${pointer.handle}' in '${project}' on unreachable host '${pointer.host}'`,
          );
        }
        if (typeof pointer.branch !== "string") {
          throw new LaneError(
            "error",
            `Cannot verify branch '${branch}' is free in '${project}' while host '${pointer.host}' is unreachable`,
          );
        }
      }
    }
  }
}

/**
 * Refuse an operation on a lane hosted on another machine.
 *
 * @param {Lane} lane
 * @param {string} command
 * @returns {void}
 */
export function requireLocal(lane, command) {
  if (lane.host !== "local") {
    throw new LaneError(
      "error",
      `'${lane.handle}' is a remote workspace on '${lane.host}'; \`lane ${command}\` does not support remote workspaces yet`,
    );
  }
}

/**
 * Refuse an operation on a remote pane session reference.
 *
 * @param {string} name
 * @param {string} command
 * @returns {never}
 */
export function requireLocalRef(name, command) {
  throw new LaneError(
    "error",
    `'${name}' is the pane of a remote agent; \`lane ${command}\` takes a local worktree or session reference`,
  );
}

/**
 * Compute the clone directory path for a project on a remote host.
 *
 * @param {Host} host
 * @param {string} project
 * @returns {string}
 */
export function clonePath(host, project) {
  const trimmed = project.trim().replace(/\/+$/, "");
  let name = trimmed.includes("/") ? trimmed.slice(trimmed.lastIndexOf("/") + 1) : trimmed;
  if (name.endsWith(".git") && name.length > 4) {
    name = name.slice(0, -4);
  }
  if (!name || name === "." || name === "..") {
    throw new LaneError("error", `Invalid project identifier '${project}'`);
  }
  return joinNormalized(host.projects, name);
}

/**
 * @param {string} input
 * @returns {string}
 */
function slugify(input) {
  let mapped = "";
  for (const ch of input) {
    mapped += TRANSLITERATE_MAP.get(ch) ?? ch;
  }
  return mapped
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Validate a handle against emptiness, path traversal, and whitespace rules.
 *
 * @param {string} handle
 * @returns {string}
 */
export function validateHandle(handle) {
  if (handle.length === 0) {
    throw new LaneError("error", "Handle cannot be empty");
  }
  if (handle.includes("..") || handle.startsWith("/")) {
    throw new LaneError("error", "Handle cannot contain path traversal");
  }
  if (/\s/.test(handle)) {
    throw new LaneError("error", "Handle cannot contain whitespace");
  }
  return handle;
}

/**
 * Derive a normalized lane handle from a branch name or explicit `--name`.
 *
 * @param {string} branch
 * @param {{ name?: string | null, naming?: "full" | "basename", prefix?: string | null }} [opts]
 * @returns {string}
 */
export function deriveHandle(branch, opts = {}) {
  let raw;
  if (opts?.name !== undefined && opts?.name !== null) {
    raw = opts.name;
  } else {
    const naming = opts?.naming ?? "full";
    const base =
      naming === "basename"
        ? branch.replace(/\/+$/, "").split("/").pop() ?? ""
        : branch;
    raw = opts?.prefix ? `${opts.prefix}${base}` : base;
  }
  return validateHandle(slugify(raw));
}

/**
 * Validate a `--parent-session` name without slugifying it.
 *
 * @param {string} session
 * @returns {string}
 */
export function validateParentSession(session) {
  if (typeof session !== "string" || session.trim().length === 0) {
    throw new LaneError("error", "Parent session cannot be empty");
  }
  if (/[\x00-\x1f\x7f]/.test(session)) {
    throw new LaneError("error", "Parent session cannot contain control characters");
  }
  return session;
}

/**
 * Derive the git branch name for a lane.
 * Keeps single-lane branch names verbatim, resolves fork (`owner:branch`) and
 * remote (`<remote>/<branch>`) specs, and appends multi-lane suffixes when provided.
 *
 * @param {string} input
 * @param {{ remotes?: string[], isRemote?: boolean, agent?: string | null, foreachValue?: string | null, foreach?: string | null, index?: number | null, num?: number | null }} [opts]
 * @returns {string}
 */
export function branchName(input, opts = {}) {
  if (typeof input !== "string" || input.trim().length === 0) {
    throw new LaneError("error", "Branch name cannot be empty");
  }
  let base = input;

  const fork = parseForkBranchSpec(input);
  if (fork) {
    base = `${fork.owner}-${fork.branch}`;
  } else if (opts?.isRemote || Array.isArray(opts?.remotes)) {
    const remoteSpec = parseRemoteBranchSpec(input);
    if (
      remoteSpec &&
      (opts.isRemote || (Array.isArray(opts.remotes) && opts.remotes.includes(remoteSpec.remote)))
    ) {
      base = remoteSpec.branch;
    }
  }

  let result = base;
  if (opts?.agent) {
    const agentSlug = slugify(opts.agent);
    if (agentSlug) result += `-${agentSlug}`;
  }
  const foreachVal = opts?.foreachValue ?? opts?.foreach ?? null;
  if (foreachVal) {
    const foreachSlug = slugify(foreachVal);
    if (foreachSlug) result += `-${foreachSlug}`;
  }
  const num = opts?.num ?? opts?.index ?? null;
  if (num !== null && num !== undefined) {
    result += `-${num}`;
  }
  return result;
}

/**
 * @param {string} template
 */
function validateWorktreeTemplate(template) {
  let pos = 0;
  while (pos < template.length) {
    const open = template.indexOf("{", pos);
    if (open === -1) break;
    const close = template.indexOf("}", open + 1);
    if (close === -1) {
      throw new LaneError(
        "error",
        `worktree_dir: unterminated '{' in template '${template}'`,
      );
    }
    const placeholder = template.slice(open, close + 1);
    if (placeholder !== PROJECT_PLACEHOLDER) {
      throw new LaneError(
        "error",
        `worktree_dir: unknown placeholder '${placeholder}' in '${template}' (only '${PROJECT_PLACEHOLDER}' is supported)`,
      );
    }
    pos = close + 1;
  }
}

/**
 * Derive the filesystem path for a lane worktree from the main worktree root and handle.
 *
 * @param {string} mainRoot
 * @param {string} handle
 * @param {{ worktreeDir?: string | null, home?: string | null, projectName?: string | null }} [opts]
 * @returns {string}
 */
export function worktreePath(mainRoot, handle, opts = {}) {
  validateHandle(handle);
  if (handle.includes("/") || handle.includes("\\")) {
    throw new LaneError("error", "Handle cannot contain path traversal");
  }
  const normMain = normalizeGitPath(mainRoot);
  const projectName = opts?.projectName ?? pathBaseName(normMain);

  let baseDir;
  if (!opts?.worktreeDir) {
    baseDir = joinNormalized(pathDirName(normMain), `${projectName}__worktrees`);
  } else {
    const template = opts.worktreeDir;
    validateWorktreeTemplate(template);

    let expanded = template;
    if (opts?.home) {
      if (expanded === "~") {
        expanded = normalizeGitPath(opts.home);
      } else if (expanded.startsWith("~/") || expanded.startsWith("~\\")) {
        expanded = joinNormalized(normalizeGitPath(opts.home), expanded.slice(2));
      }
    }

    expanded = normalizeGitPath(expanded.replaceAll(PROJECT_PLACEHOLDER, projectName));
    baseDir = isAbsPath(expanded) ? expanded : resolveGitRelative(normMain, expanded);
  }

  return joinNormalized(baseDir, handle);
}

/**
 * Build a session name by concatenating `prefix` and `name` with nothing between.
 *
 * @param {string} prefix
 * @param {string} name
 * @returns {string}
 */
export function sessionName(prefix, name) {
  return `${prefix}${name}`;
}
