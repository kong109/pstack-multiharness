import { LaneError } from "./errors.mjs";

/**
 * Find and merge user config, project config, and the hosts table into a normalized `Config`.
 *
 * @param {import("./types.mjs").Io} _local
 * @param {{ configDir: string, cwd: string, projectFile?: string, agent?: string, layout?: string }} _opts
 * @returns {Promise<import("./types.mjs").Config>}
 */
export async function loadConfig(_local, _opts) {
  throw new LaneError("error", "not implemented");
}

/**
 * Return the configured `Host` entry for `name`, or `null` for `"local"`.
 *
 * @param {import("./types.mjs").Config} _config
 * @param {string} _name
 * @returns {import("./types.mjs").Host | null}
 */
export function hostFor(_config, _name) {
  throw new LaneError("error", "not implemented");
}
