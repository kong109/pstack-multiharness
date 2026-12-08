import { FAILSAFE_SCHEMA, loadAll } from "../vendor/js-yaml.mjs";
import { LaneError } from "./errors.mjs";

const SCALAR_SCHEMAS = new Map([
  ["default", undefined],
  ["text", FAILSAFE_SCHEMA],
]);

/**
 * @param {unknown} options
 */
function resolveSchema(options) {
  if (options === undefined) return undefined;
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new LaneError("error", "parseYaml options must be an object");
  }
  const opts = /** @type {Record<string, unknown>} */ (options);
  for (const key of Object.keys(opts)) {
    if (key !== "scalars") {
      throw new LaneError("error", `unknown parseYaml option: ${key}`);
    }
  }
  const mode = opts.scalars === undefined ? "default" : opts.scalars;
  if (typeof mode !== "string" || !SCALAR_SCHEMAS.has(mode)) {
    throw new LaneError("error", `invalid parseYaml scalars option: ${String(mode)}`);
  }
  return SCALAR_SCHEMAS.get(mode);
}

/**
 * Parse a single YAML document using the vendored js-yaml parser.
 * Empty or comment-only input returns `null`.
 * Pass `{ scalars: "text" }` to keep plain scalars as exact source strings.
 * Throws a `LaneError` of kind `"error"` on invalid options, parse failures, or multi-document input.
 *
 * @param {string} text
 * @param {{ scalars?: "default" | "text" }} [options]
 * @returns {unknown}
 */
export function parseYaml(text, options) {
  const schema = resolveSchema(options);
  try {
    const docs = schema ? loadAll(text, { schema }) : loadAll(text);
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
