import { LaneError } from "./errors.mjs";

/**
 * Run configured lifecycle hooks with `LANE_*` environment variables.
 *
 * @param {import("./types.mjs").Io} _io
 * @param {{ hooks: string[], vars: import("./types.mjs").HookVars, cwd: string, shell: string[] | null, remote: boolean }} _opts
 * @returns {Promise<void>}
 */
export async function runHooks(_io, _opts) {
  throw new LaneError("error", "not implemented");
}
