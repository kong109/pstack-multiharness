import { LaneError } from "./errors.mjs";

/**
 * Read `lane.json` for a worktree, or return `null` if none exists.
 *
 * @param {import("./types.mjs").Io} _io
 * @param {string} _worktree
 * @returns {Promise<import("./types.mjs").Lane | null>}
 */
export async function readLane(_io, _worktree) {
  throw new LaneError("error", "not implemented");
}

/**
 * Write `lane.json` for a lane atomically inside its worktree git directory.
 *
 * @param {import("./types.mjs").Io} _io
 * @param {import("./types.mjs").Lane} _lane
 * @returns {Promise<void>}
 */
export async function writeLane(_io, _lane) {
  throw new LaneError("error", "not implemented");
}

/**
 * Read the `sent.json` fence beside `lane.json`, or return `null` if absent.
 *
 * @param {import("./types.mjs").Io} _io
 * @param {string} _worktree
 * @returns {Promise<import("./types.mjs").SentTurn | null>}
 */
export async function readSent(_io, _worktree) {
  throw new LaneError("error", "not implemented");
}

/**
 * Atomically replace `sent.json` beside `lane.json`.
 *
 * @param {import("./types.mjs").Io} _io
 * @param {string} _worktree
 * @param {import("./types.mjs").SentTurn} _sent
 * @returns {Promise<void>}
 */
export async function writeSent(_io, _worktree, _sent) {
  throw new LaneError("error", "not implemented");
}

/**
 * List worktrees in a repository along with any lane records and foreign flags.
 *
 * @param {import("./types.mjs").Io} _io
 * @param {string} _repo
 * @param {{ host: string }} _opts
 * @returns {Promise<Array<{ worktree: string, branch: string | null, lane: import("./types.mjs").Lane | null, foreign: boolean }>>}
 */
export async function listLanes(_io, _repo, _opts) {
  throw new LaneError("error", "not implemented");
}

/**
 * Find one lane by name or current directory, throwing `notFound` or `ambiguous`.
 *
 * @param {import("./types.mjs").Context} _context
 * @param {string | null} _name
 * @returns {Promise<import("./types.mjs").Lane>}
 */
export async function findLane(_context, _name) {
  throw new LaneError("error", "not implemented");
}

/**
 * Find one lane or untracked worktree target by name or current directory.
 *
 * @param {import("./types.mjs").Context} _context
 * @param {string | null} _name
 * @returns {Promise<import("./types.mjs").Target>}
 */
export async function findTarget(_context, _name) {
  throw new LaneError("error", "not implemented");
}

/**
 * List lanes across local and configured hosts, reporting any unreachable hosts.
 *
 * @param {import("./types.mjs").Context} _context
 * @param {{ project?: string, pulled?: boolean }} _opts
 * @returns {Promise<{ lanes: import("./types.mjs").Lane[], unreachable: string[] }>}
 */
export async function allLanes(_context, _opts) {
  throw new LaneError("error", "not implemented");
}

/**
 * List known lane handles from local state files without contacting remote hosts.
 *
 * @param {import("./types.mjs").Context} _context
 * @returns {Promise<string[]>}
 */
export async function knownHandles(_context) {
  throw new LaneError("error", "not implemented");
}

/**
 * Assert that a handle (and optional branch) is not already in use for a project.
 *
 * @param {import("./types.mjs").Context} _context
 * @param {{ project: string, handle: string, branch?: string }} _opts
 * @returns {Promise<void>}
 */
export async function assertFree(_context, _opts) {
  throw new LaneError("error", "not implemented");
}

/**
 * Refuse an operation on a lane hosted on another machine.
 *
 * @param {import("./types.mjs").Lane} _lane
 * @param {string} _command
 * @returns {void}
 */
export function requireLocal(_lane, _command) {
  throw new LaneError("error", "not implemented");
}

/**
 * Write a local pointer file for a lane.
 *
 * @param {import("./types.mjs").Context} _context
 * @param {import("./types.mjs").Lane} _lane
 * @returns {Promise<void>}
 */
export async function writePointer(_context, _lane) {
  throw new LaneError("error", "not implemented");
}

/**
 * Remove the local pointer matching this lane.
 *
 * @param {import("./types.mjs").Context} _context
 * @param {Pick<import("./types.mjs").Lane, "project" | "handle" | "host">} _lane
 * @returns {Promise<void>}
 */
export async function removePointer(_context, _lane) {
  throw new LaneError("error", "not implemented");
}

/**
 * Mark a lane's local pointer as `forgotten` and retain it on disk.
 *
 * @param {import("./types.mjs").Context} _context
 * @param {Pick<import("./types.mjs").Lane, "project" | "handle" | "host">} _lane
 * @returns {Promise<void>}
 */
export async function forgetPointer(_context, _lane) {
  throw new LaneError("error", "not implemented");
}

/**
 * List every pointer file on this machine, including forgotten ones.
 *
 * @param {import("./types.mjs").Context} _context
 * @returns {Promise<import("./types.mjs").Pointer[]>}
 */
export async function listPointers(_context) {
  throw new LaneError("error", "not implemented");
}

/**
 * Resolve the `<owner>/<name>` project identifier for a repository.
 *
 * @param {import("./types.mjs").Io} _io
 * @param {string} _repo
 * @returns {Promise<string>}
 */
export async function projectOf(_io, _repo) {
  throw new LaneError("error", "not implemented");
}

/**
 * Compute the clone directory path for a project on a remote host.
 *
 * @param {import("./types.mjs").Host} _host
 * @param {string} _project
 * @returns {string}
 */
export function clonePath(_host, _project) {
  throw new LaneError("error", "not implemented");
}

/**
 * Derive a normalized lane handle from user input.
 *
 * @returns {string}
 */
export function deriveHandle() {
  throw new LaneError("error", "not implemented");
}

/**
 * Derive the git branch name for a lane.
 *
 * @returns {string}
 */
export function branchName() {
  throw new LaneError("error", "not implemented");
}

/**
 * Derive the filesystem path for a lane worktree.
 *
 * @returns {string}
 */
export function worktreePath() {
  throw new LaneError("error", "not implemented");
}

/**
 * Build a session name by concatenating `prefix` and `name`.
 *
 * @param {string} _prefix
 * @param {string} _name
 * @returns {string}
 */
export function sessionName(_prefix, _name) {
  throw new LaneError("error", "not implemented");
}
