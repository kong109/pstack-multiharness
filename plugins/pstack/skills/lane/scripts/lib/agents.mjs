import { LaneError } from "./errors.mjs";

/**
 * Resolve an agent profile name or raw command line into an `AgentLaunch`.
 *
 * @param {import("./types.mjs").Config["agents"]} _agents
 * @param {string} _name
 * @param {{ resume?: boolean, fork?: { session: string } }} _opts
 * @returns {import("./types.mjs").AgentLaunch}
 */
export function resolveAgent(_agents, _name, _opts) {
  throw new LaneError("error", "not implemented");
}

/**
 * Prepare a forked agent conversation for a new worktree.
 *
 * @param {import("./types.mjs").Io} _io
 * @param {{ kind: string, sourceRepo: string, worktree: string, session: string | null }} _opts
 * @returns {Promise<{ session: string }>}
 */
export async function prepareFork(_io, _opts) {
  throw new LaneError("error", "not implemented");
}
