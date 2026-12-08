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
 * @returns {Promise<{ passed: number, failed: number, results: Array<{ name: string, passed: boolean, error?: string }> }>}
 */
export async function conformance(makeDriver, options = {}) {
  const host = options.host ?? null;
  const unreachableHost = options.unreachableHost ?? "unreachable-conformance-host";
  const nodeBin = options.nodeBin ?? "node";
  const stayAliveRun = options.stayAliveRun ?? `${nodeBin} -e "setTimeout(() => {}, 60000)"`;
  const exitRun = options.exitRun ?? "echo done";
  const agentKind = options.agentKind ?? "claude";
  const localTempRoot = await mkdtemp(join(tmpdir(), "lane-conf-local-"));
  let hostTempRoot = options.cwd ?? localTempRoot;
  let createdHostTemp = false;
  let seq = 0;
  const uniqueName = (prefix) => `lane-conf-${prefix}-${process.pid}-${++seq}`;

  /** @type {Array<{ name: string, passed: boolean, error?: string }>} */
  const results = [];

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
    if (host !== null && !options.cwd) {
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

    const workCwd = hostTempRoot;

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
      const hostNestedDir = `${hostTempRoot}/put-nested`;
      const hostDst = `${hostNestedDir}/put-dst.txt`;
      try {
        await writeFile(src, "first-version\n", "utf8");
        await driver.put(host, src, hostDst);
        assert.equal(await readHostFile(driver, host, hostDst), "first-version\n");

        await writeFile(src, "second-version\n", "utf8");
        await driver.put(host, src, hostDst);
        assert.equal(await readHostFile(driver, host, hostDst), "second-version\n");
      } finally {
        if (!createdHostTemp && options.cwd) {
          try {
            await driver.exec(
              host,
              [
                nodeBin,
                "-e",
                'require("node:fs").rmSync(process.argv[1],{recursive:true,force:true})',
                "--",
                hostNestedDir,
              ],
              {},
            );
          } catch {}
        }
      }
    });

    await runCase("open selects first agent:true pane and falls back to windows[0].panes[0]", async (driver, track) => {
      const refAgent = track(
        await driver.open(host, {
          name: uniqueName("agent-pick"),
          cwd: workCwd,
          mode: "window",
          focus: false,
          windows: [
            {
              panes: [
                { run: `${nodeBin} -e "console.log('PANE_ZERO_MARKER'); setTimeout(() => {}, 60000)"` },
                {
                  run: `${nodeBin} -e "console.log('PANE_ONE_AGENT_MARKER'); setTimeout(() => {}, 60000)"`,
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

      const refFallback = track(
        await driver.open(host, {
          name: uniqueName("fallback-pick"),
          cwd: workCwd,
          mode: "window",
          focus: false,
          windows: [
            {
              panes: [
                { run: `${nodeBin} -e "console.log('FALLBACK_ZERO_MARKER'); setTimeout(() => {}, 60000)"` },
                {
                  run: `${nodeBin} -e "console.log('FALLBACK_ONE_MARKER'); setTimeout(() => {}, 60000)"`,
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
      const ref = track(
        await driver.open(host, {
          name,
          cwd: workCwd,
          mode: "session",
          focus: false,
          windows: [
            {
              name: "shell",
              panes: [{ run: `${nodeBin} -e "console.log('WIN_ZERO_MARKER'); setTimeout(() => {}, 60000)"` }],
            },
            {
              name: "agent",
              panes: [
                {
                  run: `${nodeBin} -e "console.log('WIN_ONE_AGENT_MARKER'); setTimeout(() => {}, 60000)"`,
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
      assert.ok(!winOut.includes("WIN_ZERO_MARKER"), "expected session ref not to capture window 0");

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
      const unreported = await driver.status(liveRef);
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
      const reports = driver.reportsState(agentKind);
      if (reports) {
        if (options.triggerState) {
          await options.triggerState(driver, ref, "working");
        } else if (typeof driver.setStatus === "function") {
          driver.setStatus(ref, { state: "working", changedAt: "2026-01-01T00:00:00.000Z" });
        }
        const obs1 = await driver.status(ref);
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
        const obs1 = await driver.status(ref);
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
      assert.notEqual(await driver.status(ref), null, "expected non-null status before sending C-c");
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
      assert.equal(await driver.alive(ref), true);
      await driver.close(ref);
      assert.equal(await driver.alive(ref), false);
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
      assert.equal(typeof (await driver.isCurrent(ref)), "boolean");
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
  const summary = { passed, failed, results };

  if (failed > 0) {
    const details = results
      .filter((r) => !r.passed)
      .map((r) => `- ${r.name}: ${r.error}`)
      .join("\n");
    throw new Error(`driver conformance failed (${failed}/${results.length}):\n${details}`);
  }

  return summary;
}
