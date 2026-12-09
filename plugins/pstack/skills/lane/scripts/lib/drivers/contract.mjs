import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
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

  if (obj.statusMany !== undefined && typeof obj.statusMany !== "function") {
    problems.push(`optional method "statusMany" must be a function when present`);
  }

  if (problems.length > 0) {
    throw new LaneError("error", `invalid LaneDriver: ${problems.join("; ")}`);
  }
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
 * @param {boolean} windows
 * @returns {string}
 */
export function formatNodeRun(nodeBin, jsCode, windows) {
  const quote = windows
    ? (arg) => "'" + arg.replaceAll("'", "''") + "'"
    : (arg) => "'" + arg.replaceAll("'", `'"'"'`) + "'";
  return `${windows ? "& " : ""}${quote(nodeBin)} -e ${quote(jsCode)}`;
}

export const PANE_MARKER_PROGRAM =
  "const fs=require(`node:fs`);const e=process.env;const text=e.LANE_CONF_PREFIX+e.LANE_CONF_SUFFIX;" +
  "fs.writeFileSync(e.LANE_CONF_PATH,text);console.log(text);setTimeout(()=>{},60000)";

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

function assertObservationMatchesStatus(actual, expected, label) {
  if (expected === null) {
    assert.equal(actual, null, `${label}: expected null`);
    return;
  }
  assert.notEqual(actual, null, `${label}: expected non-null AgentObservation`);
  assertObservation(actual);
  assert.equal(actual.state, expected.state, `${label}: state mismatch`);
  assert.equal(actual.changedAt, expected.changedAt, `${label}: changedAt mismatch`);
  assert.equal(actual.activeAt, expected.activeAt, `${label}: activeAt mismatch`);
  assert.equal(actual.title, expected.title, `${label}: title mismatch`);
  assert.equal(actual.app, expected.app, `${label}: app mismatch`);
}

async function assertStatusManyMatches(driver, sessions, expectedByRef, unrequestedRef) {
  const batch = await driver.statusMany(sessions);
  assert.ok(batch instanceof Map, "statusMany must return a Map");
  if (unrequestedRef !== undefined) {
    assert.equal(batch.has(unrequestedRef), false, "statusMany must not include unrequested sessions");
  }
  const unique = [...new Set(sessions)];
  for (const ref of unique) {
    assert.ok(batch.has(ref), `statusMany result missing requested session ${ref}`);
  }
  assert.equal(batch.size, unique.length, "statusMany must return exactly the requested keys");
  for (const ref of unique) {
    const expected = expectedByRef ? expectedByRef.get(ref) : await driver.status(ref);
    assertObservationMatchesStatus(batch.get(ref), expected, `statusMany(${ref})`);
  }
}

