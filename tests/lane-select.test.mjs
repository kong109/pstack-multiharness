import { describe, expect, test } from "bun:test";
import { defaultContext } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { detectMux, selectDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/select.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { LaneError } from "../plugins/pstack/skills/lane/scripts/lib/errors.mjs";

const REX_ENV = { REX_BLOCK: "block:00000000-0000-0000-0000-000000000001" };
const TUIOS_ENV = { TUIOS_ENV: "1" };
const HERDR_ENV_FLAG = { HERDR_ENV: "1" };
const HERDR_PANE_ENV = { HERDR_PANE_ID: "w1:p1" };
const TMUX_ENV = { TMUX: "/tmp/tmux-1000/default,42,0", TMUX_PANE: "%0" };

/**
 * @param {() => unknown} fn
 * @returns {LaneError}
 */
function expectSyncLaneError(fn) {
  let caught;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(LaneError);
  const laneErr = /** @type {LaneError} */ (caught);
  expect(laneErr.kind).toBe("error");
  return laneErr;
}

/**
 * @param {Promise<unknown>} promise
 * @returns {Promise<LaneError>}
 */
async function expectAsyncLaneError(promise) {
  let caught;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(LaneError);
  const laneErr = /** @type {LaneError} */ (caught);
  expect(laneErr.kind).toBe("error");
  return laneErr;
}

/**
 * @param {{
 *   env?: Record<string, string>,
 *   availability?: Partial<Record<"rex" | "tuios" | "herdr" | "tmux", boolean | ((host: string | null) => boolean)>>,
 *   hosts?: Record<string, { os: "macos" | "linux" | "windows", projects: string, rex?: string, tuios?: string, herdr?: string }>,
 *   driverOverrides?: Partial<Record<"rex" | "tuios" | "herdr" | "tmux", () => Promise<import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").LaneDriver>>>,
 *   hostName?: import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Context["hostName"],
 * }} [opts]
 */
function makeContext(opts = {}) {
  const availability = opts.availability ?? {};
  /** @type {Array<{ mux: string, host: string | null }>} */
  const availableCalls = [];
  /** @type {Record<string, ReturnType<typeof createTestDriver>>} */
  const drivers = {};

  for (const id of /** @type {const} */ (["rex", "tuios", "herdr", "tmux"])) {
    const rule = availability[id];
    drivers[id] = createTestDriver({
      id,
      available: (host) => {
        availableCalls.push({ mux: id, host });
        if (typeof rule === "function") return rule(host);
        if (typeof rule === "boolean") return rule;
        return true;
      },
    });
  }

  /** @type {Partial<import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Context>} */
  const overrides = {
    env: opts.env ?? {},
    driverFor: async (mux) => {
      const override = opts.driverOverrides?.[mux];
      if (override) return override();
      return drivers[mux];
    },
  };

  if (opts.hosts !== undefined) {
    overrides.config = async () =>
      /** @type {any} */ ({
        hosts: opts.hosts,
      });
  }

  if (opts.hostName !== undefined) {
    overrides.hostName = opts.hostName;
  }

  return {
    context: defaultContext(overrides),
    drivers,
    availableCalls,
  };
}

describe("detectMux", () => {
  test("detects each supported multiplexer from its environment variables", () => {
    expect(detectMux(REX_ENV)).toBe("rex");
    expect(detectMux(TUIOS_ENV)).toBe("tuios");
    expect(detectMux(HERDR_ENV_FLAG)).toBe("herdr");
    expect(detectMux(HERDR_PANE_ENV)).toBe("herdr");
    expect(detectMux(TMUX_ENV)).toBe("tmux");
  });

  test("rejects empty and incomplete or negative multiplexer env states", () => {
    const negativeCases = [
      {},
      { TUIOS_ENV: "0" },
      { TUIOS_ENV: "true" },
      { TUIOS_ENV: " 1 " },
      { TMUX: "/tmp/tmux-1000/default,42,0" },
      { TMUX_PANE: "%0" },
      { TMUX: "   ", TMUX_PANE: "%0" },
      { TMUX: "/tmp/tmux-1000/default,42,0", TMUX_PANE: "  " },
      { REX_SESSION: "work" },
      { REX_BLOCK: "" },
      { REX_BLOCK: "   \t\n " },
      { HERDR_ENV: "  ", HERDR_PANE_ID: "" },
    ];

    for (const env of negativeCases) {
      const err = expectSyncLaneError(() => detectMux(env));
      expect(err.message).toContain("--mux");
      expect(err.message).toContain("rex");
      expect(err.message).toContain("tuios");
      expect(err.message).toContain("herdr");
      expect(err.message).toContain("tmux");
    }
  });

  test("prefers the inner multiplexer when nested inside Rex", () => {
    expect(detectMux({ ...REX_ENV, ...TUIOS_ENV })).toBe("tuios");
    expect(detectMux({ ...REX_ENV, ...HERDR_ENV_FLAG })).toBe("herdr");
    expect(detectMux({ ...REX_ENV, ...HERDR_PANE_ENV })).toBe("herdr");
    expect(detectMux({ ...REX_ENV, ...TMUX_ENV })).toBe("tmux");
  });

  test("refuses when multiple inner multiplexers are set and names only the inner ones", () => {
    const herdrTuios = expectSyncLaneError(() => detectMux({ ...HERDR_ENV_FLAG, ...TUIOS_ENV }));
    expect(herdrTuios.message).toContain("tuios");
    expect(herdrTuios.message).toContain("herdr");
    expect(herdrTuios.message).toContain("--mux");

    const herdrTmux = expectSyncLaneError(() => detectMux({ ...HERDR_PANE_ENV, ...TMUX_ENV }));
    expect(herdrTmux.message).toContain("herdr");
    expect(herdrTmux.message).toContain("tmux");
    expect(herdrTmux.message).toContain("--mux");

    const nestedAmbiguous = expectSyncLaneError(() =>
      detectMux({ ...REX_ENV, ...HERDR_ENV_FLAG, ...TUIOS_ENV }),
    );
    expect(nestedAmbiguous.message).toContain("tuios");
    expect(nestedAmbiguous.message).toContain("herdr");
    expect(nestedAmbiguous.message).not.toContain("rex");
    expect(nestedAmbiguous.message).toContain("--mux");
  });

  test("ignores process.env and reads only the passed env object", () => {
    const prev = process.env.REX_BLOCK;
    process.env.REX_BLOCK = REX_ENV.REX_BLOCK;
    try {
      const err = expectSyncLaneError(() => detectMux({}));
      expect(err.message).toContain("--mux");
    } finally {
      if (prev === undefined) delete process.env.REX_BLOCK;
      else process.env.REX_BLOCK = prev;
    }
  });
});

describe("selectDriver: explicit mux and boundary validation", () => {
  test("explicit mux overrides empty, detected, and ambiguous environments", async () => {
    const emptyCtx = makeContext({ env: {} });
    const fromEmpty = await selectDriver(emptyCtx.context, { mux: "rex", host: "local" });
    expect(fromEmpty).toBe(emptyCtx.drivers.rex);

    const detectedCtx = makeContext({ env: REX_ENV });
    const fromDetected = await selectDriver(detectedCtx.context, { mux: "herdr", host: "local" });
    expect(fromDetected).toBe(detectedCtx.drivers.herdr);

    const ambiguousCtx = makeContext({ env: { ...HERDR_ENV_FLAG, ...TUIOS_ENV, ...TMUX_ENV } });
    const fromAmbiguous = await selectDriver(ambiguousCtx.context, { mux: "tuios", host: "local" });
    expect(fromAmbiguous).toBe(ambiguousCtx.drivers.tuios);
  });

  test("null or undefined mux falls back to environment detection", async () => {
    const { context, drivers } = makeContext({ env: TUIOS_ENV });
    expect(await selectDriver(context, { host: "local" })).toBe(drivers.tuios);
    expect(await selectDriver(context, { mux: undefined, host: "local" })).toBe(drivers.tuios);
    expect(await selectDriver(context, { mux: null, host: "local" })).toBe(drivers.tuios);
  });

  test("unknown, empty, or prototype-named mux values refuse with valid multiplexer list", async () => {
    const { context } = makeContext({ env: REX_ENV });
    for (const badMux of ["", "zellij", "toString", "constructor"]) {
      const err = await expectAsyncLaneError(selectDriver(context, { mux: badMux, host: "local" }));
      expect(err.message).toContain("rex");
      expect(err.message).toContain("tuios");
      expect(err.message).toContain("herdr");
      expect(err.message).toContain("tmux");
    }
  });

  test("missing, empty, or whitespace-only host refuses with LaneError", async () => {
    const { context } = makeContext({ env: REX_ENV });
    for (const badHost of ["", "   ", /** @type {any} */ (undefined), /** @type {any} */ (null)]) {
      const err = await expectAsyncLaneError(selectDriver(context, { mux: "rex", host: badHost }));
      expect(err.message).toContain("host");
    }
  });

  test("selectDriver uses empty env when context.env is missing instead of reading process.env", async () => {
    const prev = process.env.REX_BLOCK;
    process.env.REX_BLOCK = REX_ENV.REX_BLOCK;
    try {
      const { context } = makeContext({ env: {} });
      const withoutEnv = /** @type {any} */ ({ ...context, env: undefined });
      const err = await expectAsyncLaneError(selectDriver(withoutEnv, { host: "local" }));
      expect(err.message).toContain("--mux");
    } finally {
      if (prev === undefined) delete process.env.REX_BLOCK;
      else process.env.REX_BLOCK = prev;
    }
  });
});

describe("selectDriver: local and remote host selection", () => {
  test("passes null to driver.available for local host and returns the driver from context.driverFor", async () => {
    const { context, drivers, availableCalls } = makeContext({ env: REX_ENV });
    const driver = await selectDriver(context, { host: "local" });
    expect(driver).toBe(drivers.rex);
    expect(availableCalls).toEqual([{ mux: "rex", host: null }]);
  });

  test("passes mapped remote host name from context.hostName to driver.available", async () => {
    const { context, drivers, availableCalls } = makeContext({
      env: HERDR_PANE_ENV,
      hosts: {
        "linux-host": {
          os: "linux",
          projects: "/srv/projects",
          herdr: "linux-herdr-node",
        },
      },
    });

    const driver = await selectDriver(context, { host: "linux-host" });
    expect(driver).toBe(drivers.herdr);
    expect(availableCalls).toEqual([{ mux: "herdr", host: "linux-herdr-node" }]);
  });

  test("propagates unknown remote host LaneError directly rather than claiming no server", async () => {
    const { context, availableCalls } = makeContext({
      env: REX_ENV,
      hosts: {
        "macos-host": {
          os: "macos",
          projects: "/srv/projects",
          rex: "macos-rex",
        },
      },
    });

    const err = await expectAsyncLaneError(selectDriver(context, { host: "windows-host" }));
    expect(err.message).toContain('unknown host "windows-host"');
    expect(err.message).not.toContain("no available server");
    expect(availableCalls).toEqual([]);
  });

  test("wraps non-LaneError failures from chosen hostName, driverFor, or available in LaneError", async () => {
    const hostErrCtx = makeContext({
      env: REX_ENV,
      hostName: async () => {
        throw new Error("config read failed");
      },
    });
    const hostErr = await expectAsyncLaneError(selectDriver(hostErrCtx.context, { host: "linux-host" }));
    expect(hostErr.message).toContain("config read failed");

    const driverErrCtx = makeContext({
      env: REX_ENV,
      driverOverrides: {
        rex: async () => {
          throw new Error("driver module broken");
        },
      },
    });
    const driverErr = await expectAsyncLaneError(selectDriver(driverErrCtx.context, { host: "local" }));
    expect(driverErr.message).toContain("driver module broken");

    const availErrCtx = makeContext({
      env: REX_ENV,
      availability: {
        rex: () => {
          throw new Error("socket timeout");
        },
      },
    });
    const availErr = await expectAsyncLaneError(selectDriver(availErrCtx.context, { host: "local" }));
    expect(availErr.message).toContain("socket timeout");
  });

  test("normalizes non-error LaneError kinds from hostName, driverFor, or available to kind error", async () => {
    const hostErrCtx = makeContext({
      env: REX_ENV,
      hostName: async () => {
        throw new LaneError("notFound", "host lookup failed");
      },
    });
    const hostErr = await expectAsyncLaneError(selectDriver(hostErrCtx.context, { host: "linux-host" }));
    expect(hostErr.message).toBe("host lookup failed");

    const driverErrCtx = makeContext({
      env: REX_ENV,
      driverOverrides: {
        rex: async () => {
          throw new LaneError("ambiguous", "driver conflict");
        },
      },
    });
    const driverErr = await expectAsyncLaneError(selectDriver(driverErrCtx.context, { host: "local" }));
    expect(driverErr.message).toBe("driver conflict");

    const availErrCtx = makeContext({
      env: REX_ENV,
      availability: {
        rex: () => {
          throw new LaneError("gone", "server closed");
        },
      },
    });
    const availErr = await expectAsyncLaneError(selectDriver(availErrCtx.context, { host: "local" }));
    expect(availErr.message).toBe("server closed");
  });
});

describe("selectDriver: unavailable chosen multiplexer and alternative probing", () => {
  test("local refusal lists available multiplexers in registry order and tolerates throwing alternatives", async () => {
    const { context } = makeContext({
      env: REX_ENV,
      availability: {
        rex: false,
        tuios: true,
        tmux: true,
      },
      driverOverrides: {
        herdr: async () => {
          throw new LaneError("error", "not implemented");
        },
      },
    });

    const err = await expectAsyncLaneError(selectDriver(context, { host: "local" }));
    expect(err.message).toContain("rex");
    expect(err.message).toContain("local");
    expect(err.message).toContain("tuios, tmux");
    expect(err.message).not.toContain("herdr");
  });

  test("local refusal states clearly when no multiplexer server is available", async () => {
    const { context } = makeContext({
      env: TUIOS_ENV,
      availability: {
        rex: false,
        tuios: false,
        herdr: false,
        tmux: false,
      },
    });

    const err = await expectAsyncLaneError(selectDriver(context, { host: "local" }));
    expect(err.message).toContain("tuios");
    expect(err.message).toContain("local");
    expect(err.message).toContain("no multiplexer server is available");
  });

  test("remote refusal when driver.available returns false excludes tmux and lists available remote multiplexers", async () => {
    const { context, availableCalls } = makeContext({
      env: REX_ENV,
      hosts: {
        "linux-host": {
          os: "linux",
          projects: "/srv/projects",
          rex: "linux-rex",
          tuios: "linux-tuios",
          herdr: "linux-herdr",
        },
      },
      availability: {
        rex: false,
        tuios: false,
        herdr: true,
        tmux: true,
      },
    });

    const err = await expectAsyncLaneError(selectDriver(context, { host: "linux-host" }));
    expect(err.message).toContain("rex");
    expect(err.message).toContain("linux-host");
    expect(err.message).toContain("herdr");
    expect(err.message).not.toContain("tmux");
    expect(err.message).not.toContain("tuios");
    expect(availableCalls.some((c) => c.mux === "tmux")).toBe(false);
  });

  test("remote refusal treats missing mux host mapping (defaultContext error) as unavailable and never calls available(null)", async () => {
    const { context, availableCalls } = makeContext({
      env: REX_ENV,
      hosts: {
        "macos-host": {
          os: "macos",
          projects: "/srv/projects",
          tuios: "macos-tuios",
          herdr: "macos-herdr",
        },
      },
      availability: {
        rex: true,
        tuios: true,
        herdr: true,
        tmux: true,
      },
    });

    const err = await expectAsyncLaneError(selectDriver(context, { host: "macos-host" }));
    expect(err.message).toContain("rex");
    expect(err.message).toContain("macos-host");
    expect(err.message).toContain("tuios, herdr");
    expect(err.message).not.toContain("tmux");
    expect(availableCalls.some((c) => c.host === null)).toBe(false);
    expect(availableCalls.some((c) => c.mux === "rex")).toBe(false);
  });

  test("remote refusal treats null or empty hostName return value as unavailable and never calls available(null)", async () => {
    const { context, availableCalls } = makeContext({
      env: REX_ENV,
      hostName: async (host, mux) => {
        if (host === "local") return null;
        if (mux === "rex") return null;
        if (mux === "tuios") return "";
        if (mux === "herdr") return "windows-herdr";
        return "windows-tmux";
      },
      availability: {
        rex: true,
        tuios: true,
        herdr: true,
        tmux: true,
      },
    });

    const err = await expectAsyncLaneError(selectDriver(context, { host: "windows-host" }));
    expect(err.message).toContain("rex");
    expect(err.message).toContain("windows-host");
    expect(err.message).toContain("herdr");
    expect(err.message).not.toContain("tuios");
    expect(err.message).not.toContain("tmux");
    expect(availableCalls).toEqual([{ mux: "herdr", host: "windows-herdr" }]);
  });

  test("remote refusal preserves registry order when probes resolve out of order", async () => {
    const slowRex = createTestDriver({
      id: "rex",
      available: () => true,
    });
    const origRexAvail = slowRex.available.bind(slowRex);
    slowRex.available = async (host) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return origRexAvail(host);
    };

    const { context } = makeContext({
      env: HERDR_ENV_FLAG,
      hosts: {
        "linux-host": {
          os: "linux",
          projects: "/srv/projects",
          rex: "linux-rex",
          tuios: "linux-tuios",
          herdr: "linux-herdr",
        },
      },
      availability: {
        herdr: false,
        tuios: true,
      },
      driverOverrides: {
        rex: async () => slowRex,
      },
    });

    const err = await expectAsyncLaneError(selectDriver(context, { host: "linux-host" }));
    expect(err.message).toContain("rex, tuios");
  });

  test("remote refusal states clearly when no remote multiplexer server is available", async () => {
    const { context } = makeContext({
      env: REX_ENV,
      hosts: {
        "linux-host": {
          os: "linux",
          projects: "/srv/projects",
          rex: "linux-rex",
        },
      },
      availability: {
        rex: false,
        tuios: false,
        herdr: false,
      },
    });

    const err = await expectAsyncLaneError(selectDriver(context, { host: "linux-host" }));
    expect(err.message).toContain("rex");
    expect(err.message).toContain("linux-host");
    expect(err.message).toContain("no multiplexer server is available");
  });
});

