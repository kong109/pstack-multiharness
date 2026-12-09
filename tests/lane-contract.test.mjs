import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { assertDriver, conformance, formatNodeRun } from "../plugins/pstack/skills/lane/scripts/lib/drivers/contract.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { LaneError } from "../plugins/pstack/skills/lane/scripts/lib/errors.mjs";

test("background session focus checks work without an attached client", async () => {
  const summary = await conformance(() => {
    const driver = createTestDriver();
    const sessions = new Set();
    return {
      ...driver,
      async open(host, opts) {
        const ref = await driver.open(host, opts);
        if (opts.mode === "session") sessions.add(ref);
        return ref;
      },
      async focus(ref) {
        if (sessions.has(ref)) throw new Error("no current client");
        return driver.focus(ref);
      },
    };
  });
  expect(summary.failed).toBe(0);
});

test("a background window preserves an initially empty view", async () => {
  await expect(conformance(() => {
    const driver = createTestDriver();
    return {
      ...driver,
      open(host, opts) {
        const stealsEmptyView = opts.mode === "window" && driver.readFocus(host) === null;
        return driver.open(host, { ...opts, focus: opts.focus || stealsEmptyView });
      },
    };
  })).rejects.toThrow(/focus:false must preserve/);
});

test("a window focus must move the visible selection", async () => {
  await expect(conformance(() => ({
    ...createTestDriver(),
    async focus() {},
  }))).rejects.toThrow(/focus succeeds/);
});

test("find can issue a focus-only window reference", async () => {
  const summary = await conformance(() => {
    const driver = createTestDriver();
    const aliases = new Map();
    return {
      ...driver,
      async find(host, name) {
        const pane = await driver.find(host, name);
        if (pane === null) return null;
        const window = `window/${pane}`;
        aliases.set(window, pane);
        return window;
      },
      focus: (ref) => driver.focus(aliases.get(ref) ?? ref),
      close(ref) {
        if (aliases.has(ref)) throw new Error("close requires an opened or split pane");
        return driver.close(ref);
      },
    };
  });
  expect(summary.failed).toBe(0);
  expect(summary.skipped.some((item) => item.includes("focus:false"))).toBe(false);
});

test.each(["unrelated", "missing"])("rename rejects a lookup pointing at a %s window", async (target) => {
  await expect(conformance(async () => {
    const driver = createTestDriver();
    const unrelated = await driver.open(null, {
      name: "existing", cwd: process.cwd(), mode: "window", focus: true,
      windows: [{ panes: [{}] }],
    });
    let renamed;
    return {
      ...driver,
      async rename(ref, name) {
        await driver.rename(ref, name);
        renamed = name;
      },
      async find(host, name) {
        const ref = await driver.find(host, name);
        if (ref === null || name !== renamed) return ref;
        return target === "unrelated" ? unrelated : "missing-window";
      },
    };
  })).rejects.toThrow(/rename updates name discoverable by find/);
});

test("a newly opened window is outside the caller's session", async () => {
  await expect(conformance(() => {
    const driver = createTestDriver();
    return { ...driver, isCurrent: (ref) => driver.alive(ref) };
  })).rejects.toThrow(/isCurrent returns boolean/);
});

test("a background session preserves focus in session mode", async () => {
  await expect(conformance(() => {
    const driver = createTestDriver();
    let view = null;
    return {
      ...driver,
      currentView: () => view,
      async open(host, opts) {
        const ref = await driver.open(host, opts);
        if (opts.mode === "session" || opts.focus) view = ref;
        return ref;
      },
      async focus(ref) {
        await driver.focus(ref);
        view = ref;
      },
    };
  }, { readFocus: (d) => d.currentView() })).rejects.toThrow(/focus:false/);
});

