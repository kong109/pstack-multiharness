import { LaneError } from "./errors.mjs";

/**
 * Preapprove folder trust for an agent CLI and return any non-fatal warnings.
 *
 * @param {import("./types.mjs").Io} _io
 * @param {{ kind: string, repo: string, worktree: string, workingDir: string, env: Record<string, string> }} _opts
 * @returns {Promise<string[]>}
 */
export async function preapprove(_io, _opts) {
  throw new LaneError("error", "not implemented");
}

/**
 * Remove trust entries keyed by `opts.worktree` across all supported agent stores.
 *
 * @param {import("./types.mjs").Io} _io
 * @param {{ worktree: string, env: Record<string, string> }} _opts
 * @returns {Promise<void>}
 */
export async function forgetTrust(_io, _opts) {
  throw new LaneError("error", "not implemented");
}
