import { LaneError } from "../errors.mjs";
import { assertDriver } from "./contract.mjs";

/**
 * @typedef {import("../types.mjs").Lane} Lane
 * @typedef {import("../types.mjs").LaneDriver} LaneDriver
 */

const DRIVER_MODULES = Object.freeze({
  rex: "./rex.mjs",
  tuios: "./tuios.mjs",
  herdr: "./herdr.mjs",
  tmux: "./tmux.mjs",
});

/**
 * Dynamically load and validate the driver for multiplexer `mux`.
 *
 * @param {Lane["mux"] | string} mux
 * @returns {Promise<LaneDriver>}
 */
export async function loadDriver(mux) {
  if (typeof mux !== "string" || !Object.hasOwn(DRIVER_MODULES, mux)) {
    throw new LaneError("error", `unknown multiplexer "${mux}"`);
  }
  const spec = DRIVER_MODULES[/** @type {keyof typeof DRIVER_MODULES} */ (mux)];
  const mod = await import(spec);
  if (typeof mod.createDriver !== "function") {
    throw new LaneError("error", `driver "${mux}" does not export createDriver()`);
  }
  const driver = mod.createDriver();
  assertDriver(driver);
  return driver;
}