test("a simulated pane cannot overwrite a file named in its run text", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "lane-pane-run-"));
  try {
    const file = join(cwd, "existing");
    await writeFile(file, "original");
    const driver = createTestDriver();
    const literal = `require('node:fs').writeFileSync('${file.replaceAll("\\", "/")}','overwritten')`;
    await driver.open(null, {
      name: "literal",
      cwd,
      mode: "window",
      windows: [{ panes: [{ run: `echo "${literal}"` }] }],
    });
    expect(await readFile(file, "utf8")).toBe("original");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("conformance rejects a put that overwrites the destination in place", async () => {
  await expect(conformance(() => ({
    ...createTestDriver(),
    async put(_host, source, destination) {
      await mkdir(dirname(destination), { recursive: true });
      await copyFile(source, destination);
    },
  }))).rejects.toThrow(/put creates a file and replaces it atomically/);
});

test("conformance reports a watch that never settles", async () => {
  let sawNull = false;
  await expect(conformance(() => {
    const driver = createTestDriver();
    return {
      ...driver,
      async watch(ref, onChange, signal) {
        await driver.watch(ref, (obs) => {
          if (obs === null) sawNull = true;
          onChange(obs);
        }, signal);
        await new Promise(() => {});
      },
    };
  }, { timeoutMs: 500, caseTimeoutMs: 1500 })).rejects.toThrow(/watch.*timed out/);
  expect(sawNull).toBe(true);
}, 10000);

test("send waits for pane startup and capture waits for submitted text", async () => {
  const summary = await conformance(() => {
    const driver = createTestDriver();
    let started = false;
    let statusPolled = false;
    let outputReadyAt = 0;
    return {
      ...driver,
      async status(ref) {
        const obs = await driver.status(ref);
        if (obs && !started) {
          started = statusPolled;
          statusPolled = true;
          if (!started) return null;
        }
        return obs;
      },
      async send(ref, text, opts) {
        if (!started) throw new Error("pane still starting");
        outputReadyAt = Date.now() + 50;
        return driver.send(ref, text, opts);
      },
      async capture(ref, opts) {
        return Date.now() < outputReadyAt ? "" : driver.capture(ref, opts);
      },
    };
  });
  expect(summary.failed).toBe(0);
});

test("a live observation arriving after the startup deadline fails its case", async () => {
  let delayed = false;
  await expect(conformance(() => {
    const driver = createTestDriver();
    return {
      ...driver,
      async status(ref) {
        const obs = await driver.status(ref);
        if (obs && !delayed) {
          delayed = true;
          await new Promise((resolve) => setTimeout(resolve, 600));
        }
        return obs;
      },
    };
  }, { timeoutMs: 300, caseTimeoutMs: 3000 })).rejects.toThrow(/status handles gone/);
  expect(delayed).toBe(true);
});

test("conformance matches visible text in captures containing terminal escape codes", async () => {
  const summary = await conformance(() => {
    const driver = createTestDriver();
    return {
      ...driver,
      async capture(ref, opts) {
        const raw = await driver.capture(ref, opts);
        return raw.replace(/[-_:]/g, "\x1b[32m$&\x1b[0m");
      },
    };
  }, { timeoutMs: 500 });
  expect(summary.failed).toBe(0);
});

test("opaque window refs, delayed startup and watch lasting until abort satisfy the contract", async () => {
  let checkedWindowFocus = false;
  let delayedStatus = false;
  const summary = await conformance(() => {
    const driver = createTestDriver({ id: "rex", reportsState: false, statusMany: false });
    const aliases = new Map();
    let readyAt;
    const pane = (ref) => aliases.get(ref) ?? ref;
    return {
      ...driver,
      async find(host, name) {
        const ref = await driver.find(host, name);
        if (ref === null) return null;
        const window = `window/${ref}`;
        aliases.set(window, ref);
        return window;
      },
      async focus(ref) {
        if (aliases.has(ref)) checkedWindowFocus = true;
        return driver.focus(pane(ref));
      },
      alive: (ref) => driver.alive(pane(ref)),
      close: (ref) => driver.close(pane(ref)),
      rename: (ref, name) => driver.rename(pane(ref), name),
      async status(ref) {
        if (!driver.paneInfo(pane(ref))) throw new Error("unissued ref");
        const obs = await driver.status(pane(ref));
        if (obs === null) return null;
        if (!delayedStatus) {
          delayedStatus = true;
          readyAt = Date.now() + 3200;
        }
        if (Date.now() < readyAt) return null;
        return { ...obs, state: "idle" };
      },
      isCurrent(ref) {
        if (!driver.paneInfo(pane(ref))) throw new Error("unissued ref");
        return driver.isCurrent(pane(ref));
      },
      async watch(ref, onChange, signal) {
        await driver.watch(pane(ref), onChange, signal);
        if (!signal.aborted) {
          await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        }
      },
    };
  }, { timeoutMs: 5000, caseTimeoutMs: 12000 });
  expect(summary.failed).toBe(0);
  expect(delayedStatus).toBe(true);
  expect(checkedWindowFocus).toBe(true);
}, 20000);

test.skipIf(process.platform === "win32")("remote pane markers survive sh quoting and catch a dropped pane", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "lane '$HOME "));
  try {
    const nodeBin = join(cwd, "node '$USER");
    await writeFile(nodeBin, `#!/bin/sh
if [ "$LANE_TEST_PANE" = 1 ]; then
  exec node -e "global.setTimeout = () => {}; $2"
fi
exec node "$@"
`, { mode: 0o755 });
    const options = {
      cwd, nodeBin, host: "remote", hostOs: "linux", timeoutMs: 1000,
    };
    function makeDriver(dropPane) {
      const driver = createTestDriver();
      return {
        ...driver,
        readPaneMarker: undefined,
        exec(host, argv, opts) {
          const missing = join(cwd, "missing");
          return driver.exec(host, argv, { ...opts, env: { ...opts?.env, TMPDIR: missing } });
        },
        async open(host, opts) {
          const panes = opts.windows.flatMap((w) => w.panes);
          if (panes.length > 1) {
            const chosen = panes.find((p) => p.agent) ?? panes[0];
            for (const spec of dropPane ? [chosen] : panes) {
              const result = await driver.exec(host, ["sh", "-c", spec.run], {
                cwd: opts.cwd,
                env: { ...opts.env, ...spec.env, LANE_TEST_PANE: "1" },
              });
              if (result.code !== 0) throw new Error(result.stderr);
            }
          }
          return driver.open(host, opts);
        },
      };
    }
    expect((await conformance(() => makeDriver(false), options)).failed).toBe(0);
    await expect(conformance(() => makeDriver(true), options)).rejects.toThrow(/marker/i);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 20000);

