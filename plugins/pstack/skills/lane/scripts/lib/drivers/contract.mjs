import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LaneError } from "../errors.mjs";

/**
 * @typedef {import("../types.mjs").AgentObservation} AgentObservation
 * @typedef {import("../types.mjs").DriverState} DriverState
 * @typedef {import("../types.mjs").LaneDriver} LaneDriver
 */

/**
 * All 19 methods every `LaneDriver` implementation must provide.
 */
export const DRIVER_METHODS = Object.freeze([
  "available",
  "exec",
  "put",
  "find",
  "epoch",
  "open",
  "send",
  "keys",
  "capture",
  "status",
  "watch",
  "alive",
  "reportsState",
  "rename",
  "focus",
  "close",
  "isCurrent",
  "split",
  "adopt",
]);

const VALID_DRIVER_IDS = new Set(["rex", "tuios", "herdr", "tmux"]);
const VALID_DRIVER_STATES = new Set(["idle", "working", "blocked", "done", "error", "unknown"]);

/**
 * Assert that `driver` satisfies the `LaneDriver` contract shape.
 * Throws a descriptive `LaneError("error", ...)` if `id` or any required method is invalid.
 *
 * @param {unknown} driver
 * @returns {asserts driver is LaneDriver}
 */
export function assertDriver(driver) {
  if (!driver || typeof driver !== "object") {
    throw new LaneError("error", "invalid LaneDriver: expected a non-null object");
  }
  const obj = /** @type {Record<string, unknown>} */ (driver);
  /** @type {string[]} */
  const problems = [];

  if (typeof obj.id !== "string" || !VALID_DRIVER_IDS.has(obj.id)) {
    problems.push(`id must be one of ${[...VALID_DRIVER_IDS].join(", ")} (got ${String(obj.id)})`);
  }

  for (const method of DRIVER_METHODS) {
    if (typeof obj[method] !== "function") {
      problems.push(`missing method "${method}"`);
    }
  }

  if (problems.length > 0) {
    throw new LaneError("error", `invalid LaneDriver: ${problems.join("; ")}`);
  }
}

/**
 * @param {() => Promise<boolean>} predicate
 * @param {number} [timeoutMs]
 * @returns {Promise<boolean>}
 */
async function waitUntil(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return predicate();
}

/**
 * @param {LaneDriver} driver
 * @param {string} ref
 * @param {number} [timeoutMs]
 * @returns {Promise<AgentObservation | null>}
 */
async function waitForStatus(driver, ref, timeoutMs = 3000) {
  /** @type {AgentObservation | null} */
  let latest = null;
  await waitUntil(async () => {
    latest = await driver.status(ref);
    return latest !== null;
  }, timeoutMs);
  return latest;
}

/**
 * Join path segments onto a host path root, preserving Windows separators when present.
 * @param {string} root
 * @param {...string} parts
 * @returns {string}
 */
function joinHostPath(root, ...parts) {
  const sep = root.includes("\\") && !root.includes("/") ? "\\" : "/";
  const trimmedRoot = root.replace(/[\\/]+$/, "");
  const cleanParts = parts.map((p) => p.replace(/^[\\/]+|[\\/]+$/g, "")).filter(Boolean);
  if (cleanParts.length === 0) return trimmedRoot || sep;
  return `${trimmedRoot}${sep}${cleanParts.join(sep)}`;
}

/**
 * Format a `node -e` command line, quoting `nodeBin` when it contains spaces or shell metacharacters.
 * @param {string} nodeBin
 * @param {string} jsCode
 * @param {"macos" | "linux" | "windows" | undefined} hostOs
 * @returns {string}
 */