describe("selectDriver: tmux local-only rule", () => {
  test("allows tmux on local host", async () => {
    const { context, drivers } = makeContext({ env: TMUX_ENV });
    const driver = await selectDriver(context, { host: "local" });
    expect(driver).toBe(drivers.tmux);
  });

  test("refuses tmux on a remote host when detected, nested inside Rex, or explicit, listing available remote alternatives", async () => {
    const hosts = {
      "linux-host": {
        os: /** @type {const} */ ("linux"),
        projects: "/srv/projects",
        rex: "linux-rex",
        herdr: "linux-herdr",
      },
    };
    const availability = {
      rex: true,
      tuios: false,
      herdr: true,
      tmux: true,
    };

    const cases = [
      { env: TMUX_ENV, mux: undefined },
      { env: { ...REX_ENV, ...TMUX_ENV }, mux: undefined },
      { env: REX_ENV, mux: "tmux" },
    ];

    for (const c of cases) {
      const { context, availableCalls } = makeContext({ env: c.env, hosts, availability });
      const err = await expectAsyncLaneError(
        selectDriver(context, { mux: c.mux, host: "linux-host" }),
      );
      expect(err.message).toContain("tmux");
      expect(err.message).toContain("local");
      expect(err.message).toContain("linux-host");
      expect(err.message).toContain("rex, herdr");
      expect(availableCalls.some((call) => call.mux === "tmux")).toBe(false);
    }
  });

  test("allows explicit remote-capable mux override from inside tmux on a remote host", async () => {
    const { context, drivers, availableCalls } = makeContext({
      env: TMUX_ENV,
      hosts: {
        "linux-host": {
          os: "linux",
          projects: "/srv/projects",
          tuios: "linux-tuios",
        },
      },
    });

    const driver = await selectDriver(context, { mux: "tuios", host: "linux-host" });
    expect(driver).toBe(drivers.tuios);
    expect(availableCalls).toEqual([{ mux: "tuios", host: "linux-tuios" }]);
  });

  test("refuses tmux on an unknown remote host with the local-only reason instead of masking it", async () => {
    const { context } = makeContext({
      env: TMUX_ENV,
      hosts: {},
    });

    const err = await expectAsyncLaneError(selectDriver(context, { host: "windows-host" }));
    expect(err.message).toContain("tmux");
    expect(err.message).toContain("local");
    expect(err.message).toContain("windows-host");
    expect(err.message).not.toContain("unknown host");
  });
});
