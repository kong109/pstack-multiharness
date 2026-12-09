import { LaneError } from "./errors.mjs";

/**
 * Materialize a local worktree copy for a lane hosted on another machine.
 *
 * @param {import("./types.mjs").Context} _context
 * @param {import("./types.mjs").Lane} _lane
 * @param {{ hooks: boolean }} _opts
 * @returns {Promise<{ worktree: string, created: boolean }>}
 */
export async function hydrateLane(_context, _lane, _opts) {
  throw new LaneError("error", "not implemented");
}

/**
 * Bring a remote lane home and run its landing step, resuming from `lane.homecoming`.
 *
 * @param {import("./types.mjs").Context} _context
 * @param {import("./types.mjs").Lane} _lane
 * @param {{ kind: "merge" | "pull", hooks: boolean, land: import("./types.mjs").Landing }} _opts
 * @returns {Promise<{ worktree: string, outcome: "landed" | "conflicted" }>}
 */
export async function comeHome(_context, _lane, _opts) {
  throw new LaneError("error", "not implemented");
}
