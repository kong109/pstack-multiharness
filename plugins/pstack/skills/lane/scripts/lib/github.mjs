import { LaneError } from "./errors.mjs";

/**
 * Look up the pull request associated with a branch.
 *
 * @param {import("./types.mjs").Io} _io
 * @param {{ cwd: string, branch: string }} _opts
 * @returns {Promise<import("./types.mjs").Pr | null>}
 */
export async function prForBranch(_io, _opts) {
  throw new LaneError("error", "not implemented");
}

/**
 * Look up a pull request by number.
 *
 * @param {import("./types.mjs").Io} _io
 * @param {{ cwd: string, number: number }} _opts
 * @returns {Promise<import("./types.mjs").Pr | null>}
 */
export async function prByNumber(_io, _opts) {
  throw new LaneError("error", "not implemented");
}

/**
 * List pull requests for a repository in a single `gh pr list` call.
 *
 * @param {import("./types.mjs").Io} _io
 * @param {{ cwd: string }} _opts
 * @returns {Promise<import("./types.mjs").Pr[]>}
 */
export async function listPrs(_io, _opts) {
  throw new LaneError("error", "not implemented");
}
