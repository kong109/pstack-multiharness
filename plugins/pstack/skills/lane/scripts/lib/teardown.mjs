import { LaneError } from "./errors.mjs";

/**
 * Tear down a lane or worktree: session, hooks, trust, worktree, branch, and pointer.
 *
 * @param {import("./types.mjs").Context} _context
 * @param {import("./types.mjs").Target} _target
 * @param {import("./types.mjs").RemoveOpts} _opts
 * @returns {Promise<void>}
 */
export async function removeLane(_context, _target, _opts) {
  throw new LaneError("error", "not implemented");
}

/**
 * Close the requested session window(s) for a lane without removing its worktree.
 *
 * @param {import("./types.mjs").Context} _context
 * @param {import("./types.mjs").Lane} _lane
 * @param {{ which: "agent" | "current" | "all" }} _opts
 * @returns {Promise<void>}
 */
export async function closeSession(_context, _lane, _opts) {
  throw new LaneError("error", "not implemented");
}
