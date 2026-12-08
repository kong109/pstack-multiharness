import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { conformance } from "../plugins/pstack/skills/lane/scripts/lib/drivers/contract.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";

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

test("opaque window refs, delayed startup and watch lasting until abort satisfy the contract", async () => {
  let checkedWindowFocus = false;
  let delayedStatus = false;
  const summary = await conformance(() => {
    const driver = createTestDriver({ id: "rex", reportsState: false });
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
