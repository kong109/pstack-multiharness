import { LaneError } from "../errors.mjs";

/**
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {import("../types.mjs").Lane} Lane
 * @typedef {import("../types.mjs").LaneDriver} LaneDriver
 * @typedef {Lane["mux"]} MuxId
 */

/**
 * @typedef {{
 *   readonly id: MuxId,
 *   readonly outermost: boolean,
 *   readonly localOnly: boolean,
 *   readonly detect: (env: Record<string, string | undefined>) => boolean,
 * }} MuxSpec
 */

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function nonEmpty(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/** @type {readonly MuxSpec[]} */
const MUX_SPECS = Object.freeze([
  Object.freeze({
    id: "rex",
    outermost: true,
    localOnly: false,
    detect: (env) => nonEmpty(env.REX_BLOCK),
  }),
  Object.freeze({
    id: "tuios",
    outermost: false,
    localOnly: false,
    detect: (env) => env.TUIOS_ENV === "1",
  }),
  Object.freeze({
    id: "herdr",
    outermost: false,
    localOnly: false,
    detect: (env) => nonEmpty(env.HERDR_ENV) || nonEmpty(env.HERDR_PANE_ID),
  }),
  Object.freeze({
    id: "tmux",
    outermost: false,
    localOnly: true,
    detect: (env) => nonEmpty(env.TMUX) && nonEmpty(env.TMUX_PANE),
  }),
]);

/** @type {readonly MuxId[]} */
const MUX_IDS = Object.freeze(MUX_SPECS.map((spec) => spec.id));

/** @type {ReadonlyMap<string, MuxSpec>} */
const SPEC_BY_ID = new Map(MUX_SPECS.map((spec) => [spec.id, spec]));

/**
 * @param {unknown} err
 * @param {string} prefix
 * @returns {LaneError}
 */
function toLaneError(err, prefix) {
  if (err instanceof LaneError) {
    return err.kind === "error" ? err : new LaneError("error", err.message);
  }
  const detail = err instanceof Error ? err.message : String(err);
  return new LaneError("error", `${prefix}: ${detail}`);
}

/**
 * @param {unknown} err
 * @param {MuxId} muxId
 * @returns {boolean}
 */
function isUnconfiguredMuxError(err, muxId) {
  return err instanceof LaneError && err.message.includes(`has no "${muxId}" name configured`);
}

/**
 * Detect the active multiplexer from an environment snapshot.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {MuxId}
 */
export function detectMux(env) {
  const source = env && typeof env === "object" ? env : {};
  const detected = MUX_SPECS.filter((spec) => spec.detect(source));
  const inner = detected.filter((spec) => !spec.outermost);
  const found = inner.length > 0 ? inner : detected;

  if (found.length === 1) {
    return found[0].id;
  }
  if (found.length > 1) {
    const names = found.map((spec) => spec.id);
    const flags = names.map((id) => `--mux ${id}`).join(" or ");
    throw new LaneError(
      "error",
      `multiple multiplexers detected in environment (${names.join(", ")}); pass ${flags}`,
    );
  }
  throw new LaneError(
    "error",
    `not running inside a supported multiplexer (${MUX_IDS.join(", ")}); pass --mux <name>`,
  );
}

/**
 * @param {Context} context
 * @param {string} host
 * @param {MuxId} muxId
 * @returns {Promise<{ configured: true, muxHost: string | null } | { configured: false, muxHost: null }>}
 */
async function resolveChosenHost(context, host, muxId) {
  let rawHost;
  try {
    rawHost = await context.hostName(host, muxId);
  } catch (err) {
    if (host !== "local" && isUnconfiguredMuxError(err, muxId)) {
      return { configured: false, muxHost: null };
    }
    throw toLaneError(err, `failed to resolve host "${host}" for "${muxId}"`);
  }

  if (host === "local") {
    return { configured: true, muxHost: rawHost === undefined ? null : rawHost };
  }
  if (!nonEmpty(rawHost)) {
    return { configured: false, muxHost: null };
  }
  return { configured: true, muxHost: rawHost };
}

/**
 * @param {Context} context
 * @param {string} host
 * @param {MuxId} excludeId
 * @returns {Promise<MuxId[]>}
 */
async function probeAlternatives(context, host, excludeId) {
  const candidates = MUX_SPECS.filter(
    (spec) => spec.id !== excludeId && (host === "local" || !spec.localOnly),
  );

  const results = await Promise.all(
    candidates.map(async (spec) => {
      try {
        const rawHost = await context.hostName(host, spec.id);
        let candidateHost;
        if (host === "local") {
          candidateHost = rawHost === undefined ? null : rawHost;
        } else {
          if (!nonEmpty(rawHost)) return null;
          candidateHost = rawHost;
        }
        const driver = await context.driverFor(spec.id);
        const ok = await driver.available(candidateHost);
        return ok ? spec.id : null;
      } catch {
        return null;
      }
    }),
  );

  /** @type {MuxId[]} */
  const available = [];
  for (const id of results) {
    if (id !== null) available.push(id);
  }
  return available;
}

/**
 * Select the multiplexer driver to use for a host and optional explicit multiplexer name.
 *
 * @param {Context} context
 * @param {{ mux?: string | null, host: string }} opts
 * @returns {Promise<LaneDriver>}
 */
export async function selectDriver(context, opts) {
  if (!context || typeof context !== "object") {
    throw new LaneError("error", "selectDriver requires a context");
  }
  if (!opts || typeof opts !== "object") {
    throw new LaneError("error", "selectDriver requires an options object with a host");
  }

  const { mux, host } = opts;
  if (!nonEmpty(host)) {
    throw new LaneError("error", "host must be a non-empty string");
  }

  /** @type {MuxSpec} */
  let chosen;
  if (mux !== undefined && mux !== null) {
    const spec = typeof mux === "string" ? SPEC_BY_ID.get(mux) : undefined;
    if (!spec) {
      throw new LaneError(
        "error",
        `unknown multiplexer "${String(mux)}"; valid multiplexers are ${MUX_IDS.join(", ")}`,
      );
    }
    chosen = spec;
  } else {
    const detectedId = detectMux(context.env ?? {});
    chosen = /** @type {MuxSpec} */ (SPEC_BY_ID.get(detectedId));
  }

  if (chosen.localOnly && host !== "local") {
    const alternatives = await probeAlternatives(context, host, chosen.id);
    const suffix =
      alternatives.length > 0
        ? `; available multiplexers on "${host}": ${alternatives.join(", ")}`
        : "";
    throw new LaneError(
      "error",
      `${chosen.id} hosts local lanes only and cannot open a lane on "${host}"${suffix}`,
    );
  }

  const resolved = await resolveChosenHost(context, host, chosen.id);
  if (resolved.configured) {
    /** @type {LaneDriver} */
    let driver;
    try {
      driver = await context.driverFor(chosen.id);
    } catch (err) {
      throw toLaneError(err, `failed to load "${chosen.id}" driver`);
    }

    let isAvailable;
    try {
      isAvailable = await driver.available(resolved.muxHost);
    } catch (err) {
      throw toLaneError(err, `failed to check "${chosen.id}" availability on "${host}"`);
    }

    if (isAvailable) {
      return driver;
    }
  }

  const alternatives = await probeAlternatives(context, host, chosen.id);
  if (alternatives.length > 0) {
    throw new LaneError(
      "error",
      `${chosen.id} has no available server on "${host}"; available multiplexers on "${host}": ${alternatives.join(", ")}`,
    );
  }
  throw new LaneError(
    "error",
    `${chosen.id} has no available server on "${host}"; no multiplexer server is available on "${host}"`,
  );
}
