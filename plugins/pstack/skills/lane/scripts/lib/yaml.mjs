import { loadAll } from "../vendor/js-yaml.mjs";
import { LaneError } from "./errors.mjs";

/**
 * Parse a single YAML document using the vendored js-yaml parser.
 * Empty or comment-only input returns `null`.
 * Throws a `LaneError` of kind `"error"` on parse failures or multi-document input.
 *
 * @param {string} text
 * @returns {unknown}
 */
export function parseYaml(text) {
  try {
    const docs = loadAll(text);
    if (docs.length === 0) return null;
    if (docs.length > 1) {
      throw new LaneError("error", `expected a single YAML document, got ${docs.length}`);
    }
    return docs[0];
  } catch (err) {
    if (err instanceof LaneError) throw err;
    throw new LaneError("error", err instanceof Error ? err.message : String(err));
  }
}
