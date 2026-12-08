import { LaneError } from "./errors.mjs";

/**
 * Resolve the repository root for a path via git.
 *
 * @returns {Promise<string>}
 */
export async function repoRoot() {
  throw new LaneError("error", "not implemented");
}

/**
 * Determine the default branch of a repository.
 *
 * @returns {Promise<string>}
 */
export async function defaultBranch() {
  throw new LaneError("error", "not implemented");
}

/**
 * Resolve the base ref for a new lane branch.
 *
 * @returns {Promise<string>}
 */
export async function resolveBase() {
  throw new LaneError("error", "not implemented");
}

/**
 * List git worktrees for a repository.
 *
 * @returns {Promise<unknown[]>}
 */
export async function worktreeList() {
  throw new LaneError("error", "not implemented");
}

/**
 * Create a new git worktree.
 *
 * @returns {Promise<void>}
 */
export async function worktreeAdd() {
  throw new LaneError("error", "not implemented");
}

/**
 * List branches in a repository.
 *
 * @returns {Promise<string[]>}
 */
export async function branchList() {
  throw new LaneError("error", "not implemented");
}

/**
 * Remove a git worktree without `--force` unless `opts.force` is true.
 *
 * @param {import("./types.mjs").Io} _io
 * @param {string} _repo
 * @param {{ path: string, force: boolean }} _opts
 * @returns {Promise<void>}
 */
export async function worktreeRemove(_io, _repo, _opts) {
  throw new LaneError("error", "not implemented");
}

/**
 * Delete a local git branch (`-d`, or `-D` when `opts.force` is true).
 *
 * @param {import("./types.mjs").Io} _io
 * @param {string} _repo
 * @param {{ branch: string, force: boolean }} _opts
 * @returns {Promise<void>}
 */
export async function branchDelete(_io, _repo, _opts) {
  throw new LaneError("error", "not implemented");
}

/**
 * Check whether `opts.branch` is merged into `opts.into`.
 *
 * @param {import("./types.mjs").Io} _io
 * @param {string} _repo
 * @param {{ branch: string, into: string }} _opts
 * @returns {Promise<boolean>}
 */
export async function isMerged(_io, _repo, _opts) {
  throw new LaneError("error", "not implemented");
}

/**
 * Inspect staged, unstaged, and untracked files in a worktree.
 *
 * @param {import("./types.mjs").Io} _io
 * @param {string} _worktree
 * @returns {Promise<{ staged: string[], unstaged: string[], untracked: string[] }>}
 */
export async function isClean(_io, _worktree) {
  throw new LaneError("error", "not implemented");
}

/**
 * Verify that `ref` is pushed to origin, or throw a `LaneError` naming the ref.
 *
 * @param {import("./types.mjs").Io} _io
 * @param {string} _repo
 * @param {string} _ref
 * @returns {Promise<void>}
 */
export async function ensurePushed(_io, _repo, _ref) {
  throw new LaneError("error", "not implemented");
}

/**
 * Clone `opts.project` into `opts.path` if it does not already exist.
 *
 * @param {import("./types.mjs").Io} _io
 * @param {{ path: string, project: string }} _opts
 * @returns {Promise<void>}
 */
export async function cloneIfMissing(_io, _opts) {
  throw new LaneError("error", "not implemented");
}

/**
 * Push a remote host's lane branch to origin and fetch it into the local repository.
 *
 * @param {import("./types.mjs").Io} _hostIo
 * @param {import("./types.mjs").Io} _local
 * @param {{ hostWorktree: string, localRepo: string, branch: string }} _opts
 * @returns {Promise<{ created: boolean, head: string, createdLocal: boolean }>}
 */
export async function bringHome(_hostIo, _local, _opts) {
  throw new LaneError("error", "not implemented");
}

/**
 * Delete a branch on origin.
 *
 * @param {import("./types.mjs").Io} _io
 * @param {string} _repo
 * @param {string} _branch
 * @returns {Promise<void>}
 */
export async function dropRemoteBranch(_io, _repo, _branch) {
  throw new LaneError("error", "not implemented");
}