/**
 * Runtime-agnostic conformance suite covering every `LaneDriver` method and edge case.
 *
 * @param {() => LaneDriver | Promise<LaneDriver>} makeDriver
 * @param {{
 *   host?: string | null,
 *   timeoutMs?: number,
 *   caseTimeoutMs?: number,
 *   readFocus?: (driver: LaneDriver, host: string | null) => string | null | Promise<string | null>,
 *   readParentSession?: (driver: LaneDriver, host: string | null, ref: string) => string | null | { name: string | null, id?: string | null } | Promise<string | null | { name: string | null, id?: string | null }>,
 *   hostOs?: "macos" | "linux" | "windows",
 *   unreachableHost?: string,
 *   unreachableSession?: string | ((driver: LaneDriver) => string | Promise<string>),
 *   cwd?: string,
 *   nodeBin?: string,
 *   stayAliveRun?: string,
 *   stayAliveReadyMarker?: string,
 *   exitRun?: string,
 *   agentKind?: string,
 *   readPaneMarker?: (driver: LaneDriver, host: string | null, path: string) => string | null | Promise<string | null>,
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
  const timeoutMs = options.timeoutMs ?? (host === null ? 4000 : 30000);
  const caseTimeoutMs = options.caseTimeoutMs ?? 6 * timeoutMs;
  for (const value of [timeoutMs, caseTimeoutMs]) {
    assert.ok(Number.isFinite(value) && value > 0 && value <= 2147483647, "expected a positive timer duration");
  }

  async function bounded(promise, ms, operation) {
    let timer;
    try {
      return await Promise.race([
        promise,
        new Promise((resolve, reject) => {
          timer = setTimeout(() => {
            if (operation === undefined) resolve(false);
            else reject(new Error(`${operation} timed out after ${ms}ms`));
          }, ms);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function waitUntil(predicate) {
    const deadline = performance.now() + timeoutMs;
    let remaining = timeoutMs;
    while (remaining > 0) {
      const matched = await bounded(predicate(), Math.ceil(remaining));
      remaining = deadline - performance.now();
      if (remaining <= 0) return false;
      if (matched) return true;
      await new Promise((resolve) => setTimeout(resolve, Math.min(25, remaining)));
      remaining = deadline - performance.now();
    }
    return false;
  }

  async function waitForStatus(driver, ref) {
    let observation = null;
    const ready = await waitUntil(async () => {
      if (typeof options.stayAliveReadyMarker === "string" && options.stayAliveReadyMarker.length > 0) {
        let captured;
        try {
          captured = await captureText(driver, ref);
        } catch {
          return false;
        }
        if (!captured.includes(options.stayAliveReadyMarker)) {
          return false;
        }
      }
      observation = await driver.status(ref);
      return observation !== null;
    });
    return ready ? observation : null;
  }

  const unreachableHost = options.unreachableHost ?? "unreachable-conformance-host";
  const nodeBin = options.nodeBin ?? "node";
  const markerPrefix = "lane:";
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

  async function verifyOpenMarkers(driver, markers) {
    async function hasMarker(marker) {
      let text;
      if (options.readPaneMarker) {
        text = await options.readPaneMarker(driver, host, marker.path);
      } else if (driver.readPaneMarker) {
        text = await driver.readPaneMarker(marker.path);
      } else {
        try {
          text = await readHostFile(driver, host, marker.path);
        } catch {
          return false;
        }
      }
      return text === markerPrefix + marker.text;
    }

    /** @type {Set<string>} */
    const verified = new Set();
    const complete = await waitUntil(async () => {
      for (const marker of markers) {
        if (verified.has(marker.path)) continue;
        if (await hasMarker(marker)) {
          verified.add(marker.path);
        }
      }
      return verified.size === markers.length;
    });
    const missing = markers.filter((marker) => !verified.has(marker.path)).map((marker) => marker.path);
    assert.ok(complete, `pane markers missing at deadline: ${missing.join(", ")}`);
  }

  async function captureText(driver, ref) {
    const raw = await driver.capture(ref, {});
    assert.equal(typeof raw, "string");
    return stripVTControlCharacters(raw);
  }

  function readFocus(driver) {
    return options.readFocus ? options.readFocus(driver, host) : driver.readFocus?.(host);
  }

  /**
   * @param {string | null | { name: string | null, id?: string | null } | undefined} value
   * @returns {{ name: string | null, id: string | null }}
   */
  function normalizeParentSession(value) {
    if (value == null) return { name: null, id: null };
    if (typeof value === "string") return { name: value, id: null };
    return { name: value.name ?? null, id: value.id ?? null };
  }

  async function checkFoundSession(driver, name, opened) {
    const found = await driver.find(host, name);
    assert.ok(typeof found === "string" && found.length > 0);
    await driver.focus(found);
    const foundView = await readFocus(driver);
    if (foundView !== undefined) {
      await driver.focus(opened);
      assert.equal(foundView, await readFocus(driver), "find must focus the session that open created");
    }
    await driver.close(opened);
    assert.equal(await driver.find(host, name), null, "closed session must disappear from find");
  }

  /**
   * @param {string} name
   * @param {(driver: any, track: (ref: string) => string, signal: AbortSignal) => Promise<void>} fn
   */
  async function runCase(name, fn) {
    const controller = new AbortController();
    const opened = [];
    let driver;
    /** @type {{ name: string, passed: boolean, error?: string }} */
    const result = { name, passed: true };
    try {
      driver = await bounded(makeDriver(), timeoutMs, "driver creation");
      const track = (ref) => {
        if (controller.signal.aborted) {
          Promise.resolve().then(() => driver.close(ref)).catch(() => {});
          throw new Error(`${name} expired before open returned`);
        }
        opened.push(ref);
        return ref;
      };
      await bounded(fn(driver, track, controller.signal), caseTimeoutMs, name);
    } catch (err) {
      result.passed = false;
      result.error = err instanceof Error ? err.message : String(err);
    } finally {
      controller.abort();
      for (const ref of opened.reverse()) {
        try {
          await bounded(Promise.resolve().then(() => driver.close(ref)).catch(() => {}), timeoutMs, "close");
        } catch (err) {
          result.passed = false;
          result.error ??= err instanceof Error ? err.message : String(err);
        }
      }
    }
    results.push(result);
  }

  try {
    let platform = process.platform;
    if (host !== null) {
      const setupDriver = await bounded(makeDriver(), timeoutMs, "host setup");
      const mkRes = await bounded(setupDriver.exec(
        host,
        [
          nodeBin,
          "-e",
          `const { mkdtempSync } = require("node:fs");
           const { join } = require("node:path");
           const makeTemp = (dir) => mkdtempSync(join(dir, "lane-conf-host-"));
           let path;
           try {
             path = makeTemp(require("node:os").tmpdir());
           } catch (error) {
             if (!process.argv[1]) throw error;
             path = makeTemp(process.argv[1]);
           }
           process.stdout.write(process.platform + "\\n" + path);`,
          ...(options.cwd ? ["--", options.cwd] : []),
        ],
        {},
      ), timeoutMs, "host temp directory creation");
      assert.equal(mkRes.code, 0, `failed to create host temp directory: ${mkRes.stderr}`);
      const separator = mkRes.stdout.indexOf("\n");
      assert.ok(separator > 0, "host setup must report its platform and temp directory");
      platform = mkRes.stdout.slice(0, separator);
      hostTempRoot = mkRes.stdout.slice(separator + 1);
      assert.ok(hostTempRoot.length > 0, "host temp directory path must not be empty");
      createdHostTemp = true;
    }

    const windows = options.hostOs === undefined
      ? platform === "win32" || (host === null && /^[A-Za-z]:[\\/]/.test(nodeBin))
      : options.hostOs === "windows";
    const stayAliveRun = options.stayAliveRun ?? formatNodeRun(nodeBin, "setTimeout(() => {}, 60000)", windows);
    function markerPane(marker) {
      return {
        run: formatNodeRun(nodeBin, PANE_MARKER_PROGRAM, windows),
        env: { LANE_CONF_PATH: marker.path, LANE_CONF_SUFFIX: marker.text },
      };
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
      assert.ok(res.stderr.includes("err-line"));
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

      const withinDeadline = await driver.exec(host, [nodeBin, "-p", "6 * 7"], { timeoutMs: caseTimeoutMs });
      assert.equal(withinDeadline.code, 0);
      assert.equal(withinDeadline.stdout.trim(), "42");

      let timed;
      try {
        timed = await driver.exec(host, [nodeBin, "-e", "setTimeout(()=>{},60000)"], { timeoutMs: 100 });
      } catch (err) {
        assert.ok(err instanceof Error && err.kind !== "timeout", "exec timeout must not surface as exit 124");
        return;
      }
      assert.ok(Number.isInteger(timed.code) && timed.code !== 0 && timed.code !== 124,
        "exec timeout must return a failure code other than 124");
    });

    await runCase("put creates a file and replaces it atomically", async (driver) => {
      const src = join(localTempRoot, "put-src.txt");
      const hostDst = joinHostPath(hostTempRoot, "put-nested", "put-dst.txt");
      await writeFile(src, "first-version\n", "utf8");
      await driver.put(host, src, hostDst);
      assert.equal(await readHostFile(driver, host, hostDst), "first-version\n");

      const original = joinHostPath(hostTempRoot, "put-original.txt");
      const link = await driver.exec(host, [nodeBin, "-e",
        'try { require("node:fs").linkSync(process.argv[1],process.argv[2]) } catch(e) { if (["ENOTSUP","EOPNOTSUPP","EPERM","ENOSYS"].includes(e.code)) process.exit(77); throw e }',
        "--", hostDst, original], {});
      if (link.code === 77) skipped.push("put: target filesystem does not support a hard link to the original file");
      else assert.equal(link.code, 0, link.stderr);

      await writeFile(src, "second-version\n", "utf8");
      await driver.put(host, src, hostDst);
      assert.equal(await readHostFile(driver, host, hostDst), "second-version\n");
      if (link.code === 0) {
        assert.equal(await readHostFile(driver, host, original), "first-version\n", "put overwrote the original file in place");
      }
    });

    await runCase("open selects first agent:true pane and falls back to windows[0].panes[0]", async (driver, track) => {
      const mA0 = { path: joinHostPath(hostTempRoot, `${uniqueName("m")}.txt`), text: "PANE_ZERO_MARKER" };
      const mA1 = { path: joinHostPath(hostTempRoot, `${uniqueName("m")}.txt`), text: "PANE_ONE_AGENT_MARKER" };
      const refAgent = track(
        await driver.open(host, {
          name: uniqueName("agent-pick"),
          env: { LANE_CONF_PREFIX: markerPrefix },
          cwd: workCwd,
          mode: "window",
          focus: false,
          windows: [
            {
              panes: [
                markerPane(mA0),
                {
                  ...markerPane(mA1),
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
        (await captureText(driver, refAgent)).includes("PANE_ONE_AGENT_MARKER"),
      );
      assert.equal(agentCaptured, true, "expected agent:true pane ref to capture PANE_ONE_AGENT_MARKER");
      const agentOut = await captureText(driver, refAgent);
      assert.ok(!agentOut.includes("PANE_ZERO_MARKER"), "expected agent:true pane ref not to capture pane 0");
      await verifyOpenMarkers(driver, [mA0, mA1]);

      const mB0 = { path: joinHostPath(hostTempRoot, `${uniqueName("m")}.txt`), text: "FIRST_AGENT_MARKER" };
      const mB1 = { path: joinHostPath(hostTempRoot, `${uniqueName("m")}.txt`), text: "SECOND_AGENT_MARKER" };
      const refFirstAgent = track(
        await driver.open(host, {
          name: uniqueName("first-agent-pick"),
          env: { LANE_CONF_PREFIX: markerPrefix },
          cwd: workCwd,
          mode: "window",
          focus: false,
          windows: [
            {
              panes: [
                {
                  ...markerPane(mB0),
                  agent: true,
                },
                {
                  ...markerPane(mB1),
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
        (await captureText(driver, refFirstAgent)).includes("FIRST_AGENT_MARKER"),
      );
      assert.equal(firstAgentCaptured, true, "expected first agent:true pane ref to capture FIRST_AGENT_MARKER");
      const firstAgentOut = await captureText(driver, refFirstAgent);
      assert.ok(
        !firstAgentOut.includes("SECOND_AGENT_MARKER"),
        "expected first agent:true pane ref not to capture second agent:true pane",
      );
      await verifyOpenMarkers(driver, [mB0, mB1]);

      const mC0 = { path: joinHostPath(hostTempRoot, `${uniqueName("m")}.txt`), text: "FALLBACK_ZERO_MARKER" };
      const mC1 = { path: joinHostPath(hostTempRoot, `${uniqueName("m")}.txt`), text: "FALLBACK_ONE_MARKER" };
      const refFallback = track(
        await driver.open(host, {
          name: uniqueName("fallback-pick"),
          env: { LANE_CONF_PREFIX: markerPrefix },
          cwd: workCwd,
          mode: "window",
          focus: false,
          windows: [
            {
              panes: [
                markerPane(mC0),
                {
                  ...markerPane(mC1),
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
        (await captureText(driver, refFallback)).includes("FALLBACK_ZERO_MARKER"),
      );
      assert.equal(fallbackCaptured, true, "expected fallback pane ref to capture FALLBACK_ZERO_MARKER");
      const fallbackOut = await captureText(driver, refFallback);
      assert.ok(!fallbackOut.includes("FALLBACK_ONE_MARKER"), "expected fallback pane ref not to capture pane 1");
      await verifyOpenMarkers(driver, [mC0, mC1]);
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
          env: { LANE_CONF_PREFIX: markerPrefix },
          cwd: workCwd,
          mode: "session",
          focus: false,
          windows: [
            {
              name: "shell",
              panes: [
                markerPane(mW0P0),
                { ...markerPane(mW0P1), split: "horizontal" },
              ],
            },
            {
              name: "agent",
              panes: [
                {
                  ...markerPane(mW1P0),
                  agent: true,
                },
              ],
            },
          ],
        }),
      );
      assert.equal(await driver.alive(ref), true);
      const winCaptured = await waitUntil(async () =>
        (await captureText(driver, ref)).includes("WIN_ONE_AGENT_MARKER"),
      );
      assert.equal(winCaptured, true, "expected session ref to capture WIN_ONE_AGENT_MARKER");
      const winOut = await captureText(driver, ref);
      assert.ok(!winOut.includes("WIN_ZERO_P0_MARKER"), "expected session ref not to capture window 0 pane 0");
      assert.ok(!winOut.includes("WIN_ZERO_P1_MARKER"), "expected session ref not to capture window 0 pane 1");
      await verifyOpenMarkers(driver, [mW0P0, mW0P1, mW1P0]);

      await driver.close(ref);
      assert.equal(await driver.alive(ref), false);
      assert.equal(await driver.find(host, name), null);
    });

    if (typeof options.readParentSession === "function") {
      await runCase("open honors parentSession in window mode and rejects it in session mode", async (driver, track) => {
        const baselineRef = track(
          await driver.open(host, {
            name: uniqueName("parent-baseline"),
            cwd: workCwd,
            mode: "window",
            focus: false,
            windows: [{ panes: [{ run: stayAliveRun, agent: true }] }],
          }),
        );
        assert.equal(await driver.alive(baselineRef), true);
        const baselineDefault = normalizeParentSession(await options.readParentSession(driver, host, baselineRef));

        const parentName = uniqueName("parent");
        const ref1 = track(
          await driver.open(host, {
            name: uniqueName("parent-win-1"),
            cwd: workCwd,
            mode: "window",
            parentSession: parentName,
            focus: false,
            windows: [{ panes: [{ run: stayAliveRun, agent: true }] }],
          }),
        );
        assert.equal(await driver.alive(ref1), true);
        const first = normalizeParentSession(await options.readParentSession(driver, host, ref1));
        assert.equal(
          first.name,
          parentName,
          "open in window mode must place the window in the requested parentSession",
        );

        const ref2 = track(
          await driver.open(host, {
            name: uniqueName("parent-win-2"),
            cwd: workCwd,
            mode: "window",
            parentSession: parentName,
            focus: false,
            windows: [{ panes: [{ run: stayAliveRun, agent: true }] }],
          }),
        );
        assert.equal(await driver.alive(ref2), true);
        const second = normalizeParentSession(await options.readParentSession(driver, host, ref2));
        assert.equal(
          second.name,
          parentName,
          "open in window mode must reuse an existing parentSession",
        );
        if (first.id !== null || second.id !== null) {
          assert.equal(
            second.id,
            first.id,
            "open in window mode must reuse the existing parentSession instance",
          );
        }

        await driver.close(ref1);
        assert.equal(await driver.alive(ref1), false);
        assert.equal(await driver.alive(ref2), true, "closing one window must leave sibling windows in the parentSession alive");
        const afterClose = normalizeParentSession(await options.readParentSession(driver, host, ref2));
        assert.equal(
          afterClose.name,
          parentName,
          "sibling window must remain in the parentSession after another window closes",
        );
        if (first.id !== null) {
          assert.equal(
            afterClose.id,
            first.id,
            "sibling window must remain in the same parentSession instance after another window closes",
          );
        }

        const literalParent = `${uniqueName("parent")} $(echo x) ; echo`;
        const literalRef = track(
          await driver.open(host, {
            name: uniqueName("parent-literal"),
            cwd: workCwd,
            mode: "window",
            parentSession: literalParent,
            focus: false,
            windows: [{ panes: [{ run: stayAliveRun, agent: true }] }],
          }),
        );
        assert.equal(await driver.alive(literalRef), true);
        const literalActual = normalizeParentSession(await options.readParentSession(driver, host, literalRef));
        assert.equal(
          literalActual.name,
          literalParent,
          "open must pass parentSession literally without shell interpolation",
        );

        const defaultOmittedRef = track(
          await driver.open(host, {
            name: uniqueName("parent-omitted"),
            cwd: workCwd,
            mode: "window",
            focus: false,
            windows: [{ panes: [{ run: stayAliveRun, agent: true }] }],
          }),
        );
        assert.equal(await driver.alive(defaultOmittedRef), true);
        const omittedActual = normalizeParentSession(await options.readParentSession(driver, host, defaultOmittedRef));
        assert.equal(
          omittedActual.name,
          baselineDefault.name,
          "omitting parentSession must keep default session behavior",
        );
        if (baselineDefault.id !== null) {
          assert.equal(
            omittedActual.id,
            baselineDefault.id,
            "omitting parentSession must keep default session instance",
          );
        }
        assert.notEqual(
          omittedActual.name,
          parentName,
          "omitting parentSession must not reuse a prior named parentSession",
        );
        assert.notEqual(
          omittedActual.name,
          literalParent,
          "omitting parentSession must not reuse a prior literal parentSession",
        );

        const defaultNullRef = track(
          await driver.open(host, {
            name: uniqueName("parent-null"),
            cwd: workCwd,
            mode: "window",
            parentSession: null,
            focus: false,
            windows: [{ panes: [{ run: stayAliveRun, agent: true }] }],
          }),
        );
        assert.equal(await driver.alive(defaultNullRef), true);
        const nullActual = normalizeParentSession(await options.readParentSession(driver, host, defaultNullRef));
        assert.equal(
          nullActual.name,
          baselineDefault.name,
          "parentSession: null must keep default session behavior",
        );
        if (baselineDefault.id !== null) {
          assert.equal(
            nullActual.id,
            baselineDefault.id,
            "parentSession: null must keep default session instance",
          );
        }
        assert.notEqual(
          nullActual.name,
          parentName,
          "parentSession: null must not reuse a prior named parentSession",
        );
        assert.notEqual(
          nullActual.name,
          literalParent,
          "parentSession: null must not reuse a prior literal parentSession",
        );

        await assert.rejects(async () => {
          const leaked = await driver.open(host, {
            name: uniqueName("parent-session-mode"),
            cwd: workCwd,
            mode: "session",
            parentSession: parentName,
            focus: false,
            windows: [{ panes: [{ run: stayAliveRun, agent: true }] }],
          });
          track(leaked);
        });

        const sessionNullRef = track(
          await driver.open(host, {
            name: uniqueName("parent-session-null"),
            cwd: workCwd,
            mode: "session",
            parentSession: null,
            focus: false,
            windows: [{ panes: [{ run: stayAliveRun, agent: true }] }],
          }),
        );
        assert.equal(await driver.alive(sessionNullRef), true);
      });
    } else {
      skipped.push("open: parentSession (pass options.readParentSession to verify)");
    }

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
      assert.equal(await driver.find(host, name.slice(0, -2)), null);
      assert.equal(await driver.find(host, uniqueName("missing")), null);
      await checkFoundSession(driver, name, ref);
    });

    await runCase("epoch returns consistent string twice or null", async (driver) => {
      const first = await driver.epoch(host);
      const second = await driver.epoch(host);
      assert.ok(first === null || (typeof first === "string" && first.length > 0));
      assert.equal(second, first);
    });

    await runCase("status handles gone, exited to shell, unreported agent, and unreachable host", async (driver, track) => {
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

      if (typeof driver.statusMany === "function") {
        const empty = await driver.statusMany([]);
        assert.ok(empty instanceof Map, "statusMany([]) must return a Map");
        assert.equal(empty.size, 0, "statusMany([]) must return an empty Map");

        const unrequestedRef = track(
          await driver.open(host, {
            name: uniqueName("status-many-unrequested"),
            cwd: workCwd,
            mode: "window",
            focus: false,
            windows: [{ panes: [{ run: stayAliveRun, agent: true }] }],
          }),
        );
        assert.notEqual(await waitForStatus(driver, unrequestedRef), null, "expected unrequested session to be ready");

        await assertStatusManyMatches(driver, [liveRef, goneRef, exitedRef], null, unrequestedRef);
        await assertStatusManyMatches(driver, [liveRef, goneRef, liveRef], null, unrequestedRef);
      }

      if (options.unreachableSession !== undefined) {
        const ref =
          typeof options.unreachableSession === "function"
            ? await options.unreachableSession(driver)
            : options.unreachableSession;
        await assert.rejects(() => driver.status(ref));
        if (typeof driver.statusMany === "function") {
          await assert.rejects(() => driver.statusMany([ref]));
          await assert.rejects(() => driver.statusMany([liveRef, ref]));
        }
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
          if (typeof driver.statusMany === "function") {
            await assert.rejects(() => driver.statusMany([remoteRef]));
            await assert.rejects(() => driver.statusMany([liveRef, remoteRef]));
          }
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
        const changed = await waitUntil(async () => {
          obs1 = await driver.status(ref);
          return obs1 !== null && obs1.changedAt !== null;
        });
        assert.ok(changed, "expected a state change before the deadline");
        assertObservation(obs1);
        assert.notEqual(obs1.changedAt, null);

        const obs2 = await driver.status(ref);
        assertObservation(obs2);
        assert.equal(obs2.changedAt, obs1.changedAt);

        if (typeof driver.statusMany === "function") {
          await assertStatusManyMatches(driver, [ref], new Map([[ref, obs2]]));
        }

        await driver.send(ref, "typed without changing state", { submit: false, paste: false });
        const obs3 = await driver.status(ref);
        assertObservation(obs3);
        assert.equal(obs3.changedAt, obs1.changedAt);
      } else {
        const obs1 = await waitForStatus(driver, ref);
        assertObservation(obs1);
        if (driver.id === "tmux") assert.equal(obs1.state, "unknown");
        assert.equal(obs1.changedAt, null);

        const obs2 = await driver.status(ref);
        assertObservation(obs2);
        assert.equal(obs2.changedAt, null);

        if (typeof driver.statusMany === "function") {
          await assertStatusManyMatches(driver, [ref], new Map([[ref, obs2]]));
        }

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
      assert.notEqual(await waitForStatus(driver, ref), null, "expected pane to be ready before sending text");
      await driver.send(ref, "line-one", { submit: true, paste: false });
      await driver.send(ref, "line-two\nline-three", { submit: true, paste: true });
      const captured = await waitUntil(async () => {
        const full = await captureText(driver, ref);
        return full.includes("line-one") && full.includes("line-three");
      });
      assert.ok(captured, "expected capture to contain the submitted text");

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

    await runCase("watch emits observations, emits null on close, and stops on abort", async (driver, track, caseSignal) => {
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
      const watching = driver.watch(ref1, (obs) => {
        seen.push(obs);
        if (obs === null) ac1.abort();
      }, AbortSignal.any([caseSignal, ac1.signal]));
      const reports = driver.reportsState(agentKind);
      await Promise.all([watching, (async () => {
        if (reports) {
          if (options.triggerState) {
            await options.triggerState(driver, ref1, "working");
          } else if (typeof driver.setStatus === "function") {
            driver.setStatus(ref1, { state: "working" });
          }
          assert.ok(await waitUntil(async () => seen.some((obs) => obs?.state === "working")));
        }
        assert.ok(!seen.includes(null), "watch reported the live agent as gone");
        await driver.close(ref1);
      })()]);
      assert.equal(seen.at(-1), null);
      assert.equal(seen.filter((obs) => obs === null).length, 1);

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
      assert.notEqual(await driver.find(host, otherName), null);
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
      assert.equal(await driver.find(host, oldName), null);
      await checkFoundSession(driver, newName, ref);
    });

    await runCase("focus succeeds", async (driver, track) => {
      for (const mode of ["window", "session"]) {
        const opts = {
          name: uniqueName("focus"),
          cwd: workCwd,
          mode,
          focus: false,
          windows: [{ panes: [{ run: stayAliveRun, agent: true }] }],
        };
        let previous = await readFocus(driver);
        const ref = track(await driver.open(host, opts));
        if (previous !== undefined) {
          assert.equal(await readFocus(driver), previous, `focus:false must preserve the caller's view in ${mode} mode`);
        }
        if (mode === "window") {
          if (previous === null) {
            track(await driver.open(host, { ...opts, name: uniqueName("focus-baseline"), focus: true }));
            previous = await readFocus(driver);
          }
          await driver.focus(ref);
          if (previous != null) {
            const current = await readFocus(driver);
            assert.notEqual(current, null, "focused window must be visible");
            assert.notEqual(current, previous, "focus must bring the new window to the front");
          } else if (previous === null) {
            skipped.push("focus: no visible window to compare after switching");
          }
        }
      }
      if (!options.readFocus && !driver.readFocus) {
        skipped.push("open: focus:false and find focus identity (pass options.readFocus to observe the caller’s view)");
      }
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
      assert.equal(await driver.isCurrent(ref), false, "caller must be outside the newly opened session");
      await driver.close(ref);
      assert.equal(await driver.isCurrent(ref), false);
    });

    await runCase("split creates distinct pane and close(splitRef) leaves original alive", async (driver, track) => {
      const argv = [nodeBin, "-e", PANE_MARKER_PROGRAM];
      const markerEnv = (suffix) => ({
        LANE_CONF_SUFFIX: suffix,
        LANE_CONF_PATH: joinHostPath(hostTempRoot, uniqueName("split-marker")),
      });
      const ref = track(
        await driver.open(host, {
          name: uniqueName("split"),
          cwd: workCwd,
          mode: "window",
          focus: false,
          env: { LANE_CONF_PREFIX: markerPrefix },
          windows: [{ panes: [{ argv, env: markerEnv("parent"), agent: true }] }],
        }),
      );
      assert.ok(await waitUntil(async () => (await captureText(driver, ref)).includes(markerPrefix + "parent")),
        "argv pane environment missing from capture");
      for (const pane of [
        { argv, env: { LANE_CONF_PREFIX: markerPrefix, ...markerEnv("child") } },
        { run: stayAliveRun },
      ]) {
        const splitRef = track(await driver.split(ref, { ...pane, cwd: workCwd, split: "horizontal" }));
        if (pane.argv) {
          assert.ok(await waitUntil(async () => (await captureText(driver, splitRef)).includes(markerPrefix + "child")),
            "split pane environment missing from capture");
        }
        assert.equal(typeof splitRef, "string");
        assert.ok(splitRef.length > 0);
        assert.notEqual(splitRef, ref);
        assert.equal(await driver.alive(ref), true);
        assert.equal(await driver.alive(splitRef), true);

        await driver.close(splitRef);
        assert.equal(await driver.alive(splitRef), false);
        assert.equal(await driver.alive(ref), true);
      }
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
    try {
      if (createdHostTemp) {
        const cleanupDriver = await bounded(makeDriver(), timeoutMs, "host cleanup");
        await bounded(cleanupDriver.exec(
          host,
          [
            nodeBin,
            "-e",
            'require("node:fs").rmSync(process.argv[1],{recursive:true,force:true})',
            "--",
            hostTempRoot,
          ],
          {},
        ), timeoutMs, "host temp directory cleanup");
      }
    } finally {
      await rm(localTempRoot, { recursive: true, force: true });
    }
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