test("exec must run a command that finishes within its timeout", async () => {
  await expect(conformance(() => {
    const driver = createTestDriver();
    return {
      ...driver,
      exec(host, argv, opts) {
        if (opts?.timeoutMs !== undefined) throw new Error("timed exec is unsupported");
        return driver.exec(host, argv, opts);
      },
    };
  })).rejects.toThrow(/timed exec is unsupported/);
});

test("exec timeout may reject with an ordinary command failure", async () => {
  const summary = await conformance(() => {
    const driver = createTestDriver();
    return {
      ...driver,
      async exec(host, argv, opts) {
        const result = await driver.exec(host, argv, opts);
        if (opts?.timeoutMs && result.code !== 0) throw new Error("command timed out");
        return result;
      },
    };
  });
  expect(summary.failed).toBe(0);
});

test.each(["argv", "split"])("dropping %s pane environment fails conformance", async (mode) => {
  await expect(conformance(() => {
    const driver = createTestDriver();
    return {
      ...driver,
      open(host, opts) {
        if (mode !== "argv") return driver.open(host, opts);
        const windows = opts.windows.map((win) => ({
          ...win,
          panes: win.panes.map((pane) => pane.argv ? { ...pane, env: {} } : pane),
        }));
        return driver.open(host, { ...opts, windows });
      },
      split(ref, pane) {
        return driver.split(ref, mode === "split" ? { ...pane, env: {} } : pane);
      },
    };
  }, { timeoutMs: 500 })).rejects.toThrow(/pane environment/);
});

test("focus:false preserves the view that the caller can observe", async () => {
  await expect(conformance(() => {
    const driver = createTestDriver();
    let view = "original view";
    return {
      ...driver,
      currentView: () => view,
      async open(host, opts) {
        const ref = await driver.open(host, opts);
        view = ref;
        return ref;
      },
    };
  }, { readFocus: (d) => d.currentView() })).rejects.toThrow(/focus:false/);
});

test.each(["open", "pane"])("ignoring the %s environment fails the marker cases", async (ignored) => {
  await expect(conformance(() => {
    const driver = createTestDriver();
    return {
      ...driver,
      open(host, opts) {
        if (ignored === "open") return driver.open(host, { ...opts, env: {} });
        const windows = opts.windows.map((win) => ({
          ...win,
          panes: win.panes.map((pane) => ({ ...pane, env: {} })),
        }));
        return driver.open(host, { ...opts, windows });
      },
    };
  }, { timeoutMs: 500 })).rejects.toThrow(/open selects first agent|open two windows/);
});