function formatNodeRun(nodeBin, jsCode, hostOs) {
  if (/[\s"'`$&|;<>()\\]/.test(nodeBin)) {
    const escaped = nodeBin.replaceAll('"', '\\"');
    if (hostOs === "windows" || /^[A-Za-z]:[\\/]/.test(nodeBin)) {
      return `& "${escaped}" -e "${jsCode}"`;
    }
    return `"${escaped}" -e "${jsCode}"`;
  }
  return `${nodeBin} -e "${jsCode}"`;
}

/**
 * Build a `run` command that writes and prints `markerText` by concatenating two halves at runtime
 * so the literal marker never appears in the typed command text.
 * @param {string} nodeBin
 * @param {string} markerPath
 * @param {string} markerText
 * @param {"macos" | "linux" | "windows" | undefined} hostOs
 * @returns {string}
 */
function markerRun(nodeBin, markerPath, markerText, hostOs) {
  const mid = Math.max(1, Math.floor(markerText.length / 2));
  const h1 = markerText.slice(0, mid).replaceAll("\\", "\\\\").replaceAll("'", "\\'");
  const h2 = markerText.slice(mid).replaceAll("\\", "\\\\").replaceAll("'", "\\'");
  const normPath = markerPath.replaceAll("\\", "/").replaceAll("'", "\\'");
  const js = `require('node:fs').writeFileSync('${normPath}','${h1}'+'${h2}');console.log('${h1}'+'${h2}');setTimeout(()=>{},60000)`;
  return formatNodeRun(nodeBin, js, hostOs);
}

/**
 * @param {AgentObservation | null} obs
 */
function assertObservation(obs) {
  assert.ok(obs !== null && typeof obs === "object", "expected non-null AgentObservation");
  assert.ok(VALID_DRIVER_STATES.has(obs.state), `unexpected observation state: ${String(obs.state)}`);
  assert.equal(typeof obs.now, "string", "observation.now must be an ISO string");
  assert.ok(!Number.isNaN(Date.parse(obs.now)), `observation.now must be valid ISO time: ${obs.now}`);
  if (obs.changedAt !== null) {
    assert.equal(typeof obs.changedAt, "string", "observation.changedAt must be string or null");
    assert.ok(!Number.isNaN(Date.parse(obs.changedAt)), `invalid changedAt: ${obs.changedAt}`);
  }
  if (obs.activeAt !== null) {
    assert.equal(typeof obs.activeAt, "string", "observation.activeAt must be string or null");
    assert.ok(!Number.isNaN(Date.parse(obs.activeAt)), `invalid activeAt: ${obs.activeAt}`);
  }
}

/**
 * Runtime-agnostic conformance suite covering every `LaneDriver` method and edge case.
 *
 * @param {() => LaneDriver | Promise<LaneDriver>} makeDriver
 * @param {{
 *   host?: string | null,
 *   hostOs?: "macos" | "linux" | "windows",
 *   unreachableHost?: string,
 *   unreachableSession?: string | ((driver: LaneDriver) => string | Promise<string>),
 *   cwd?: string,
 *   nodeBin?: string,
 *   stayAliveRun?: string,
 *   exitRun?: string,
 *   agentKind?: string,
 *   readHostFile?: (driver: LaneDriver, host: string | null, hostPath: string) => Promise<string>,
 *   verifyKeys?: (driver: LaneDriver, session: string) => Promise<void>,
 *   triggerShellExit?: (driver: LaneDriver, session: string) => Promise<void>,
 *   triggerArgvExit?: (driver: LaneDriver, session: string) => Promise<void>,
 *   triggerState?: (driver: LaneDriver, session: string, state: DriverState) => Promise<void>,
 *   scriptedAdoptId?: string,
 *   scriptedAdoptRef?: string,
 * }} [options]
 * @returns {Promise<{ passed: number, failed: number, skipped: string[], results: Array<{ name: string, passed: boolean, error?: string }> }>}
 */
export async function conformance(makeDriver, options = {}) {
  const host = options.host ?? null;
  const hostOs = options.hostOs;
  const unreachableHost = options.unreachableHost ?? "unreachable-conformance-host";
  const nodeBin = options.nodeBin ?? "node";
  const stayAliveRun = options.stayAliveRun ?? formatNodeRun(nodeBin, "setTimeout(() => {}, 60000)", hostOs);
  const exitRun = options.exitRun ?? "echo done";
  const agentKind = options.agentKind ?? "claude";
  const localTempRoot = await mkdtemp(join(tmpdir(), "lane-conf-local-"));
  let hostTempRoot = localTempRoot;
  let createdHostTemp = false;
  let seq = 0;
  const uniqueName = (prefix) => `lane-conf-${prefix}-${process.pid}-${++seq}`;

  /** @type {Array<{ name: string, passed: boolean, error?: string }>} */
  const results = [];
  /** @type {string[]} */
  const skipped = [];

  /**
   * @param {LaneDriver} driver
   * @param {string | null} targetHost
   * @param {string} hostPath
   * @returns {Promise<string>}
   */
  async function readHostFile(driver, targetHost, hostPath) {
    if (typeof options.readHostFile === "function") {
      return options.readHostFile(driver, targetHost, hostPath);
    }
    const res = await driver.exec(
      targetHost,
      [
        nodeBin,
        "-e",
        'process.stdout.write(require("node:fs").readFileSync(process.argv[1],"utf8"))',
        "--",
        hostPath,
      ],
      {},
    );
    assert.equal(res.code, 0, `readHostFile failed (${res.code}): ${res.stderr}`);
    return res.stdout;
  }

  /**
   * Verify that every pane marker file created by `markerRun` exists on `targetHost` with its expected text.
   *
   * @param {LaneDriver} driver
   * @param {string | null} targetHost
   * @param {string} returnedMarkerPath
   * @param {string} returnedMarkerText
   * @param {Array<{ path: string, text: string }>} allMarkers
   */
  async function verifyOpenMarkers(driver, targetHost, returnedMarkerPath, returnedMarkerText, allMarkers) {
    /**
     * @param {string} hostPath
     * @param {string} expected
     * @returns {Promise<boolean>}
     */
    async function hasHostFile(hostPath, expected) {
      try {
        return (await readHostFile(driver, targetHost, hostPath)) === expected;
      } catch {
        return false;
      }
    }

    if (targetHost !== null) {
      let returnedPresent = await hasHostFile(returnedMarkerPath, returnedMarkerText);
      if (!returnedPresent) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        returnedPresent = await hasHostFile(returnedMarkerPath, returnedMarkerText);
      }
      if (!returnedPresent) {
        return;
      }
    }

    /** @type {Set<string>} */
    const verified = new Set();
    await waitUntil(async () => {
      for (const marker of allMarkers) {
        if (verified.has(marker.path)) continue;
        if (await hasHostFile(marker.path, marker.text)) {
          verified.add(marker.path);
        }
      }
      return verified.size === allMarkers.length;
    }, 3000);

    for (const marker of allMarkers) {
      assert.equal(
        verified.has(marker.path),
        true,
        `expected pane marker "${marker.text}" at "${marker.path}" to exist`,
      );
    }
  }

  /**
   * @param {string} name
   * @param {(driver: any, track: (ref: string) => string) => Promise<void>} fn
   */
  async function runCase(name, fn) {
    const driver = await makeDriver();
    /** @type {string[]} */
    const opened = [];
    const track = (ref) => {
      opened.push(ref);
      return ref;
    };

    try {
      await fn(driver, track);
      results.push({ name, passed: true });
    } catch (err) {
      results.push({
        name,
        passed: false,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      for (const ref of opened.reverse()) {
        try {
          await driver.close(ref);
        } catch {}
      }
    }
  }

  try {
    if (host !== null) {
      const setupDriver = await makeDriver();
      const mkRes = await setupDriver.exec(
        host,
        [
          nodeBin,
          "-e",
          'const fs=require("node:fs"),os=require("node:os"),path=require("node:path");process.stdout.write(fs.mkdtempSync(path.join(os.tmpdir(),"lane-conf-host-")))',
        ],
        {},
      );
      assert.equal(mkRes.code, 0, `failed to create host temp directory: ${mkRes.stderr}`);
      hostTempRoot = mkRes.stdout.trim();
      assert.ok(hostTempRoot.length > 0, "host temp directory path must not be empty");
      createdHostTemp = true;
    }

    const workCwd = options.cwd ?? hostTempRoot;

    await runCase("assertDriver shape", async (driver) => {
      assertDriver(driver);
    });

    await runCase("available returns boolean true", async (driver) => {
      const ok = await driver.available(host);
      assert.equal(typeof ok, "boolean");
      assert.equal(ok, true);
    });

    await runCase("exec runs argv with stdout, stderr, cwd, env, and exit code", async (driver) => {
      const res = await driver.exec(
        host,
        [
          nodeBin,
          "-e",
          'process.stdout.write(JSON.stringify({cwd:process.cwd(),val:process.env.LANE_CONF_VAR}));process.stderr.write("err-line");',
        ],
        { cwd: workCwd, env: { LANE_CONF_VAR: "ok-42" } },
      );
      assert.equal(res.code, 0);
      assert.equal(res.stderr, "err-line");
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.val, "ok-42");
      const expectedLeaf = workCwd.replace(/[\\/]+$/, "").split(/[\\/]/).pop();
      assert.ok(parsed.cwd.endsWith(expectedLeaf));

      const failRes = await driver.exec(
        host,
        [nodeBin, "-e", "process.exit(7)"],
        { cwd: workCwd },
      );
      assert.equal(failRes.code, 7);
    });

    await runCase("put creates a file and replaces it atomically", async (driver) => {
      const src = join(localTempRoot, "put-src.txt");
      const hostDst = joinHostPath(hostTempRoot, "put-nested", "put-dst.txt");
      await writeFile(src, "first-version\n", "utf8");
      await driver.put(host, src, hostDst);
      assert.equal(await readHostFile(driver, host, hostDst), "first-version\n");

      await writeFile(src, "second-version\n", "utf8");
      await driver.put(host, src, hostDst);
      assert.equal(await readHostFile(driver, host, hostDst), "second-version\n");
    });

    await runCase("open selects first agent:true pane and falls back to windows[0].panes[0]", async (driver, track) => {
      const mA0 = { path: joinHostPath(hostTempRoot, `${uniqueName("m")}.txt`), text: "PANE_ZERO_MARKER" };
      const mA1 = { path: joinHostPath(hostTempRoot, `${uniqueName("m")}.txt`), text: "PANE_ONE_AGENT_MARKER" };
      const refAgent = track(
        await driver.open(host, {
          name: uniqueName("agent-pick"),
          cwd: workCwd,
          mode: "window",
          focus: false,
          windows: [
            {
              panes: [
                { run: markerRun(nodeBin, mA0.path, mA0.text, hostOs) },
                {
                  run: markerRun(nodeBin, mA1.path, mA1.text, hostOs),
                  agent: true,
                  split: "horizontal",
                },
              ],
            },
          ],
        }),
      );
      assert.equal(typeof refAgent, "string");
      assert.ok(refAgent.length > 0);
      assert.equal(await driver.alive(refAgent), true);
      const agentCaptured = await waitUntil(async () =>
        (await driver.capture(refAgent, {})).includes("PANE_ONE_AGENT_MARKER"),
      );
      assert.equal(agentCaptured, true, "expected agent:true pane ref to capture PANE_ONE_AGENT_MARKER");
      const agentOut = await driver.capture(refAgent, {});
      assert.ok(!agentOut.includes("PANE_ZERO_MARKER"), "expected agent:true pane ref not to capture pane 0");
      await verifyOpenMarkers(driver, host, mA1.path, mA1.text, [mA0, mA1]);

      const mB0 = { path: joinHostPath(hostTempRoot, `${uniqueName("m")}.txt`), text: "FIRST_AGENT_MARKER" };
      const mB1 = { path: joinHostPath(hostTempRoot, `${uniqueName("m")}.txt`), text: "SECOND_AGENT_MARKER" };
      const refFirstAgent = track(
        await driver.open(host, {
          name: uniqueName("first-agent-pick"),
          cwd: workCwd,
          mode: "window",
          focus: false,
          windows: [
            {
              panes: [
                {
                  run: markerRun(nodeBin, mB0.path, mB0.text, hostOs),
                  agent: true,
                },
                {
                  run: markerRun(nodeBin, mB1.path, mB1.text, hostOs),
                  agent: true,
                  split: "horizontal",
                },
              ],
            },
          ],
        }),
      );
      assert.equal(typeof refFirstAgent, "string");
      assert.ok(refFirstAgent.length > 0);
      assert.equal(await driver.alive(refFirstAgent), true);
      const firstAgentCaptured = await waitUntil(async () =>
        (await driver.capture(refFirstAgent, {})).includes("FIRST_AGENT_MARKER"),
      );
      assert.equal(firstAgentCaptured, true, "expected first agent:true pane ref to capture FIRST_AGENT_MARKER");
      const firstAgentOut = await driver.capture(refFirstAgent, {});
      assert.ok(
        !firstAgentOut.includes("SECOND_AGENT_MARKER"),
        "expected first agent:true pane ref not to capture second agent:true pane",
      );
      await verifyOpenMarkers(driver, host, mB0.path, mB0.text, [mB0, mB1]);

      const mC0 = { path: joinHostPath(hostTempRoot, `${uniqueName("m")}.txt`), text: "FALLBACK_ZERO_MARKER" };
      const mC1 = { path: joinHostPath(hostTempRoot, `${uniqueName("m")}.txt`), text: "FALLBACK_ONE_MARKER" };
      const refFallback = track(
        await driver.open(host, {
          name: uniqueName("fallback-pick"),
          cwd: workCwd,
          mode: "window",
          focus: false,
          windows: [
            {
              panes: [
                { run: markerRun(nodeBin, mC0.path, mC0.text, hostOs) },
                {
                  run: markerRun(nodeBin, mC1.path, mC1.text, hostOs),
                  split: "vertical",
                },
              ],
            },
          ],
        }),
      );
      assert.equal(typeof refFallback, "string");
      assert.ok(refFallback.length > 0);
      assert.equal(await driver.alive(refFallback), true);
      const fallbackCaptured = await waitUntil(async () =>
        (await driver.capture(refFallback, {})).includes("FALLBACK_ZERO_MARKER"),
      );
      assert.equal(fallbackCaptured, true, "expected fallback pane ref to capture FALLBACK_ZERO_MARKER");
      const fallbackOut = await driver.capture(refFallback, {});
      assert.ok(!fallbackOut.includes("FALLBACK_ONE_MARKER"), "expected fallback pane ref not to capture pane 1");
      await verifyOpenMarkers(driver, host, mC0.path, mC0.text, [mC0, mC1]);
    });

    await runCase("open with run pane keeps shell alive while status becomes null on exit", async (driver, track) => {
      const ref = track(
        await driver.open(host, {
          name: uniqueName("run-pane"),
          cwd: workCwd,
          mode: "window",
          focus: false,
          windows: [{ panes: [{ run: exitRun, agent: true }] }],
        }),
      );
      assert.equal(await driver.alive(ref), true);
      if (options.triggerShellExit) {
        await options.triggerShellExit(driver, ref);
      } else if (typeof driver.exitProgram === "function") {
        driver.exitProgram(ref);
      }
      const exited = await waitUntil(async () => (await driver.status(ref)) === null);
      assert.equal(exited, true, "expected status to become null after run program exits");
      assert.equal(await driver.alive(ref), true, "expected shell pane to stay alive after run exits");
    });

    await runCase("open with argv pane closes when program exits", async (driver, track) => {
      const ref = track(
        await driver.open(host, {
          name: uniqueName("argv-pane"),
          cwd: workCwd,
          mode: "window",
          focus: false,
          windows: [
            {
              panes: [{ argv: [nodeBin, "-e", "process.exit(0)"], agent: true }],
            },
          ],
        }),
      );
      if (options.triggerArgvExit) {
        await options.triggerArgvExit(driver, ref);
      } else if (typeof driver.exitProgram === "function") {
        driver.exitProgram(ref);
      }
      const closed = await waitUntil(async () => !(await driver.alive(ref)));
      assert.equal(closed, true, "expected argv pane to close on exit");
      assert.equal(await driver.status(ref), null);
    });

    await runCase("open two windows in session mode returns agent pane ref and close closes all", async (driver, track) => {
      const name = uniqueName("multi-win");
      const mW0P0 = { path: joinHostPath(hostTempRoot, `${uniqueName("m")}.txt`), text: "WIN_ZERO_P0_MARKER" };
      const mW0P1 = { path: joinHostPath(hostTempRoot, `${uniqueName("m")}.txt`), text: "WIN_ZERO_P1_MARKER" };
      const mW1P0 = { path: joinHostPath(hostTempRoot, `${uniqueName("m")}.txt`), text: "WIN_ONE_AGENT_MARKER" };
      const ref = track(
        await driver.open(host, {
          name,
          cwd: workCwd,
          mode: "session",
          focus: false,
          windows: [
            {
              name: "shell",
              panes: [
                { run: markerRun(nodeBin, mW0P0.path, mW0P0.text, hostOs) },
                { run: markerRun(nodeBin, mW0P1.path, mW0P1.text, hostOs), split: "horizontal" },
              ],
            },
            {
              name: "agent",
              panes: [
                {
                  run: markerRun(nodeBin, mW1P0.path, mW1P0.text, hostOs),
                  agent: true,
                },
              ],
            },
          ],
        }),
      );
      assert.equal(await driver.alive(ref), true);
      const winCaptured = await waitUntil(async () =>
        (await driver.capture(ref, {})).includes("WIN_ONE_AGENT_MARKER"),
      );
      assert.equal(winCaptured, true, "expected session ref to capture WIN_ONE_AGENT_MARKER");
      const winOut = await driver.capture(ref, {});
      assert.ok(!winOut.includes("WIN_ZERO_P0_MARKER"), "expected session ref not to capture window 0 pane 0");
      assert.ok(!winOut.includes("WIN_ZERO_P1_MARKER"), "expected session ref not to capture window 0 pane 1");
      await verifyOpenMarkers(driver, host, mW1P0.path, mW1P0.text, [mW0P0, mW0P1, mW1P0]);

      await driver.close(ref);
      assert.equal(await driver.alive(ref), false);
      assert.equal(await driver.find(host, name), null);
    });

    await runCase("find returns ref by full name and null for unknown name", async (driver, track) => {
      const name = uniqueName("findable");
      const ref = track(
        await driver.open(host, {
          name,
          cwd: workCwd,
          mode: "window",
          focus: false,
          windows: [{ panes: [{ run: stayAliveRun, agent: true }] }],
        }),
      );
      const found = await driver.find(host, name);
      assert.equal(found, ref);
      assert.equal(await driver.find(host, name.slice(0, -2)), null);
      assert.equal(await driver.find(host, uniqueName("missing")), null);
    });

    await runCase("epoch returns consistent string twice or null", async (driver) => {
      const first = await driver.epoch(host);
      const second = await driver.epoch(host);
      assert.ok(first === null || (typeof first === "string" && first.length > 0));
      assert.equal(second, first);
    });

    await runCase("status handles gone, exited to shell, unreported agent, and unreachable host", async (driver, track) => {
      assert.equal(await driver.status("lane-nonexistent-session-ref"), null);
      const goneRef = track(
        await driver.open(host, {
          name: uniqueName("status-gone"),
          cwd: workCwd,
          mode: "window",
          focus: false,
          windows: [{ panes: [{ run: stayAliveRun, agent: true }] }],
        }),
      );
      await driver.close(goneRef);
      assert.equal(await driver.status(goneRef), null);

      const liveRef = track(
        await driver.open(host, {
          name: uniqueName("status-unreported"),
          cwd: workCwd,
          mode: "window",
          focus: false,
          windows: [{ panes: [{ run: stayAliveRun, agent: true }] }],
        }),
      );
      const unreported = await waitForStatus(driver, liveRef);
      assertObservation(unreported);
      assert.equal(unreported.changedAt, null);

      const exitedRef = track(
        await driver.open(host, {
          name: uniqueName("status-exited"),
          cwd: workCwd,
          mode: "window",
          focus: false,
          windows: [{ panes: [{ run: exitRun, agent: true }] }],
        }),
      );
      if (options.triggerShellExit) {
        await options.triggerShellExit(driver, exitedRef);
      } else if (typeof driver.exitProgram === "function") {
        driver.exitProgram(exitedRef);
      }
      const afterExit = await waitUntil(async () => (await driver.status(exitedRef)) === null);
      assert.equal(afterExit, true, "expected status to be null when exited to shell");

      if (options.unreachableSession !== undefined) {
        const ref =
          typeof options.unreachableSession === "function"
            ? await options.unreachableSession(driver)
            : options.unreachableSession;
        await assert.rejects(() => driver.status(ref));
      } else if (typeof driver.setUnreachable === "function") {
        const remoteRef = track(
          await driver.open(unreachableHost, {
            name: uniqueName("status-unreachable"),
            cwd: workCwd,
            mode: "window",
            focus: false,
            windows: [{ panes: [{ run: stayAliveRun, agent: true }] }],
          }),
        );
        driver.setUnreachable(unreachableHost, true);
        try {
          await assert.rejects(() => driver.status(remoteRef));
        } finally {
          driver.setUnreachable(unreachableHost, false);
        }
      } else {
        skipped.push("status: unreachable host (pass options.unreachableSession to verify)");
      }
    });

    await runCase("status changedAt stays stable across repeat reads and send", async (driver, track) => {
      const ref = track(
        await driver.open(host, {
          name: uniqueName("status-stable"),
          cwd: workCwd,
          mode: "window",
          focus: false,
          windows: [{ panes: [{ run: stayAliveRun, agent: true }] }],
        }),
      );
      const ready = await waitForStatus(driver, ref);
      assert.notEqual(ready, null, "expected non-null status after opening stayAliveRun");
      const reports = driver.reportsState(agentKind);
      if (reports) {
        if (options.triggerState) {
          await options.triggerState(driver, ref, "working");
        } else if (typeof driver.setStatus === "function") {
          driver.setStatus(ref, { state: "working", changedAt: "2026-01-01T00:00:00.000Z" });
        }
        /** @type {AgentObservation | null} */
        let obs1 = null;
        await waitUntil(async () => {
          obs1 = await driver.status(ref);
          return obs1 !== null && obs1.changedAt !== null;
        }, 3000);
        assertObservation(obs1);
        assert.notEqual(obs1.changedAt, null);

        const obs2 = await driver.status(ref);
        assertObservation(obs2);
        assert.equal(obs2.changedAt, obs1.changedAt);

        await driver.send(ref, "typed without changing state", { submit: false, paste: false });
        const obs3 = await driver.status(ref);
        assertObservation(obs3);
        assert.equal(obs3.changedAt, obs1.changedAt);
      } else {
        const obs1 = await waitForStatus(driver, ref);
        assertObservation(obs1);
        assert.equal(obs1.state, "unknown");
        assert.equal(obs1.changedAt, null);

        const obs2 = await driver.status(ref);
        assertObservation(obs2);
        assert.equal(obs2.changedAt, null);

        await driver.send(ref, "typed without changing state", { submit: false, paste: false });
        const obs3 = await driver.status(ref);
        assertObservation(obs3);
        assert.equal(obs3.changedAt, null);
      }
    });

    await runCase("send (typed and pasted) and capture with lines", async (driver, track) => {
      const ref = track(
        await driver.open(host, {
          name: uniqueName("send-capture"),
          cwd: workCwd,
          mode: "window",
          focus: false,
          windows: [{ panes: [{ run: stayAliveRun, agent: true }] }],
        }),
      );
      await driver.send(ref, "line-one", { submit: true, paste: false });
      await driver.send(ref, "line-two\nline-three", { submit: true, paste: true });
      const full = await driver.capture(ref, {});
      assert.equal(typeof full, "string");
      assert.ok(full.includes("line-one"));
      assert.ok(full.includes("line-three"));

      const tail = await driver.capture(ref, { lines: 2 });
      assert.equal(typeof tail, "string");
      const tailLines = tail.split("\n").filter((l) => l.length > 0);
      assert.ok(tailLines.length <= 2);
    });

    await runCase("keys delivers C-c", async (driver, track) => {
      const ref = track(
        await driver.open(host, {
          name: uniqueName("keys"),
          cwd: workCwd,
          mode: "window",
          focus: false,
          windows: [{ panes: [{ run: stayAliveRun, agent: true }] }],
        }),
      );
      const beforeKeys = await waitForStatus(driver, ref);
      assert.notEqual(beforeKeys, null, "expected non-null status before sending C-c");
      await driver.keys(ref, ["C-c"]);
      if (typeof options.verifyKeys === "function") {
        await options.verifyKeys(driver, ref);
      } else {
        const interrupted = await waitUntil(async () => (await driver.status(ref)) === null);
        assert.equal(interrupted, true, "expected status to become null after C-c");
        assert.equal(await driver.alive(ref), true, "expected shell pane to stay alive after C-c");
      }
    });

    await runCase("watch emits observations, emits null on close, and stops on abort", async (driver, track) => {
      const ref1 = track(
        await driver.open(host, {
          name: uniqueName("watch-close"),
          cwd: workCwd,
          mode: "window",
          focus: false,
          windows: [{ panes: [{ run: stayAliveRun, agent: true }] }],
        }),
      );
      const beforeWatch1 = await waitForStatus(driver, ref1);
      assert.notEqual(beforeWatch1, null, "expected non-null status before starting watch");
      /** @type {Array<AgentObservation | null>} */
      const seen = [];
      const ac1 = new AbortController();
      const watching = driver.watch(ref1, (obs) => seen.push(obs), ac1.signal);
      const reports = driver.reportsState(agentKind);

      if (reports) {
        if (options.triggerState) {
          await options.triggerState(driver, ref1, "working");
        } else if (typeof driver.setStatus === "function") {
          driver.setStatus(ref1, { state: "working" });
        }
        await waitUntil(async () => seen.some((obs) => obs !== null && obs.state === "working"), 3000);
      }
      await driver.close(ref1);
      await watching;

      if (reports) {
        assert.ok(seen.some((obs) => obs !== null && obs.state === "working"));
      }
      assert.equal(seen[seen.length - 1], null);

      const ref2 = track(
        await driver.open(host, {
          name: uniqueName("watch-abort"),
          cwd: workCwd,
          mode: "window",
          focus: false,
          windows: [{ panes: [{ run: stayAliveRun, agent: true }] }],
        }),
      );
      const beforeWatch2 = await waitForStatus(driver, ref2);
      assert.notEqual(beforeWatch2, null, "expected non-null status before starting abort watch");
      const ac2 = new AbortController();
      const abortWatch = driver.watch(ref2, () => {}, ac2.signal);
      ac2.abort();
      await abortWatch;
    });

    await runCase("alive is true while open and false after close", async (driver, track) => {
      const ref = track(
        await driver.open(host, {
          name: uniqueName("alive"),
          cwd: workCwd,
          mode: "window",
          focus: false,
          windows: [{ panes: [{ run: stayAliveRun, agent: true }] }],
        }),
      );
      const otherName = uniqueName("alive-other");
      const otherRef = track(
        await driver.open(host, {
          name: otherName,
          cwd: workCwd,
          mode: "window",
          focus: false,
          windows: [{ panes: [{ run: stayAliveRun, agent: true }] }],
        }),
      );
      assert.equal(await driver.alive(ref), true);
      assert.equal(await driver.alive(otherRef), true);
      await driver.close(ref);
      assert.equal(await driver.alive(ref), false);
      assert.equal(await driver.alive(otherRef), true);
      assert.equal(await driver.find(host, otherName), otherRef);
    });

    await runCase("reportsState returns boolean", async (driver) => {
      assert.equal(typeof driver.reportsState("claude"), "boolean");
      assert.equal(typeof driver.reportsState("unknown-cli"), "boolean");
    });

    await runCase("rename updates name discoverable by find", async (driver, track) => {
      const oldName = uniqueName("old");
      const newName = uniqueName("new");
      const ref = track(
        await driver.open(host, {
          name: oldName,
          cwd: workCwd,
          mode: "window",
          focus: false,
          windows: [{ panes: [{ run: stayAliveRun, agent: true }] }],
        }),
      );
      await driver.rename(ref, newName);
      assert.equal(await driver.find(host, newName), ref);
      assert.equal(await driver.find(host, oldName), null);
    });

    await runCase("focus succeeds", async (driver, track) => {
      const ref = track(
        await driver.open(host, {
          name: uniqueName("focus"),
          cwd: workCwd,
          mode: "window",
          focus: false,
          windows: [{ panes: [{ run: stayAliveRun, agent: true }] }],
        }),
      );
      await driver.focus(ref);
    });

    await runCase("isCurrent returns boolean", async (driver, track) => {
      const ref = track(
        await driver.open(host, {
          name: uniqueName("current"),
          cwd: workCwd,
          mode: "window",
          focus: false,
          windows: [{ panes: [{ run: stayAliveRun, agent: true }] }],
        }),
      );
      assert.equal(await driver.isCurrent("lane-nonexistent-session-ref"), false);
      const current = await driver.isCurrent(ref);
      assert.equal(typeof current, "boolean");
      assert.equal(current, false);
    });

    await runCase("split creates distinct pane and close(splitRef) leaves original alive", async (driver, track) => {
      const ref = track(
        await driver.open(host, {
          name: uniqueName("split"),
          cwd: workCwd,
          mode: "window",
          focus: false,
          windows: [{ panes: [{ run: stayAliveRun, agent: true }] }],
        }),
      );
      const splitRef = track(await driver.split(ref, { cwd: workCwd, run: stayAliveRun, split: "horizontal" }));
      assert.equal(typeof splitRef, "string");
      assert.ok(splitRef.length > 0);
      assert.notEqual(splitRef, ref);
      assert.equal(await driver.alive(ref), true);
      assert.equal(await driver.alive(splitRef), true);

      await driver.close(splitRef);
      assert.equal(await driver.alive(splitRef), false);
      assert.equal(await driver.alive(ref), true);
    });

    await runCase("adopt returns null for unknown id and ref when scripted", async (driver) => {
      assert.equal(await driver.adopt(host, "lane-unknown-native-id-999"), null);
      if (options.scriptedAdoptId) {
        const adopted = await driver.adopt(host, options.scriptedAdoptId);
        assert.equal(adopted, options.scriptedAdoptRef ?? adopted);
        assert.ok(typeof adopted === "string" && adopted.length > 0);
      } else if (typeof driver.setAdopt === "function") {
        driver.setAdopt(new Map([["native-42", "adopted-ref-42"]]));
        assert.equal(await driver.adopt(host, "native-42"), "adopted-ref-42");
      }
    });
  } finally {
    if (createdHostTemp) {
      try {
        const cleanupDriver = await makeDriver();
        await cleanupDriver.exec(
          host,
          [
            nodeBin,
            "-e",
            'require("node:fs").rmSync(process.argv[1],{recursive:true,force:true})',
            "--",
            hostTempRoot,
          ],
          {},
        );
      } catch {}
    }
    await rm(localTempRoot, { recursive: true, force: true });
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.length - passed;
  const summary = { passed, failed, skipped, results };

  if (failed > 0) {
    const details = results
      .filter((r) => !r.passed)
      .map((r) => `- ${r.name}: ${r.error}`)
      .join("\n");
    throw new Error(`driver conformance failed (${failed}/${results.length}):\n${details}`);
  }

  return summary;
}
