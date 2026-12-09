import { LaneError } from "./errors.mjs";

/**
 * Load a brief from inline text, a file, or the user's editor; returns `null` when no flag is given.
 *
 * @param {{ text?: string, file?: string, editor?: boolean }} _opts
 * @returns {Promise<{ body: string, frontmatter: Record<string, unknown> | null } | null>}
 */
export async function loadBrief(_opts) {
  throw new LaneError("error", "not implemented");
}

/**
 * Render a brief template for a single lane with its substitution variables.
 *
 * @param {string} _body
 * @param {Record<string, string>} _vars
 * @returns {string}
 */
export function renderBrief(_body, _vars) {
  throw new LaneError("error", "not implemented");
}

/**
 * Flag-table entries for providing a brief, shared by `add` and `open`.
 *
 * @type {import("./types.mjs").Command["flags"]}
 */
export const briefFlags = [];
