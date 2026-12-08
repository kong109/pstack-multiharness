import { LaneError } from "./errors.mjs";

/**
 * Start a multiplexer session for a lane from its resolved layout, agent launch, and brief.
 *
 * @param {import("./types.mjs").LaneDriver} _driver
 * @param {import("./types.mjs").Io} _io
 * @param {{
 *   host: string | null,
 *   name: string,
 *   cwd: string,
 *   worktree: string,
 *   launch: import("./types.mjs").AgentLaunch | null,
 *   agents: import("./types.mjs").Config["agents"],
 *   agentOpts: { resume?: boolean, fork?: { session: string } },
 *   brief: string | null,
 *   layout: import("./types.mjs").SessionLayout,
 *   runCommands: boolean,
 *   env?: Record<string, string>,
 *   focus: boolean,
 * }} _opts
 * @returns {Promise<{ session: string, launch: import("./types.mjs").Lane["launch"] }>}
 */
export async function startSession(_driver, _io, _opts) {
  throw new LaneError("error", "not implemented");
}

/**
 * Place a rendered brief file inside `opts.workingDir` and return the prompt sentence naming it.
 *
 * @param {import("./types.mjs").Io} _io
 * @param {{ workingDir: string, text: string, now: Date }} _opts
 * @returns {Promise<string>}
 */
export async function placeBrief(_io, _opts) {
  throw new LaneError("error", "not implemented");
}
