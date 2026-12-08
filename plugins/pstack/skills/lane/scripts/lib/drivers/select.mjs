import { LaneError } from "../errors.mjs";

/**
 * Select the multiplexer driver to use for a host and optional explicit multiplexer name.
 *
 * @param {import("../types.mjs").Context} _context
 * @param {{ mux?: string, host: string }} _opts
 * @returns {Promise<import("../types.mjs").LaneDriver>}
 */
export async function selectDriver(_context, _opts) {
  throw new LaneError("error", "not implemented");
}
