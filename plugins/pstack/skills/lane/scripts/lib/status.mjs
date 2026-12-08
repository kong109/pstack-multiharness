import { LaneError } from "./errors.mjs";

/**
 * Map a driver's agent observation and launch metadata to a lane status.
 *
 * @param {import("./types.mjs").AgentObservation} _seen
 * @param {import("./types.mjs").Lane["launch"]} _launch
 * @param {Date} _now
 * @returns {"working" | "waiting" | "done" | "stalled" | null}
 */
export function laneStatus(_seen, _launch, _now) {
  throw new LaneError("error", "not implemented");
}

/**
 * Wait for a single session to reach one of `opts.until` or terminate.
 *
 * @param {import("./types.mjs").LaneDriver} _driver
 * @param {string} _session
 * @param {{
 *   until: Array<"working" | "waiting" | "done">,
 *   fence: import("./types.mjs").SentTurn | null,
 *   mode: "send" | "wait",
 *   launch: import("./types.mjs").Lane["launch"],
 *   timeoutMs?: number,
 *   signal?: AbortSignal,
 * }} _opts
 * @returns {Promise<{ outcome: "reached", status: "working" | "waiting" | "done" } | { outcome: "timeout" | "gone" | "stalled" }>}
 */
export async function waitFor(_driver, _session, _opts) {
  throw new LaneError("error", "not implemented");
}

/**
 * Format an elapsed millisecond duration in `"coarse"` or `"precise"` style.
 *
 * @param {number} _ms
 * @param {"coarse" | "precise"} _style
 * @returns {string}
 */
export function formatElapsed(_ms, _style) {
  throw new LaneError("error", "not implemented");
}