test.skipIf(process.platform === "win32")("a Windows controller runs POSIX commands on a remote host with no hostOs override", async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  try {
    const summary = await conformance(() => {
      const driver = createTestDriver();
      return {
        ...driver,
        async open(host, opts) {
          for (const pane of opts.windows.flatMap((win) => win.panes)) {
            if (pane.run) {
              const parsed = await driver.exec(host, ["sh", "-n", "-c", pane.run], {});
              expect(parsed.code, parsed.stderr).toBe(0);
            }
          }
          return driver.open(host, opts);
        },
      };
    }, { host: "remote" });
    expect(summary.failed).toBe(0);
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a remote host can run panes in a read-only cwd", async () => {
  const root = await mkdtemp(join(tmpdir(), "lane-host-cwd-"));
  const cwd = join(root, "read-only");
  try {
    await mkdir(cwd, { mode: 0o555 });
    const result = await conformance(() => createTestDriver(), { host: "remote", cwd });
    expect(result.failed).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("conformance rejects a driver that only splits argv panes", async () => {
  await expect(conformance(() => {
    const driver = createTestDriver();
    return {
      ...driver,
      split(ref, pane) {
        if (pane.run !== undefined) throw new Error("run split unsupported");
        return driver.split(ref, pane);
      },
    };
  })).rejects.toThrow(/run split unsupported/);
});

test("assertDriver accepts drivers with or without statusMany and rejects non-function statusMany", () => {
  const withoutBatch = createTestDriver({ statusMany: false });
  expect("statusMany" in withoutBatch).toBe(false);
  expect(() => assertDriver(withoutBatch)).not.toThrow();

  const withBatch = createTestDriver();
  expect(typeof withBatch.statusMany).toBe("function");
  expect(() => assertDriver(withBatch)).not.toThrow();

  for (const invalid of [null, "nope", {}]) {
    let caught;
    try {
      assertDriver({ ...withoutBatch, statusMany: invalid });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(LaneError);
    expect(caught.kind).toBe("error");
    expect(caught.message).toContain("statusMany");
  }
});

test("conformance passes on a driver without statusMany and does not call it", async () => {
  let sawStatusMany = false;
  const summary = await conformance(() => {
    const driver = createTestDriver({ statusMany: false });
    if ("statusMany" in driver) sawStatusMany = true;
    return driver;
  });
  expect(summary.failed).toBe(0);
  expect(summary.passed).toBe(22);
  expect(sawStatusMany).toBe(false);
});

test("conformance passes on createTestDriver with statusMany and exercises it", async () => {
  const drivers = [];
  const summary = await conformance(() => {
    const driver = createTestDriver();
    drivers.push(driver);
    return driver;
  });
  expect(summary.failed).toBe(0);
  expect(summary.passed).toBe(22);
  const totalStatusManyCalls = drivers.reduce((sum, d) => sum + d.calls.statusMany.length, 0);
  expect(totalStatusManyCalls).toBeGreaterThan(0);
});

test("conformance accepts statusMany returning keys in reversed order", async () => {
  const summary = await conformance(() => {
    const driver = createTestDriver();
    return {
      ...driver,
      async statusMany(sessions) {
        const result = await driver.statusMany(sessions);
        return new Map([...result.entries()].reverse());
      },
    };
  });
  expect(summary.failed).toBe(0);
  expect(summary.passed).toBe(22);
});

test("conformance rejects statusMany returning a plain object instead of a Map", async () => {
  await expect(conformance(() => {
    const driver = createTestDriver();
    return {
      ...driver,
      async statusMany(sessions) {
        if (sessions.length === 0) return new Map();
        const result = await driver.statusMany(sessions);
        return Object.fromEntries(result);
      },
    };
  })).rejects.toThrow(/statusMany must return a Map/);
});

test.each([
  ["non-empty Map", () => new Map([["stray", null]])],
  ["plain object", () => ({})],
])("conformance rejects statusMany([]) returning a %s", async (_label, badEmpty) => {
  await expect(conformance(() => {
    const driver = createTestDriver();
    return {
      ...driver,
      async statusMany(sessions) {
        if (sessions.length === 0) return badEmpty();
        return driver.statusMany(sessions);
      },
    };
  })).rejects.toThrow(/statusMany\(\[\]\)/);
});

test("conformance rejects statusMany that omits gone sessions instead of mapping to null", async () => {
  await expect(conformance(() => {
    const driver = createTestDriver();
    return {
      ...driver,
      async statusMany(sessions) {
        const result = await driver.statusMany(sessions);
        for (const [ref, obs] of result) {
          if (obs === null) result.delete(ref);
        }
        return result;
      },
    };
  })).rejects.toThrow(/missing requested session/);
});

test("conformance rejects statusMany that includes an unrequested live session", async () => {
  await expect(conformance(() => {
    const driver = createTestDriver();
    const opened = [];
    return {
      ...driver,
      async open(host, opts) {
        const ref = await driver.open(host, opts);
        opened.push(ref);
        return ref;
      },
      async statusMany(sessions) {
        const result = await driver.statusMany(sessions);
        if (sessions.length > 0) {
          for (const ref of opened) {
            if (!result.has(ref)) {
              const obs = await driver.status(ref);
              if (obs !== null) result.set(ref, obs);
            }
          }
        }
        return result;
      },
    };
  })).rejects.toThrow(/must not include unrequested sessions/);
});

test.each(["state", "changedAt"])("conformance rejects statusMany when %s disagrees with status", async (field) => {
  await expect(conformance(() => {
    const driver = createTestDriver();
    return {
      ...driver,
      async statusMany(sessions) {
        const result = await driver.statusMany(sessions);
        for (const [ref, obs] of result) {
          if (obs !== null) {
            result.set(
              ref,
              field === "state"
                ? { ...obs, state: obs.state === "idle" ? "working" : "idle" }
                : { ...obs, changedAt: "2026-06-01T00:00:00.000Z" },
            );
          }
        }
        return result;
      },
    };
  })).rejects.toThrow(new RegExp(`${field} mismatch`));
});

test.each(["null-entry", "partial"])("conformance rejects statusMany returning %s for an unreachable session", async (mode) => {
  await expect(conformance(() => {
    const driver = createTestDriver();
    return {
      ...driver,
      async statusMany(sessions) {
        if (sessions.length === 0) return new Map();
        const out = new Map();
        for (const ref of sessions) {
          try {
            out.set(ref, await driver.status(ref));
          } catch {
            if (mode === "null-entry") out.set(ref, null);
          }
        }
        return out;
      },
    };
  })).rejects.toThrow(/status handles gone/);
});

test("createTestDriver.statusMany handles empty, batched, duplicate, and unreachable requests", async () => {
  const driver = createTestDriver();
  const a = await driver.open(null, {
    name: "batch-a",
    cwd: process.cwd(),
    mode: "window",
    focus: false,
    windows: [{ panes: [{ run: "agent-a", agent: true }] }],
  });
  const b = await driver.open(null, {
    name: "batch-b",
    cwd: process.cwd(),
    mode: "window",
    focus: false,
    windows: [{ panes: [{ run: "agent-b", agent: true }] }],
  });
  const remote = await driver.open("remote-host", {
    name: "batch-remote",
    cwd: process.cwd(),
    mode: "window",
    focus: false,
    windows: [{ panes: [{ run: "agent-r", agent: true }] }],
  });

  driver.setUnreachable("remote-host", true);
  const empty = await driver.statusMany([]);
  expect(empty).toBeInstanceOf(Map);
  expect(empty.size).toBe(0);
  expect(driver.calls.statusMany).toEqual([]);
  expect(driver.calls.status).toEqual([]);

  driver.enqueueStatus(a, [
    { state: "working", changedAt: "2026-01-01T00:00:01.000Z" },
    { state: "done", changedAt: "2026-01-01T00:00:02.000Z" },
    { state: "idle", changedAt: "2026-01-01T00:00:03.000Z" },
    { state: "error", changedAt: "2026-01-01T00:00:04.000Z" },
  ]);
  driver.enqueueStatus(b, [{ state: "blocked", changedAt: "2026-01-01T00:00:10.000Z" }]);

  const batch = await driver.statusMany([a, b, "missing-ref"]);
  expect(batch).toBeInstanceOf(Map);
  expect([...batch.keys()]).toEqual([a, b, "missing-ref"]);
  expect(batch.get(a)?.state).toBe("working");
  expect(batch.get(b)?.state).toBe("blocked");
  expect(batch.get("missing-ref")).toBeNull();
  expect(driver.calls.statusMany).toEqual([{ sessions: [a, b, "missing-ref"] }]);
  expect(driver.calls.status).toEqual([]);

  const dedup = await driver.statusMany([a, a]);
  expect(dedup).toBeInstanceOf(Map);
  expect(dedup.size).toBe(1);
  expect(dedup.get(a)?.state).toBe("done");
  expect(driver.calls.statusMany.length).toBe(2);
  expect(driver.calls.status).toEqual([]);

  let caught;
  try {
    await driver.statusMany([a, remote]);
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(LaneError);
  expect(caught.kind).toBe("error");
  expect(driver.calls.status).toEqual([]);

  const afterFailure = await driver.statusMany([a]);
  expect(afterFailure.get(a)?.state).toBe("idle");
  const nextAfterFailure = await driver.statusMany([a]);
  expect(nextAfterFailure.get(a)?.state).toBe("error");
  expect(driver.calls.status).toEqual([]);
});

test("conformance skips parentSession by default and runs 23 cases when readParentSession is passed", async () => {
  const skippedSummary = await conformance(() => createTestDriver());
  expect(skippedSummary.failed).toBe(0);
  expect(skippedSummary.passed).toBe(22);
  expect(skippedSummary.skipped.some((s) => s.includes("parentSession"))).toBe(true);

  const verifiedSummary = await conformance(() => createTestDriver(), {
    readParentSession: (driver, _host, ref) => driver.readParentSession(ref),
  });
  expect(verifiedSummary.failed).toBe(0);
  expect(verifiedSummary.passed).toBe(23);
  expect(verifiedSummary.skipped.some((s) => s.includes("parentSession"))).toBe(false);
});

test("conformance rejects a driver that ignores parentSession in window mode", async () => {
  await expect(conformance(() => {
    const driver = createTestDriver();
    return {
      ...driver,
      open(host, opts) {
        if (opts.mode === "window") {
          const { parentSession: _ignored, ...rest } = opts;
          return driver.open(host, rest);
        }
        return driver.open(host, opts);
      },
    };
  }, {
    readParentSession: (driver, _host, ref) => driver.readParentSession(ref),
  })).rejects.toThrow(/open honors parentSession/);
});

test("conformance rejects a driver that allows non-empty parentSession in session mode and closes the leaked ref", async () => {
  let leakedDriver = null;
  let leakedRef = null;
  await expect(conformance(() => {
    const driver = createTestDriver();
    return {
      ...driver,
      async open(host, opts) {
        if (opts.mode === "session" && opts.parentSession) {
          const { parentSession: _ignored, ...rest } = opts;
          const ref = await driver.open(host, rest);
          leakedDriver = driver;
          leakedRef = ref;
          return ref;
        }
        return driver.open(host, opts);
      },
    };
  }, {
    readParentSession: (driver, _host, ref) => driver.readParentSession(ref),
  })).rejects.toThrow(/open honors parentSession/);
  expect(leakedRef).not.toBeNull();
  expect(await leakedDriver.alive(leakedRef)).toBe(false);
});

test("conformance rejects a driver that interpolates shell metacharacters in parentSession", async () => {
  await expect(conformance(() => {
    const driver = createTestDriver();
    return {
      ...driver,
      open(host, opts) {
        if (opts.mode === "window" && typeof opts.parentSession === "string") {
          const mangled = opts.parentSession.replaceAll("$(echo x)", "x");
          return driver.open(host, { ...opts, parentSession: mangled });
        }
        return driver.open(host, opts);
      },
    };
  }, {
    readParentSession: (driver, _host, ref) => driver.readParentSession(ref),
  })).rejects.toThrow(/without shell interpolation/);
});

test("conformance rejects a driver that coerces parentSession: null to the string \"null\"", async () => {
  await expect(conformance(() => {
    const driver = createTestDriver();
    return {
      ...driver,
      open(host, opts) {
        if (opts.mode === "window" && opts.parentSession === null) {
          return driver.open(host, { ...opts, parentSession: "null" });
        }
        return driver.open(host, opts);
      },
    };
  }, {
    readParentSession: (driver, _host, ref) => driver.readParentSession(ref),
  })).rejects.toThrow(/parentSession: null must keep default session behavior/);
});

test("conformance rejects a sticky driver that routes omitted or null parentSession to the last named session", async () => {
  await expect(conformance(() => {
    const driver = createTestDriver();
    let lastNamed = null;
    return {
      ...driver,
      open(host, opts) {
        if (opts.mode === "window") {
          if (typeof opts.parentSession === "string" && opts.parentSession.length > 0) {
            lastNamed = opts.parentSession;
          } else if (lastNamed !== null) {
            return driver.open(host, { ...opts, parentSession: lastNamed });
          }
        }
        return driver.open(host, opts);
      },
    };
  }, {
    readParentSession: (driver, _host, ref) => driver.readParentSession(ref),
  })).rejects.toThrow(/omitting parentSession must keep default session behavior/);
});

test("conformance verifies parentSession instance id reuse when readParentSession returns { name, id }", async () => {
  const idsByName = new Map();
  let nextId = 0;
  const passing = await conformance(() => createTestDriver(), {
    readParentSession: (driver, _host, ref) => {
      const name = driver.readParentSession(ref);
      if (name === null) return { name: null, id: null };
      let id = idsByName.get(name);
      if (!id) {
        id = `$${++nextId}`;
        idsByName.set(name, id);
      }
      return { name, id };
    },
  });
  expect(passing.failed).toBe(0);
  expect(passing.passed).toBe(23);

  let duplicateSeq = 0;
  await expect(conformance(() => createTestDriver(), {
    readParentSession: (driver, _host, ref) => {
      const name = driver.readParentSession(ref);
      if (name === null) return { name: null, id: null };
      return { name, id: `$${++duplicateSeq}` };
    },
  })).rejects.toThrow(/reuse the existing parentSession instance/);
});

test("createTestDriver resolves parentSession defaults, reuse, lifecycle, and validation", async () => {
  const driver = createTestDriver({
    defaultSession: "configured-default",
    callerSession: "caller-session",
  });
  const baseWin = {
    cwd: process.cwd(),
    mode: "window",
    focus: false,
    windows: [{ panes: [{ run: "agent", agent: true }] }],
  };

  const fromDefaultOmitted = await driver.open(null, { ...baseWin, name: "win-default-omitted" });
  const fromDefaultNull = await driver.open(null, { ...baseWin, name: "win-default-null", parentSession: null });
  expect(driver.readParentSession(fromDefaultOmitted)).toBe("configured-default");
  expect(driver.readParentSession(fromDefaultNull)).toBe("configured-default");
  expect(driver.hasParentSession(null, "configured-default")).toBe(true);

  const overrideRef = await driver.open(null, { ...baseWin, name: "win-override", parentSession: "custom-parent" });
  expect(driver.readParentSession(overrideRef)).toBe("custom-parent");
  expect(driver.hasParentSession(null, "custom-parent")).toBe(true);

  driver.setDefaultSession(null);
  const fromCaller = await driver.open(null, { ...baseWin, name: "win-caller" });
  expect(driver.readParentSession(fromCaller)).toBe("caller-session");
  expect(driver.hasParentSession(null, "caller-session")).toBe(true);

  const sharedName = "shared-parent";
  expect(driver.hasParentSession(null, sharedName)).toBe(false);
  const firstRef = await driver.open(null, { ...baseWin, name: "shared-1", parentSession: sharedName });
  const secondRef = await driver.open(null, { ...baseWin, name: "shared-2", parentSession: sharedName });
  expect(driver.hasParentSession(null, sharedName)).toBe(true);
  expect(driver.readParentSession(firstRef)).toBe(sharedName);
  expect(driver.readParentSession(secondRef)).toBe(sharedName);

  await driver.close(firstRef);
  expect(await driver.alive(firstRef)).toBe(false);
  expect(driver.readParentSession(firstRef)).toBeNull();
  expect(await driver.alive(secondRef)).toBe(true);
  expect(driver.readParentSession(secondRef)).toBe(sharedName);

  let sessionErr;
  try {
    await driver.open(null, {
      ...baseWin,
      name: "bad-session-mode",
      mode: "session",
      parentSession: sharedName,
    });
  } catch (err) {
    sessionErr = err;
  }
  expect(sessionErr).toBeInstanceOf(LaneError);
  expect(sessionErr.kind).toBe("error");

  for (const invalid of [42, {}, true]) {
    let typeErr;
    try {
      await driver.open(null, {
        ...baseWin,
        name: "bad-parent-type",
        parentSession: invalid,
      });
    } catch (err) {
      typeErr = err;
    }
    expect(typeErr).toBeInstanceOf(LaneError);
    expect(typeErr.kind).toBe("error");
  }
});

test("createTestDriver isolates parentSessions between null host and literal \"local\" host", async () => {
  const driver = createTestDriver();
  const baseWin = {
    cwd: process.cwd(),
    mode: "window",
    focus: false,
    windows: [{ panes: [{ run: "agent", agent: true }] }],
  };

  await driver.open(null, { ...baseWin, name: "null-host-win", parentSession: "shared" });
  expect(driver.hasParentSession(null, "shared")).toBe(true);
  expect(driver.hasParentSession("local", "shared")).toBe(false);

  await driver.open("local", { ...baseWin, name: "local-host-win", parentSession: "remote-named-local" });
  expect(driver.hasParentSession("local", "remote-named-local")).toBe(true);
  expect(driver.hasParentSession(null, "remote-named-local")).toBe(false);
});

test("createTestDriver registers mode: session as parentSession and cascades close to child windows", async () => {
  const driver = createTestDriver();
  const base = {
    cwd: process.cwd(),
    focus: false,
    windows: [{ panes: [{ run: "agent", agent: true }] }],
  };

  const ownerRef = await driver.open(null, { ...base, name: "existing", mode: "session" });
  expect(driver.hasParentSession(null, "existing")).toBe(true);

  const child1 = await driver.open(null, { ...base, name: "child-1", mode: "window", parentSession: "existing" });
  const child2 = await driver.open(null, { ...base, name: "child-2", mode: "window", parentSession: "existing" });
  expect(driver.readParentSession(child1)).toBe("existing");
  expect(driver.readParentSession(child2)).toBe("existing");

  await driver.close(child1);
  expect(await driver.alive(child1)).toBe(false);
  expect(driver.readParentSession(child1)).toBeNull();
  expect(await driver.alive(child2)).toBe(true);
  expect(driver.readParentSession(child2)).toBe("existing");
  expect(await driver.alive(ownerRef)).toBe(true);
  expect(driver.hasParentSession(null, "existing")).toBe(true);

  await driver.close(ownerRef);
  expect(await driver.alive(ownerRef)).toBe(false);
  expect(await driver.alive(child2)).toBe(false);
  expect(driver.readParentSession(child2)).toBeNull();
  expect(driver.hasParentSession(null, "existing")).toBe(false);
});

test("formatNodeRun quotes PowerShell and POSIX node -e invocations", () => {
  expect(formatNodeRun("C:\\Program Files\\bun.exe", "console.log('hi')", true)).toBe(
    "& 'C:\\Program Files\\bun.exe' -e 'console.log(''hi'')'",
  );
  expect(formatNodeRun("/usr/bin/node", "console.log('hi')", false)).toBe(
    `'/usr/bin/node' -e 'console.log('"'"'hi'"'"')'`,
  );
});

test("conformance stayAliveReadyMarker waits for capture marker before sending", async () => {
  let sendBeforeReady = false;
  const summary = await conformance(
    () => {
      const driver = createTestDriver();
      const readyAfter = new Map();
      const stayAliveRefs = new Set();
      return {
        ...driver,
        async open(host, opts) {
          const ref = await driver.open(host, opts);
          readyAfter.set(ref, 0);
          if (opts.windows.some((w) => w.panes.some((p) => p.run === "stay-alive-probe"))) {
            stayAliveRefs.add(ref);
          }
          return ref;
        },
        async capture(ref, opts) {
          const raw = await driver.capture(ref, opts);
          const count = (readyAfter.get(ref) ?? 0) + 1;
          readyAfter.set(ref, count);
          if (opts?.lines !== undefined) return raw;
          if (stayAliveRefs.has(ref) && count === 1) throw new Error("transient capture failure");
          return count >= 3 ? `${raw}\n__READY_MARKER__\n` : raw;
        },
        async send(ref, text, opts) {
          if (stayAliveRefs.has(ref) && (readyAfter.get(ref) ?? 0) < 3) sendBeforeReady = true;
          return driver.send(ref, text, opts);
        },
      };
    },
    { stayAliveRun: "stay-alive-probe", stayAliveReadyMarker: "__READY_MARKER__" },
  );
  expect(summary.failed).toBe(0);
  expect(sendBeforeReady).toBe(false);
});
