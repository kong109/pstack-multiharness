/**
 * @typedef {import("./types.mjs").ErrorKind} ErrorKind
 */

/**
 * The exit code for each kind, and 70 for a command that is not built yet.
 * @type {Readonly<{
 *   error: 1,
 *   waiting: 3,
 *   ambiguous: 4,
 *   notFound: 5,
 *   stalled: 6,
 *   gone: 7,
 *   unknownStatus: 8,
 *   notImplemented: 70,
 *   timeout: 124,
 * }>}
 */
export const EXIT = Object.freeze({
  error: 1,
  waiting: 3,
  ambiguous: 4,
  notFound: 5,
  stalled: 6,
  gone: 7,
  unknownStatus: 8,
  notImplemented: 70,
  timeout: 124,
});

/**
 * The stable name printed for each agent error kind. Scripts match on it.
 * @type {Readonly<{
 *   waiting: "agent_waiting",
 *   ambiguous: "ambiguous_target",
 *   notFound: "agent_not_found",
 *   stalled: "send_stalled",
 *   gone: "agent_gone",
 *   unknownStatus: "agent_status_unknown",
 *   timeout: "timeout",
 * }>}
 */
export const NAME = Object.freeze({
  waiting: "agent_waiting",
  ambiguous: "ambiguous_target",
  notFound: "agent_not_found",
  stalled: "send_stalled",
  gone: "agent_gone",
  unknownStatus: "agent_status_unknown",
  timeout: "timeout",
});

/**
 * Error thrown by lane libraries and commands to refuse an operation.
 */
export class LaneError extends Error {
  /**
   * @param {ErrorKind} kind
   * @param {string} message
   */
  constructor(kind, message) {
    super(message);
    this.name = "LaneError";
    /** @type {ErrorKind} */
    this.kind = kind;
  }
}
