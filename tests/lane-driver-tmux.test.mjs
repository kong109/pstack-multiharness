import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { assertDriver, conformance } from "../plugins/pstack/skills/lane/scripts/lib/drivers/contract.mjs";
import { loadDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/index.mjs";
import { createDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/tmux.mjs";
import { LaneError } from "../plugins/pstack/skills/lane/scripts/lib/errors.mjs";

const HAS_TMUX = spawnSync("tmux", ["-V"], { encoding: "utf8" }).status === 0;
const HAS_NODE = spawnSync("node", ["-v"], { encoding: "utf8" }).status === 0;
const REAL_TMUX_SKIP_REASON = "tmux binary is not installed on PATH";
const DRIVER_MODULE_URL = pathToFileURL(
  join(import.meta.dir, "../plugins/pstack/skills/lane/scripts/lib/drivers/tmux.mjs"),
).href;
const E = "4210-1700000123";

/** @type {string[]} */
const tempDirs = [];

async function makeTempDir(prefix = "lane-tmux-test-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

/**
 * @param {(argv: string[], opts: Record<string, unknown>, index: number) => ({ code?: number, stdout?: string, stderr?: string } | Promise<{ code?: number, stdout?: string, stderr?: string }>)} handler
 */
function makeFakeRunner(handler) {
  /** @type {Array<{ argv: string[], opts: Record<string, unknown> }>} */
  const calls = [];
  const run = async (argv, opts = {}) => {
    const idx = calls.length;
    calls.push({ argv: [...argv], opts });
    const out = await handler(argv, opts, idx);
    return {
      code: out?.code ?? 0,
      stdout: out?.stdout ?? "",
      stderr: out?.stderr ?? "",
    };
  };
  return { calls, run };
}

/**
 * @param {string} socket
 */
function killAndVerifyProbeSocket(socket) {
  spawnSync("tmux", ["-L", socket, "kill-server"], { encoding: "utf8" });
  const check = spawnSync("tmux", ["-L", socket, "list-sessions"], { encoding: "utf8" });
  expect(check.status).not.toBe(0);
  if (typeof process.getuid === "function") {
    const baseDir = process.env.TMUX_TMPDIR || "/tmp";
    rmSync(join(baseDir, `tmux-${process.getuid()}`, socket), { force: true });
  }
}

/**
 * @param {() => boolean | Promise<boolean>} pred
 * @param {number} [timeoutMs]
 */
async function waitUntil(pred, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return true;
    await new Promise((r) => setTimeout(r, 30));
  }
  return Boolean(await pred());
}

describe("tmux driver: contract loading and local-only boundary", () => {
  test("loadDriver('tmux') returns a valid LaneDriver with id 'tmux'", async () => {
    const driver = await loadDriver("tmux");
    assertDriver(driver);
    expect(driver.id).toBe("tmux");
    expect(driver.reportsState("claude")).toBe(false);
    expect(driver.reportsState("codex")).toBe(false);
    expect(driver.reportsState("unknown")).toBe(false);
  });

  test("available(null) invokes ['tmux', '-V'] without -L and available(remote) returns false without spawning", async () => {
    const okFake = makeFakeRunner(() => ({ code: 0, stdout: "tmux 3.4\n" }));
    const driverOk = createDriver({ run: okFake.run, socket: "ignored-for-version" });
    expect(await driverOk.available("remote-host")).toBe(false);
    expect(okFake.calls).toEqual([]);

    expect(await driverOk.available(null)).toBe(true);
    expect(okFake.calls).toEqual([{ argv: ["tmux", "-V"], opts: {} }]);

    const failFake = makeFakeRunner(() => ({ code: 1, stderr: "not found" }));
    expect(await createDriver({ run: failFake.run }).available(null)).toBe(false);

    const throwDriver = createDriver({
      run: async () => {
        throw new LaneError("error", "ENOENT");
      },
    });
    expect(await throwDriver.available(null)).toBe(false);
  });

  test("local-only methods refuse non-null host with LaneError('error') mentioning --mux", async () => {
    const fake = makeFakeRunner(() => ({ code: 0 }));
    const driver = createDriver({ run: fake.run });

    const ops = [
      () => driver.exec("linux-box", ["echo", "hi"], {}),
      () => driver.put("linux-box", "/tmp/a", "/tmp/b"),
      () => driver.epoch("linux-box"),
      () => driver.find("linux-box", "lane-1"),
      () => driver.adopt("linux-box", "%1"),
      () =>
        driver.open("linux-box", {
          name: "lane-1",
          cwd: "/tmp",
          mode: "window",
          focus: false,
          windows: [{ panes: [{ run: "echo hi" }] }],
        }),
    ];

    for (const op of ops) {
      let caught = null;
      try {
        await op();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(LaneError);
      expect(caught.kind).toBe("error");
      expect(caught.message).toContain("local lanes only");
      expect(caught.message).toContain("--mux");
      expect(caught.message).toContain("linux-box");
    }
    expect(fake.calls).toEqual([]);
  });
});

describe("tmux driver: exec and put", () => {
  test("exec forwards argv, cwd, env, timeoutMs directly without shell and validates argv", async () => {
    const fake = makeFakeRunner(() => ({ code: 0, stdout: "ok\n", stderr: "" }));
    const driver = createDriver({ run: fake.run });

    const res = await driver.exec(null, ["git", "status", "--porcelain"], {
      cwd: "/repo",
      env: { FOO: "bar" },
      timeoutMs: 5000,
    });
    expect(res).toEqual({ code: 0, stdout: "ok\n", stderr: "" });
    expect(fake.calls).toEqual([
      {
        argv: ["git", "status", "--porcelain"],
        opts: { cwd: "/repo", env: { FOO: "bar" }, timeoutMs: 5000 },
      },
    ]);

    for (const bad of [[], [""], ["ok", "bad\0arg"]]) {
      let caught = null;
      try {
        await driver.exec(null, bad, {});
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(LaneError);
      expect(caught.kind).toBe("error");
    }
  });

  test("real exec returns failure code 1 (not 124) on timeoutMs and merges env", async () => {
    const driver = createDriver({ env: { ...process.env, BASE_VAR: "from-base" } });
    const res = await driver.exec(
      null,
      [process.execPath, "-e", "process.stdout.write(process.env.BASE_VAR + ':' + process.env.CALL_VAR)"],
      { env: { CALL_VAR: "from-call" } },
    );
    expect(res.code).toBe(0);
    expect(res.stdout).toBe("from-base:from-call");

    const timed = await driver.exec(null, [process.execPath, "-e", "setTimeout(() => {}, 5000)"], { timeoutMs: 50 });
    expect(timed.code).toBe(1);
    expect(timed.stderr).toContain("timed out after 50ms");
  });

  test("put atomically copies local file, creates parent dirs, preserves mode, and replaces existing file", async () => {
    const dir = await makeTempDir();
    const src = join(dir, "script.sh");
    const dst = join(dir, "nested", "deep", "script.sh");
    await writeFile(src, "#!/bin/sh\necho v1\n", "utf8");
    await chmod(src, 0o755);

    const driver = createDriver();
    await driver.put(null, src, dst);
    expect(await readFile(dst, "utf8")).toBe("#!/bin/sh\necho v1\n");
    expect((await stat(dst)).mode & 0o777).toBe(0o755);

    await writeFile(src, "#!/bin/sh\necho v2\n", "utf8");
    await driver.put(null, src, dst);
    expect(await readFile(dst, "utf8")).toBe("#!/bin/sh\necho v2\n");

    let caught = null;
    try {
      await driver.put(null, join(dir, "missing.txt"), dst);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(LaneError);
    expect(caught.kind).toBe("error");
  });
});

describe("tmux driver: epoch, find, and adopt", () => {
  test("epoch queries server pid and start_time and returns null when server is down", async () => {
    const fake = makeFakeRunner((argv) => {
      if (argv[1] === "display-message") return { code: 0, stdout: "4210\t1700000123\n" };
      return { code: 1 };
    });
    const driver = createDriver({ run: fake.run });
    expect(await driver.epoch(null)).toBe("4210:1700000123");
    expect(fake.calls[0].argv).toEqual(["tmux", "display-message", "-p", "#{pid}\t#{start_time}"]);

    const down = makeFakeRunner(() => ({ code: 1, stderr: "no server running" }));
    expect(await createDriver({ run: down.run }).epoch(null)).toBeNull();

    const malformed = makeFakeRunner(() => ({ code: 0, stdout: "\t\n" }));
    expect(await createDriver({ run: malformed.run }).epoch(null)).toBeNull();
  });

  test("find matches exact session name, exact window name (preferring caller session), rejects prefix matches", async () => {
    const listing = [
      `${E}\t$1\twr-alpha\t@1\tmain\t%1\t0\t1`,
      `${E}\t$1\twr-alpha\t@2\twork\t%2\t1\t0`,
      `${E}\t$1\twr-alpha\t@2\twork\t%3\t1\t1`,
      `${E}\t$2\tother\t@3\tshared\t%4\t1\t1`,
      `${E}\t$3\tcaller-sess\t@4\tshared\t%5\t0\t0`,
      `${E}\t$3\tcaller-sess\t@4\tshared\t%6\t0\t1`,
      `${E}\t$4\tdot_name\t@5\twin\t%7\t1\t1`,
    ].join("\n");

    const fake = makeFakeRunner((argv) => {
      if (argv[1] === "list-panes") return { code: 0, stdout: `${listing}\n` };
      if (argv[1] === "display-message") {
        return { code: 0, stdout: "$3\tcaller-sess\t@9\thome\t1\n" };
      }
      return { code: 1 };
    });
    const driver = createDriver({
      run: fake.run,
      env: { TMUX: "/tmp/tmux-1000/default,1,0", TMUX_PANE: "%9" },
    });

    expect(await driver.find(null, "wr-alpha")).toBe(`tmux:session:$1:%3:${E}`);
    expect(fake.calls[0].argv).toEqual([
      "tmux",
      "list-panes",
      "-a",
      "-F",
      "#{pid}-#{start_time}\t#{session_id}\t#{session_name}\t#{window_id}\t#{window_name}\t#{pane_id}\t#{window_active}\t#{pane_active}",
    ]);

    expect(await driver.find(null, "shared")).toBe(`tmux:window:@4:%6:${E}`);
    expect(await driver.find(null, "dot.name")).toBe(`tmux:session:$4:%7:${E}`);
    expect(await driver.find(null, "wr-alp")).toBeNull();
    expect(await driver.find(null, "shar")).toBeNull();
    expect(await driver.find(null, "")).toBeNull();
    expect(await driver.find(null, "nonexistent")).toBeNull();
  });

  test("adopt resolves %N, @N, $N with server epoch and returns null for invalid or missing ids", async () => {
    const listing = [
      `${E}\t$1\t@1\t%1\t0\t1`,
      `${E}\t$1\t@2\t%2\t1\t0`,
      `${E}\t$1\t@2\t%3\t1\t1`,
    ].join("\n");
    const fake = makeFakeRunner(() => ({ code: 0, stdout: `${listing}\n` }));
    const driver = createDriver({ run: fake.run });

    expect(await driver.adopt(null, "%2")).toBe(`tmux:pane:%2:%2:${E}`);
    expect(fake.calls[0].argv).toEqual([
      "tmux",
      "list-panes",
      "-a",
      "-F",
      "#{pid}-#{start_time}\t#{session_id}\t#{window_id}\t#{pane_id}\t#{window_active}\t#{pane_active}",
    ]);
    expect(await driver.adopt(null, "@2")).toBe(`tmux:window:@2:%3:${E}`);
    expect(await driver.adopt(null, "$1")).toBe(`tmux:session:$1:%3:${E}`);
    expect(await driver.adopt(null, "%99")).toBeNull();
    expect(await driver.adopt(null, "@99")).toBeNull();
    expect(await driver.adopt(null, "$99")).toBeNull();
    expect(await driver.adopt(null, "bad-id")).toBeNull();
  });

  test("adopt('%N') returns pane-scoped ref so isCurrent excludes sibling panes and close kills only that pane", async () => {
    const listing = [
      `${E}\t$1\t@2\t%2\t1\t0`,
      `${E}\t$1\t@2\t%3\t1\t1`,
    ].join("\n");
    const makeEnvDriver = (callerPane) => {
      const fake = makeFakeRunner((argv) => {
        if (argv[1] === "list-panes") return { code: 0, stdout: `${listing}\n` };
        if (argv[1] === "display-message" && argv.includes("#{pid}-#{start_time}")) {
          return { code: 0, stdout: `${E}\n` };
        }
        if (argv[1] === "display-message") {
          return { code: 0, stdout: `${E}\t$1\t@2\t${callerPane}\n` };
        }
        return { code: 0 };
      });
      const driver = createDriver({
        run: fake.run,
        env: { TMUX: "/tmp/tmux-1000/default,1,0", TMUX_PANE: callerPane },
      });
      return { fake, driver };
    };

    const inPane2 = makeEnvDriver("%2");
    const inPane3 = makeEnvDriver("%3");

    const adoptedPane = await inPane2.driver.adopt(null, "%2");
    const adoptedWindow = await inPane2.driver.adopt(null, "@2");
    expect(adoptedPane).toBe(`tmux:pane:%2:%2:${E}`);
    expect(adoptedWindow).toBe(`tmux:window:@2:%3:${E}`);

    expect(await inPane2.driver.isCurrent(adoptedPane)).toBe(true);
    expect(await inPane3.driver.isCurrent(adoptedPane)).toBe(false);
    expect(await inPane2.driver.isCurrent(adoptedWindow)).toBe(true);
    expect(await inPane3.driver.isCurrent(adoptedWindow)).toBe(true);

    await inPane2.driver.close(adoptedPane);
    expect(inPane2.fake.calls.at(-1)?.argv).toEqual(["tmux", "kill-pane", "-t", "%2"]);

    await inPane2.driver.close(adoptedWindow);
    expect(inPane2.fake.calls.at(-1)?.argv).toEqual(["tmux", "kill-window", "-t", "@2"]);
  });
});

describe("tmux driver: open variants, escaping, env isolation, and retries", () => {
  test("window mode inside tmux with after: 'current' (-a), after: 'last' (rightmost), focus true/false", async () => {
    const makeEnvDriver = () => {
      const fake = makeFakeRunner((argv) => {
        if (argv[1] === "display-message" && argv.some((a) => a.includes("#{automatic-rename}"))) {
          return { code: 0, stdout: "$1\tdev\t@2\teditor\t0\n" };
        }
        if (argv[1] === "list-windows") return { code: 0, stdout: "0\n8\n" };
        if (argv[1] === "new-window") return { code: 0, stdout: `${E}\t$1\t@5\t%10\n` };
        if (argv[1] === "capture-pane") return { code: 0, stdout: "$ \n" };
        if (argv[1] === "display-message" && argv.some((a) => a.includes("#{pane_current_command}"))) {
          return { code: 0, stdout: "99999999\tbash\n" };
        }
        return { code: 0 };
      });
      const driver = createDriver({
        run: fake.run,
        env: { TMUX: "/tmp/tmux,1,0", TMUX_PANE: "%2", SHELL: "/bin/bash" },
      });
      return { fake, driver };
    };

    const a = makeEnvDriver();
    const refCurrent = await a.driver.open(null, {
      name: "wr-feat",
      cwd: "/work/feat",
      mode: "window",
      after: "current",
      focus: true,
      windows: [{ panes: [{ run: "echo hi", agent: true }] }],
    });
    expect(refCurrent).toBe(`tmux:window:@5:%10:${E}`);
    expect(a.fake.calls.map((c) => c.argv)).toEqual([
      [
        "tmux",
        "display-message",
        "-p",
        "-t",
        "%2",
        "#{session_id}\t#{session_name}\t#{window_id}\t#{window_name}\t#{automatic-rename}",
      ],
      [
        "tmux",
        "new-window",
        "-d",
        "-a",
        "-t",
        "@2",
        "-n",
        "wr-feat",
        "-c",
        "/work/feat",
        "-P",
        "-F",
        "#{pid}-#{start_time}\t#{session_id}\t#{window_id}\t#{pane_id}",
        "--",
        "env",
        "--",
        "/bin/bash",
      ],
      ["tmux", "capture-pane", "-p", "-t", "%10"],
      ["tmux", "display-message", "-p", "-t", "%10", "#{pane_pid}\t#{pane_current_command}"],
      ["tmux", "send-keys", "-t", "%10", "-l", "--", "echo hi"],
      ["tmux", "send-keys", "-t", "%10", "Enter"],
      ["tmux", "select-window", "-t", "@5"],
      ["tmux", "select-pane", "-t", "%10"],
    ]);

    const b = makeEnvDriver();
    const refLast = await b.driver.open(null, {
      name: "wr-bg",
      cwd: "/work/bg",
      mode: "window",
      after: "last",
      focus: false,
      windows: [{ panes: [{ argv: ["claude", "--continue"], agent: true }] }],
    });
    expect(refLast).toBe(`tmux:window:@5:%10:${E}`);
    expect(b.fake.calls.map((c) => c.argv)).toEqual([
      [
        "tmux",
        "display-message",
        "-p",
        "-t",
        "%2",
        "#{session_id}\t#{session_name}\t#{window_id}\t#{window_name}\t#{automatic-rename}",
      ],
      ["tmux", "list-windows", "-t", "$1", "-F", "#{window_index}"],
      [
        "tmux",
        "new-window",
        "-d",
        "-a",
        "-t",
        "$1:8",
        "-n",
        "wr-bg",
        "-c",
        "/work/bg",
        "-P",
        "-F",
        "#{pid}-#{start_time}\t#{session_id}\t#{window_id}\t#{pane_id}",
        "--",
        "claude",
        "--continue",
      ],
    ]);

    let multiWinIdx = 0;
    const fakeMulti = makeFakeRunner((argv) => {
      if (argv[1] === "display-message") return { code: 0, stdout: "$1\tdev\t@2\teditor\t0\n" };
      if (argv[1] === "list-windows") return { code: 0, stdout: "0\n8\n" };
      if (argv[1] === "new-window") {
        multiWinIdx++;
        return { code: 0, stdout: `${E}\t$1\t@${10 + multiWinIdx}\t%${20 + multiWinIdx}\n` };
      }
      return { code: 0 };
    });
    const multiDriver = createDriver({
      run: fakeMulti.run,
      env: { TMUX: "/tmp/tmux,1,0", TMUX_PANE: "%2" },
    });
    await multiDriver.open(null, {
      name: "wr-multi-last",
      cwd: "/work/bg",
      mode: "window",
      after: "last",
      focus: false,
      windows: [
        { panes: [{ argv: ["/bin/sleep", "60"], agent: true }] },
        { name: "extra", panes: [{ argv: ["/bin/sleep", "60"] }] },
      ],
    });
    const newWinCalls = fakeMulti.calls.filter((c) => c.argv[1] === "new-window").map((c) => c.argv);
    expect(newWinCalls[0].slice(0, 6)).toEqual(["tmux", "new-window", "-d", "-a", "-t", "$1:8"]);
    expect(newWinCalls[1].slice(0, 6)).toEqual(["tmux", "new-window", "-d", "-a", "-t", "@11"]);
  });

  test("argv with '=' in program path routes through /bin/sh -c 'exec \"$@\"' _ instead of breaking env(1)", async () => {
    const fake = makeFakeRunner((argv) => {
      if (argv[1] === "new-session") return { code: 0, stdout: `${E}\t$1\t@1\t%1\n` };
      return { code: 0 };
    });
    const driver = createDriver({ run: fake.run, env: {} });

    await driver.open(null, {
      name: "eq-single",
      cwd: "/tmp",
      mode: "session",
      focus: false,
      windows: [{ panes: [{ argv: ["/x/tool=v2/agent.sh"] }] }],
    });
    await driver.open(null, {
      name: "eq-env",
      cwd: "/tmp",
      mode: "session",
      focus: false,
      windows: [{ panes: [{ argv: ["/x/tool=v2/agent.sh", "c;"], env: { FOO: "1;" } }] }],
    });
    await driver.open(null, {
      name: "eq-direct",
      cwd: "/tmp",
      mode: "session",
      focus: false,
      windows: [{ panes: [{ argv: ["/x/tool=v2/agent.sh", "c"] }] }],
    });

    const newSessTail = (idx) => {
      const argv = fake.calls[idx].argv;
      return argv.slice(argv.indexOf("--") + 1);
    };
    expect(newSessTail(0)).toEqual(["/bin/sh", "-c", 'exec "$@"', "_", "/x/tool=v2/agent.sh"]);
    expect(newSessTail(1)).toEqual([
      "env",
      "--",
      "FOO=1\\;",
      "/bin/sh",
      "-c",
      'exec "$@"',
      "_",
      "/x/tool=v2/agent.sh",
      "c\\;",
    ]);
    expect(newSessTail(2)).toEqual(["/x/tool=v2/agent.sh", "c"]);
  });

  test("window mode outside tmux falls back to detached session and skips caller focus even when focus: true", async () => {
    const fake = makeFakeRunner((argv) => {
      if (argv[1] === "new-session") return { code: 0, stdout: `${E}\t$7\t@8\t%9\n` };
      return { code: 0 };
    });
    const driver = createDriver({ run: fake.run, env: { SHELL: "/bin/zsh" } });

    const ref = await driver.open(null, {
      name: "wr-detached",
      cwd: "/work/det",
      mode: "window",
      focus: true,
      windows: [{ panes: [{ argv: ["node", "-v"] }] }],
    });

    expect(ref).toBe(`tmux:session:$7:%9:${E}`);
    expect(fake.calls.map((c) => c.argv)).toEqual([
      [
        "tmux",
        "new-session",
        "-d",
        "-s",
        "wr-detached",
        "-c",
        "/work/det",
        "-P",
        "-F",
        "#{pid}-#{start_time}\t#{session_id}\t#{window_id}\t#{pane_id}",
        "--",
        "node",
        "-v",
      ],
    ]);
  });

  test("session mode passes per-pane env via env -- (never new-session -e), wraps single-element argv, escapes trailing ';', handles splits, zoom, and switch-client", async () => {
    let splitSeq = 0;
    const fake = makeFakeRunner((argv) => {
      if (argv[1] === "display-message" && argv.some((a) => a.includes("#{automatic-rename}"))) {
        return { code: 0, stdout: "$0\torigin\t@0\tctrl\t1\n" };
      }
      if (argv[1] === "new-session") return { code: 0, stdout: `${E}\t$2\t@10\t%20\n` };
      if (argv[1] === "new-window") return { code: 0, stdout: `${E}\t$2\t@11\t%23\n` };
      if (argv[1] === "split-window") {
        splitSeq++;
        return { code: 0, stdout: `${E}\t%${20 + splitSeq}\n` };
      }
      return { code: 0 };
    });
    const driver = createDriver({
      run: fake.run,
      env: { TMUX: "/tmp/tmux,1,0", TMUX_PANE: "%0", SHELL: "/bin/bash" },
    });

    const ref = await driver.open(null, {
      name: "my.lane:1",
      cwd: "/work/s",
      env: { SHARED: "1", OVERRIDE: "base" },
      mode: "session",
      focus: true,
      windows: [
        {
          name: "code",
          panes: [
            { argv: ["/path/with space/vim"], name: "editor", env: { OVERRIDE: "pane0;", ONLY0: "x" } },
            { argv: ["ignored-no-split"] },
            { argv: ["tail", "-f", "log;"], split: "horizontal", percentage: 40, name: "logs" },
            { argv: ["htop"], split: "vertical", size: 15, target: 0, zoom: true },
          ],
        },
        {
          name: "agent",
          panes: [{ argv: ["claude"], agent: true, focus: true }],
        },
      ],
    });

    expect(ref).toBe(`tmux:session:$2:%23:${E}`);
    expect(fake.calls.map((c) => c.argv)).toEqual([
      [
        "tmux",
        "display-message",
        "-p",
        "-t",
        "%0",
        "#{session_id}\t#{session_name}\t#{window_id}\t#{window_name}\t#{automatic-rename}",
      ],
      [
        "tmux",
        "new-session",
        "-d",
        "-s",
        "my_lane_1",
        "-n",
        "code",
        "-c",
        "/work/s",
        "-P",
        "-F",
        "#{pid}-#{start_time}\t#{session_id}\t#{window_id}\t#{pane_id}",
        "--",
        "env",
        "--",
        "SHARED=1",
        "OVERRIDE=pane0\\;",
        "ONLY0=x",
        "/path/with space/vim",
      ],
      ["tmux", "select-pane", "-t", "%20", "-T", "editor"],
      [
        "tmux",
        "split-window",
        "-d",
        "-h",
        "-l",
        "40%",
        "-t",
        "%20",
        "-c",
        "/work/s",
        "-P",
        "-F",
        "#{pid}-#{start_time}\t#{pane_id}",
        "--",
        "env",
        "--",
        "SHARED=1",
        "OVERRIDE=base",
        "tail",
        "-f",
        "log\\;",
      ],
      ["tmux", "select-pane", "-t", "%21", "-T", "logs"],
      [
        "tmux",
        "split-window",
        "-d",
        "-v",
        "-l",
        "15",
        "-t",
        "%20",
        "-c",
        "/work/s",
        "-P",
        "-F",
        "#{pid}-#{start_time}\t#{pane_id}",
        "--",
        "env",
        "--",
        "SHARED=1",
        "OVERRIDE=base",
        "htop",
      ],
      ["tmux", "select-pane", "-t", "%22"],
      ["tmux", "resize-pane", "-Z", "-t", "%22"],
      [
        "tmux",
        "new-window",
        "-d",
        "-t",
        "$2:",
        "-n",
        "agent",
        "-c",
        "/work/s",
        "-P",
        "-F",
        "#{pid}-#{start_time}\t#{session_id}\t#{window_id}\t#{pane_id}",
        "--",
        "env",
        "--",
        "SHARED=1",
        "OVERRIDE=base",
        "claude",
      ],
      ["tmux", "select-window", "-t", "@11"],
      ["tmux", "select-pane", "-t", "%23"],
      ["tmux", "switch-client", "-t", "$2"],
    ]);
  });

  test("later focus pane beats earlier zoom pane so zoom does not steal focus", async () => {
    const fake = makeFakeRunner((argv) => {
      if (argv[1] === "new-session") return { code: 0, stdout: `${E}\t$1\t@1\t%1\n` };
      if (argv[1] === "split-window") return { code: 0, stdout: `${E}\t%2\n` };
      return { code: 0 };
    });
    const driver = createDriver({ run: fake.run, env: {} });
    await driver.open(null, {
      name: "zoom-then-focus",
      cwd: "/tmp",
      mode: "session",
      focus: false,
      windows: [
        {
          panes: [
            { argv: ["/bin/sleep", "10"], zoom: true },
            { argv: ["/bin/sleep", "10"], focus: true, split: "horizontal" },
          ],
        },
      ],
    });
    expect(fake.calls.some((c) => c.argv[1] === "resize-pane")).toBe(false);
    expect(fake.calls.at(-1)?.argv).toEqual(["tmux", "select-pane", "-t", "%2"]);
  });

  test("new-session retries transient server-exit race and succeeds on retry", async () => {
    let attempts = 0;
    const sleeps = [];
    const fake = makeFakeRunner((argv) => {
      if (argv[1] === "new-session") {
        attempts++;
        if (attempts < 3) return { code: 1, stderr: "server exited unexpectedly\n" };
        return { code: 0, stdout: `${E}\t$1\t@1\t%1\n` };
      }
      return { code: 0 };
    });
    const driver = createDriver({
      run: fake.run,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      env: {},
    });
    const ref = await driver.open(null, {
      name: "retry-ok",
      cwd: "/tmp",
      mode: "session",
      focus: false,
      windows: [{ panes: [{ argv: ["/bin/sleep", "5"] }] }],
    });
    expect(ref).toBe(`tmux:session:$1:%1:${E}`);
    expect(attempts).toBe(3);
    expect(sleeps).toEqual([50, 100]);
  });

  test("group uses user-set window name, falls back to project on auto-rename, avoids session collision, reuses existing group session, and close kills only window", async () => {
    const runGroupCase = async ({ callerLine, hasSessionCode, project }) => {
      const fake = makeFakeRunner((argv) => {
        if (argv[1] === "display-message" && argv.includes("#{pid}-#{start_time}")) {
          return { code: 0, stdout: `${E}\n` };
        }
        if (argv[1] === "display-message") return { code: 0, stdout: `${callerLine}\n` };
        if (argv[1] === "has-session") return { code: hasSessionCode };
        if (argv[1] === "new-session") return { code: 0, stdout: `${E}\t$9\t@20\t%30\n` };
        if (argv[1] === "new-window") return { code: 0, stdout: `${E}\t$9\t@21\t%31\n` };
        return { code: 0 };
      });
      const driver = createDriver({
        run: fake.run,
        env: { TMUX: "/tmp/tmux,1,0", TMUX_PANE: "%1" },
      });
      const ref = await driver.open(null, {
        name: "wr-task",
        cwd: "/work/task",
        mode: "window",
        group: { project },
        focus: false,
        windows: [{ panes: [{ argv: ["claude"], agent: true }] }],
      });
      await driver.close(ref);
      return { ref, argvs: fake.calls.map((c) => c.argv) };
    };

    const userNamed = await runGroupCase({
      callerLine: "$1\tmain\t@1\tfeature-tab\t0",
      hasSessionCode: 1,
      project: "myrepo",
    });
    expect(userNamed.ref).toBe(`tmux:window:@20:%30:${E}`);
    expect(userNamed.argvs[1]).toEqual(["tmux", "has-session", "-t", "=feature-tab"]);
    expect(userNamed.argvs[2].slice(0, 7)).toEqual(["tmux", "new-session", "-d", "-s", "feature-tab", "-n", "wr-task"]);
    expect(userNamed.argvs.at(-1)).toEqual(["tmux", "kill-window", "-t", "@20"]);

    const autoNamedCollision = await runGroupCase({
      callerLine: "$1\tmyrepo\t@1\tbash\t1",
      hasSessionCode: 1,
      project: "myrepo",
    });
    expect(autoNamedCollision.argvs[1]).toEqual(["tmux", "has-session", "-t", "=myrepo (worktrees)"]);
    expect(autoNamedCollision.argvs[2].slice(0, 7)).toEqual([
      "tmux",
      "new-session",
      "-d",
      "-s",
      "myrepo (worktrees)",
      "-n",
      "wr-task",
    ]);

    const existingGroup = await runGroupCase({
      callerLine: "$1\tmain\t@1\tfeature-tab\t0",
      hasSessionCode: 0,
      project: "myrepo",
    });
    expect(existingGroup.ref).toBe(`tmux:window:@21:%31:${E}`);
    expect(existingGroup.argvs[1]).toEqual(["tmux", "has-session", "-t", "=feature-tab"]);
    expect(existingGroup.argvs[2].slice(0, 7)).toEqual(["tmux", "new-window", "-d", "-t", "=feature-tab:", "-n", "wr-task"]);
    expect(existingGroup.argvs.at(-1)).toEqual(["tmux", "kill-window", "-t", "@21"]);
  });

  test("parentSession creates missing session or reuses existing session with window scope, wins over group/caller, works outside tmux, and supports after: 'last'", async () => {
    const runParentCase = async ({ hasSessionCode, insideTmux, group, after }) => {
      const fake = makeFakeRunner((argv) => {
        if (argv[1] === "display-message" && argv.includes("#{pid}-#{start_time}")) {
          return { code: 0, stdout: `${E}\n` };
        }
        if (argv[1] === "display-message") return { code: 0, stdout: "$1\tcaller-sess\t@1\tcaller-win\t0\n" };
        if (argv[1] === "has-session") return { code: hasSessionCode };
        if (argv[1] === "list-windows") return { code: 0, stdout: "0\n6\n" };
        if (argv[1] === "new-session") return { code: 0, stdout: `${E}\t$9\t@20\t%30\n` };
        if (argv[1] === "new-window") return { code: 0, stdout: `${E}\t$9\t@21\t%31\n` };
        return { code: 0 };
      });
      const driver = createDriver({
        run: fake.run,
        env: insideTmux ? { TMUX: "/tmp/tmux,1,0", TMUX_PANE: "%1" } : {},
      });
      const ref = await driver.open(null, {
        name: "wr-child",
        cwd: "/work/child",
        mode: "window",
        parentSession: "team-parent",
        ...(group ? { group } : {}),
        ...(after ? { after } : {}),
        focus: false,
        windows: [{ panes: [{ argv: ["claude"], agent: true }] }],
      });
      await driver.close(ref);
      return { ref, argvs: fake.calls.map((c) => c.argv) };
    };

    const created = await runParentCase({ hasSessionCode: 1, insideTmux: true, group: { project: "ignored-proj" } });
    expect(created.ref).toBe(`tmux:window:@20:%30:${E}`);
    expect(created.argvs[1]).toEqual(["tmux", "has-session", "-t", "=team-parent"]);
    expect(created.argvs[2].slice(0, 7)).toEqual(["tmux", "new-session", "-d", "-s", "team-parent", "-n", "wr-child"]);
    expect(created.argvs.at(-1)).toEqual(["tmux", "kill-window", "-t", "@20"]);

    const reused = await runParentCase({ hasSessionCode: 0, insideTmux: true, group: { project: "ignored-proj" } });
    expect(reused.ref).toBe(`tmux:window:@21:%31:${E}`);
    expect(reused.argvs[1]).toEqual(["tmux", "has-session", "-t", "=team-parent"]);
    expect(reused.argvs[2].slice(0, 7)).toEqual(["tmux", "new-window", "-d", "-t", "=team-parent:", "-n", "wr-child"]);
    expect(reused.argvs.at(-1)).toEqual(["tmux", "kill-window", "-t", "@21"]);

    const outsideTmux = await runParentCase({ hasSessionCode: 1, insideTmux: false });
    expect(outsideTmux.ref).toBe(`tmux:window:@20:%30:${E}`);
    expect(outsideTmux.argvs[0]).toEqual(["tmux", "has-session", "-t", "=team-parent"]);
    expect(outsideTmux.argvs[1].slice(0, 7)).toEqual(["tmux", "new-session", "-d", "-s", "team-parent", "-n", "wr-child"]);
    expect(outsideTmux.argvs.at(-1)).toEqual(["tmux", "kill-window", "-t", "@20"]);

    const reusedLast = await runParentCase({ hasSessionCode: 0, insideTmux: false, after: "last" });
    expect(reusedLast.ref).toBe(`tmux:window:@21:%31:${E}`);
    expect(reusedLast.argvs[0]).toEqual(["tmux", "has-session", "-t", "=team-parent"]);
    expect(reusedLast.argvs[1]).toEqual(["tmux", "list-windows", "-t", "=team-parent", "-F", "#{window_index}"]);
    expect(reusedLast.argvs[2].slice(0, 8)).toEqual([
      "tmux",
      "new-window",
      "-d",
      "-a",
      "-t",
      "=team-parent:6",
      "-n",
      "wr-child",
    ]);
  });

  test("parentSession null, undefined, and empty string keep default behavior; session mode rejects non-empty parentSession and non-string values fail validation", async () => {
    for (const parentSession of [undefined, null, ""]) {
      const fakeInside = makeFakeRunner((argv) => {
        if (argv[1] === "display-message") return { code: 0, stdout: "$1\tcaller-sess\t@2\tmain\t0\n" };
        if (argv[1] === "new-window") return { code: 0, stdout: `${E}\t$1\t@5\t%10\n` };
        return { code: 0 };
      });
      const driverInside = createDriver({
        run: fakeInside.run,
        env: { TMUX: "/tmp/tmux,1,0", TMUX_PANE: "%2" },
      });
      const ref = await driverInside.open(null, {
        name: "wr-default",
        cwd: "/work",
        mode: "window",
        ...(parentSession !== undefined ? { parentSession } : {}),
        focus: false,
        windows: [{ panes: [{ argv: ["/bin/sleep", "10"] }] }],
      });
      expect(ref).toBe(`tmux:window:@5:%10:${E}`);
      expect(fakeInside.calls.some((c) => c.argv[1] === "has-session")).toBe(false);
      expect(fakeInside.calls[1].argv.slice(0, 6)).toEqual(["tmux", "new-window", "-d", "-t", "$1:", "-n"]);
    }

    const fakeSessOk = makeFakeRunner((argv) => {
      if (argv[1] === "new-session") return { code: 0, stdout: `${E}\t$3\t@4\t%5\n` };
      return { code: 0 };
    });
    const driverSessOk = createDriver({ run: fakeSessOk.run, env: {} });
    for (const parentSession of [null, ""]) {
      const ref = await driverSessOk.open(null, {
        name: "wr-sess",
        cwd: "/work",
        mode: "session",
        parentSession,
        focus: false,
        windows: [{ panes: [{ argv: ["/bin/sleep", "10"] }] }],
      });
      expect(ref).toBe(`tmux:session:$3:%5:${E}`);
    }

    const fakeReject = makeFakeRunner(() => ({ code: 0 }));
    const driverReject = createDriver({ run: fakeReject.run, env: {} });
    for (const badOpts of [
      {
        name: "wr-bad-mode",
        cwd: "/work",
        mode: "session",
        parentSession: "some-parent",
        focus: false,
        windows: [{ panes: [{ argv: ["/bin/sleep", "10"] }] }],
      },
      {
        name: "wr-bad-type",
        cwd: "/work",
        mode: "window",
        parentSession: /** @type {any} */ (42),
        focus: false,
        windows: [{ panes: [{ argv: ["/bin/sleep", "10"] }] }],
      },
    ]) {
      let caught = null;
      try {
        await driverReject.open(null, badOpts);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(LaneError);
      expect(caught.kind).toBe("error");
    }
    expect(fakeReject.calls).toEqual([]);
  });

  test("parentSession passes literal spaces/shell metacharacters as one argv element, escapes trailing ';', and sanitizes '.' and ':'", async () => {
    const fakeCreate = makeFakeRunner((argv) => {
      if (argv[1] === "has-session") return { code: 1 };
      if (argv[1] === "new-session") return { code: 0, stdout: `${E}\t$4\t@5\t%6\n` };
      return { code: 0 };
    });
    const driverCreate = createDriver({ run: fakeCreate.run, env: {} });
    await driverCreate.open(null, {
      name: "wr-lit-1",
      cwd: "/work",
      mode: "window",
      parentSession: "proj.a:b $(echo x) ; echo;",
      focus: false,
      windows: [{ panes: [{ argv: ["/bin/sleep", "10"] }] }],
    });
    expect(fakeCreate.calls[0].argv).toEqual(["tmux", "has-session", "-t", "=proj_a_b $(echo x) ; echo\\;"]);
    expect(fakeCreate.calls[1].argv.slice(0, 7)).toEqual([
      "tmux",
      "new-session",
      "-d",
      "-s",
      "proj_a_b $(echo x) ; echo\\;",
      "-n",
      "wr-lit-1",
    ]);

    const fakeReuse = makeFakeRunner((argv) => {
      if (argv[1] === "has-session") return { code: 0 };
      if (argv[1] === "new-window") return { code: 0, stdout: `${E}\t$4\t@6\t%7\n` };
      return { code: 0 };
    });
    const driverReuse = createDriver({ run: fakeReuse.run, env: {} });
    await driverReuse.open(null, {
      name: "wr-lit-2",
      cwd: "/work",
      mode: "window",
      parentSession: "proj.a:b $(echo x) ; echo",
      focus: false,
      windows: [{ panes: [{ argv: ["/bin/sleep", "10"] }] }],
    });
    expect(fakeReuse.calls[0].argv).toEqual(["tmux", "has-session", "-t", "=proj_a_b $(echo x) ; echo"]);
    expect(fakeReuse.calls[1].argv.slice(0, 7)).toEqual([
      "tmux",
      "new-window",
      "-d",
      "-t",
      "=proj_a_b $(echo x) ; echo:",
      "-n",
      "wr-lit-2",
    ]);
  });

  test("parentSession rollback on split failure kills newly created session or only the created window when reusing an existing session", async () => {
    const runSplitFail = async (hasSessionCode) => {
      const fake = makeFakeRunner((argv) => {
        if (argv[1] === "has-session") return { code: hasSessionCode };
        if (argv[1] === "new-session") return { code: 0, stdout: `${E}\t$9\t@20\t%30\n` };
        if (argv[1] === "new-window") return { code: 0, stdout: `${E}\t$9\t@21\t%31\n` };
        if (argv[1] === "split-window") return { code: 1, stderr: "size too small" };
        return { code: 0 };
      });
      const driver = createDriver({ run: fake.run, env: {} });
      let caught = null;
      try {
        await driver.open(null, {
          name: "wr-fail",
          cwd: "/work",
          mode: "window",
          parentSession: "parent-rb",
          focus: false,
          windows: [
            {
              panes: [
                { argv: ["/bin/sleep", "10"] },
                { argv: ["/bin/sleep", "10"], split: "horizontal" },
              ],
            },
          ],
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(LaneError);
      return fake.calls.map((c) => c.argv);
    };

    const createdRollbacks = await runSplitFail(1);
    expect(createdRollbacks.at(-1)).toEqual(["tmux", "kill-session", "-t", "$9"]);
    expect(createdRollbacks.some((a) => a[1] === "kill-window")).toBe(false);

    const reusedRollbacks = await runSplitFail(0);
    expect(reusedRollbacks.at(-1)).toEqual(["tmux", "kill-window", "-t", "@21"]);
    expect(reusedRollbacks.some((a) => a[1] === "kill-session")).toBe(false);
  });

  test("parentSession retries TOCTOU duplicate-session race with new-window and rolls back only its window on split failure", async () => {
    let hasCalls = 0;
    const fake = makeFakeRunner((argv) => {
      if (argv[1] === "has-session") {
        hasCalls++;
        return { code: hasCalls === 1 ? 1 : 0 };
      }
      if (argv[1] === "new-session") {
        return { code: 1, stderr: "duplicate session: race-parent\n" };
      }
      if (argv[1] === "new-window") {
        return { code: 0, stdout: `${E}\t$9\t@21\t%31\n` };
      }
      return { code: 0 };
    });
    const driver = createDriver({ run: fake.run, env: {} });
    const ref = await driver.open(null, {
      name: "wr-race",
      cwd: "/work",
      mode: "window",
      parentSession: "race-parent",
      focus: false,
      windows: [{ panes: [{ argv: ["/bin/sleep", "10"], agent: true }] }],
    });
    expect(ref).toBe(`tmux:window:@21:%31:${E}`);
    expect(fake.calls.map((c) => c.argv.slice(0, 5))).toEqual([
      ["tmux", "has-session", "-t", "=race-parent"],
      ["tmux", "new-session", "-d", "-s", "race-parent"],
      ["tmux", "has-session", "-t", "=race-parent"],
      ["tmux", "new-window", "-d", "-t", "=race-parent:"],
    ]);

    let rbHasCalls = 0;
    const fakeRollback = makeFakeRunner((argv) => {
      if (argv[1] === "has-session") {
        rbHasCalls++;
        return { code: rbHasCalls === 1 ? 1 : 0 };
      }
      if (argv[1] === "new-session") {
        return { code: 1, stderr: "duplicate session: race-parent\n" };
      }
      if (argv[1] === "new-window") {
        return { code: 0, stdout: `${E}\t$9\t@22\t%32\n` };
      }
      if (argv[1] === "split-window") {
        return { code: 1, stderr: "size too small" };
      }
      return { code: 0 };
    });
    const rbDriver = createDriver({ run: fakeRollback.run, env: {} });
    let caught = null;
    try {
      await rbDriver.open(null, {
        name: "wr-race-rb",
        cwd: "/work",
        mode: "window",
        parentSession: "race-parent",
        focus: false,
        windows: [
          {
            panes: [
              { argv: ["/bin/sleep", "10"] },
              { argv: ["/bin/sleep", "10"], split: "horizontal" },
            ],
          },
        ],
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(LaneError);
    expect(fakeRollback.calls.at(-1)?.argv).toEqual(["tmux", "kill-window", "-t", "@22"]);
    expect(fakeRollback.calls.some((c) => c.argv[1] === "kill-session")).toBe(false);
  });

  test("parentSession retries TOCTOU missing-session race on new-window by falling back to new-session with window scope", async () => {
    const fake = makeFakeRunner((argv) => {
      if (argv[1] === "has-session") return { code: 0 };
      if (argv[1] === "new-window") return { code: 1, stderr: "can't find session: vanished-parent\n" };
      if (argv[1] === "new-session") return { code: 0, stdout: `${E}\t$12\t@40\t%50\n` };
      return { code: 0 };
    });
    const driver = createDriver({ run: fake.run, env: {} });
    const ref = await driver.open(null, {
      name: "wr-vanished",
      cwd: "/work",
      mode: "window",
      parentSession: "vanished-parent",
      focus: false,
      windows: [{ panes: [{ argv: ["/bin/sleep", "10"], agent: true }] }],
    });
    expect(ref).toBe(`tmux:window:@40:%50:${E}`);
    expect(fake.calls.map((c) => c.argv.slice(0, 5))).toEqual([
      ["tmux", "has-session", "-t", "=vanished-parent"],
      ["tmux", "new-window", "-d", "-t", "=vanished-parent:"],
      ["tmux", "new-session", "-d", "-s", "vanished-parent"],
    ]);
  });

  test("parentSession doubles '#' on new-session -s to block tmux format expansion while keeping literal '#' on has-session and new-window", async () => {
    const rawName = "proj-#(touch /tmp/x)-#hash";
    const escapedName = "proj-##(touch /tmp/x)-##hash";

    const fakeCreate = makeFakeRunner((argv) => {
      if (argv[1] === "has-session") return { code: 1 };
      if (argv[1] === "new-session") return { code: 0, stdout: `${E}\t$4\t@5\t%6\n` };
      return { code: 0 };
    });
    const driverCreate = createDriver({ run: fakeCreate.run, env: {} });
    await driverCreate.open(null, {
      name: "wr-fmt-1",
      cwd: "/work",
      mode: "window",
      parentSession: rawName,
      focus: false,
      windows: [{ panes: [{ argv: ["/bin/sleep", "10"] }] }],
    });
    expect(fakeCreate.calls[0].argv).toEqual(["tmux", "has-session", "-t", `=${rawName}`]);
    expect(fakeCreate.calls[1].argv.slice(0, 7)).toEqual([
      "tmux",
      "new-session",
      "-d",
      "-s",
      escapedName,
      "-n",
      "wr-fmt-1",
    ]);

    const fakeReuse = makeFakeRunner((argv) => {
      if (argv[1] === "has-session") return { code: 0 };
      if (argv[1] === "new-window") return { code: 0, stdout: `${E}\t$4\t@6\t%7\n` };
      return { code: 0 };
    });
    const driverReuse = createDriver({ run: fakeReuse.run, env: {} });
    await driverReuse.open(null, {
      name: "wr-fmt-2",
      cwd: "/work",
      mode: "window",
      parentSession: rawName,
      focus: false,
      windows: [{ panes: [{ argv: ["/bin/sleep", "10"] }] }],
    });
    expect(fakeReuse.calls[0].argv).toEqual(["tmux", "has-session", "-t", `=${rawName}`]);
    expect(fakeReuse.calls[1].argv.slice(0, 7)).toEqual([
      "tmux",
      "new-window",
      "-d",
      "-t",
      `=${rawName}:`,
      "-n",
      "wr-fmt-2",
    ]);
  });

  test("parentSession matching tmux $N session-ID syntax resolves via list-sessions exact name instead of has-session -t =$N", async () => {
    const fakeCreate = makeFakeRunner((argv) => {
      if (argv[1] === "list-sessions") return { code: 0, stdout: "$0\tseed\n" };
      if (argv[1] === "new-session") return { code: 0, stdout: `${E}\t$1\t@2\t%3\n` };
      return { code: 0 };
    });
    const driverCreate = createDriver({ run: fakeCreate.run, env: {} });
    const ref1 = await driverCreate.open(null, {
      name: "wr-id-1",
      cwd: "/work",
      mode: "window",
      parentSession: "$0",
      focus: false,
      windows: [{ panes: [{ argv: ["/bin/sleep", "10"], agent: true }] }],
    });
    expect(ref1).toBe(`tmux:window:@2:%3:${E}`);
    expect(fakeCreate.calls.some((c) => c.argv[1] === "has-session")).toBe(false);
    expect(fakeCreate.calls[0].argv).toEqual(["tmux", "list-sessions", "-F", "#{session_id}\t#{session_name}"]);
    expect(fakeCreate.calls[1].argv.slice(0, 7)).toEqual(["tmux", "new-session", "-d", "-s", "$0", "-n", "wr-id-1"]);

    const fakeReuse = makeFakeRunner((argv) => {
      if (argv[1] === "list-sessions") return { code: 0, stdout: "$0\tseed\n$1\t$0\n" };
      if (argv[1] === "new-window") return { code: 0, stdout: `${E}\t$1\t@3\t%4\n` };
      return { code: 0 };
    });
    const driverReuse = createDriver({ run: fakeReuse.run, env: {} });
    const ref2 = await driverReuse.open(null, {
      name: "wr-id-2",
      cwd: "/work",
      mode: "window",
      parentSession: "$0",
      focus: false,
      windows: [{ panes: [{ argv: ["/bin/sleep", "10"], agent: true }] }],
    });
    expect(ref2).toBe(`tmux:window:@3:%4:${E}`);
    expect(fakeReuse.calls.some((c) => c.argv[1] === "has-session")).toBe(false);
    expect(fakeReuse.calls[0].argv).toEqual(["tmux", "list-sessions", "-F", "#{session_id}\t#{session_name}"]);
    expect(fakeReuse.calls[1].argv.slice(0, 7)).toEqual(["tmux", "new-window", "-d", "-t", "$1:", "-n", "wr-id-2"]);
  });

  test("Pane.run wraps commands with sh -c for non-POSIX shells and escapes trailing semicolons", async () => {
    const fakeFish = makeFakeRunner((argv) => {
      if (argv[1] === "new-session") return { code: 0, stdout: `${E}\t$1\t@1\t%1\n` };
      if (argv[1] === "capture-pane") return { code: 0, stdout: "> \n" };
      if (argv[1] === "display-message") return { code: 0, stdout: "99999999\tfish\n" };
      return { code: 0 };
    });
    const fishDriver = createDriver({ run: fakeFish.run, env: { SHELL: "/usr/bin/fish" } });
    await fishDriver.open(null, {
      name: "fish-lane",
      cwd: "/work",
      mode: "session",
      focus: false,
      windows: [{ panes: [{ run: "echo 'a b' && true" }] }],
    });

    const sendCalls = fakeFish.calls.filter((c) => c.argv[1] === "send-keys").map((c) => c.argv);
    expect(sendCalls).toEqual([
      ["tmux", "send-keys", "-t", "%1", "-l", "--", "sh -c 'echo '\\''a b'\\'' && true'"],
      ["tmux", "send-keys", "-t", "%1", "Enter"],
    ]);

    const fakeBash = makeFakeRunner((argv) => {
      if (argv[1] === "new-session") return { code: 0, stdout: `${E}\t$1\t@1\t%1\n` };
      if (argv[1] === "capture-pane") return { code: 0, stdout: "$ \n" };
      if (argv[1] === "display-message") return { code: 0, stdout: "99999999\tbash\n" };
      return { code: 0 };
    });
    const bashDriver = createDriver({ run: fakeBash.run, env: { SHELL: "/bin/bash" } });
    await bashDriver.open(null, {
      name: "semi-run",
      cwd: "/work",
      mode: "session",
      focus: false,
      windows: [{ panes: [{ run: "find . -exec true {} \\;" }] }],
    });
    expect(fakeBash.calls.filter((c) => c.argv[1] === "send-keys").map((c) => c.argv)).toEqual([
      ["tmux", "send-keys", "-t", "%1", "-l", "--", "find . -exec true {} \\\\;"],
      ["tmux", "send-keys", "-t", "%1", "Enter"],
    ]);
  });
});

describe("tmux driver: send, keys, capture, status, watch, alive, rename, focus, close, isCurrent, split", () => {
  test("send escapes trailing semicolons in typed and pasted modes, settles before submit, and cleans up buffer on failure", async () => {
    const sleeps = [];
    const fake = makeFakeRunner((argv) => {
      if (argv[1] === "display-message" && argv.includes("#{pid}-#{start_time}")) {
        return { code: 0, stdout: `${E}\n` };
      }
      return { code: 0 };
    });
    const driver = createDriver({
      run: fake.run,
      pasteSettleMs: 75,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    const ref = `tmux:window:@1:%5:${E}`;

    await driver.send(ref, "hello;", { submit: false, paste: false });
    await driver.send(ref, "world", { submit: true, paste: false });
    await driver.send(ref, "line1\nline2;", { submit: true, paste: true });
    await driver.send(ref, ";", { submit: false, paste: true });

    const nonEpochCalls = fake.calls.filter((c) => c.argv[1] !== "display-message").map((c) => c.argv);
    expect(nonEpochCalls[0]).toEqual(["tmux", "send-keys", "-t", "%5", "-l", "--", "hello\\;"]);
    expect(nonEpochCalls[1]).toEqual(["tmux", "send-keys", "-t", "%5", "-l", "--", "world"]);
    expect(nonEpochCalls[2]).toEqual(["tmux", "send-keys", "-t", "%5", "Enter"]);
    expect(nonEpochCalls[3].slice(0, 3)).toEqual(["tmux", "set-buffer", "-b"]);
    const buf1 = nonEpochCalls[3][3];
    expect(nonEpochCalls[3].slice(4)).toEqual(["--", "line1\nline2\\;"]);
    expect(nonEpochCalls[4]).toEqual(["tmux", "paste-buffer", "-p", "-d", "-b", buf1, "-t", "%5"]);
    expect(nonEpochCalls[5]).toEqual(["tmux", "send-keys", "-t", "%5", "Enter"]);
    expect(nonEpochCalls[6].slice(4)).toEqual(["--", "\\;"]);
    expect(sleeps).toEqual([75]);

    const failPaste = makeFakeRunner((argv) => {
      if (argv[1] === "display-message") return { code: 0, stdout: `${E}\n` };
      if (argv[1] === "paste-buffer") return { code: 1, stderr: "can't find pane: %5" };
      return { code: 0 };
    });
    const failDriver = createDriver({ run: failPaste.run });
    let caught = null;
    try {
      await failDriver.send(ref, "text", { submit: true, paste: true });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(LaneError);
    expect(caught.kind).toBe("notFound");
    expect(failPaste.calls.some((c) => c.argv[1] === "delete-buffer")).toBe(true);
  });

  test("keys passes tmux key names verbatim (escaping ';') and ignores empty list", async () => {
    const fake = makeFakeRunner((argv) => {
      if (argv[1] === "display-message") return { code: 0, stdout: `${E}\n` };
      return { code: 0 };
    });
    const driver = createDriver({ run: fake.run });
    const ref = `tmux:pane:%4:%4:${E}`;
    await driver.keys(ref, []);
    expect(fake.calls).toEqual([]);
    await driver.keys(ref, ["C-c", "Escape", ";", "Enter"]);
    expect(fake.calls.at(-1)?.argv).toEqual(["tmux", "send-keys", "-t", "%4", "C-c", "Escape", "\\;", "Enter"]);
  });

  test("capture returns raw output without lines and trims only trailing blank padding with lines without stripping ANSI", async () => {
    const ansiRaw = "\x1b[31mred\x1b[0m\nline2\n\x1b[32mgreen\x1b[0m\n\n\n";
    const fake = makeFakeRunner((argv) => {
      if (argv[1] === "display-message") return { code: 0, stdout: `${E}\n` };
      return { code: 0, stdout: ansiRaw };
    });
    const driver = createDriver({ run: fake.run });
    const ref = `tmux:window:@1:%2:${E}`;

    expect(await driver.capture(ref, {})).toBe(ansiRaw);
    expect(fake.calls[1].argv).toEqual(["tmux", "capture-pane", "-e", "-p", "-J", "-t", "%2", "-S", "-"]);

    expect(await driver.capture(ref, { lines: 2 })).toBe("line2\n\x1b[32mgreen\x1b[0m");
    expect(fake.calls[3].argv).toEqual(["tmux", "capture-pane", "-e", "-p", "-J", "-t", "%2", "-S", "-2"]);

    expect(await driver.capture(ref, { lines: 0 })).toBe("");
  });

  test("status returns unknown observation with activeAt from window_activity and null when shell is foreground, dead, stale epoch, or gone", async () => {
    const fixedNow = new Date("2026-12-08T12:00:00.000Z");
    const responses = [
      { code: 0, stdout: `${E}\t%5\t0\t99999999\tclaude\tenv -- /bin/bash\t1700000000\tClaude Code\n` },
      { code: 0, stdout: `${E}\t%5\t0\t99999999\t-bash\tenv -- FOO=1 /bin/bash\t1700000000\tbash\n` },
      { code: 0, stdout: `${E}\t%5\t0\t99999999\tzsh\t\t1700000000\tzsh\n` },
      { code: 0, stdout: `${E}\t%5\t1\t99999999\tclaude\tclaude\t1700000000\tdead\n` },
      { code: 0, stdout: `9999-1700000999\t%5\t0\t99999999\tclaude\tclaude\t1700000000\tother-server\n` },
      { code: 1, stderr: "can't find pane: %5" },
      { code: 0, stdout: `${E}\t%5\t0\t99999999\tsh\tenv -- /bin/sh -c "sleep 10"\t1700000000\t\n` },
    ];
    let i = 0;
    const fake = makeFakeRunner(() => responses[i++]);
    const driver = createDriver({ run: fake.run, now: () => fixedNow });
    const ref = `tmux:window:@1:%5:${E}`;

    const obs = await driver.status(ref);
    expect(fake.calls[0].argv).toEqual([
      "tmux",
      "display-message",
      "-p",
      "-t",
      "%5",
      "#{pid}-#{start_time}\t#{pane_id}\t#{pane_dead}\t#{pane_pid}\t#{pane_current_command}\t#{pane_start_command}\t#{window_activity}\t#{pane_title}",
    ]);
    expect(obs).toEqual({
      state: "unknown",
      changedAt: null,
      activeAt: new Date(1700000000 * 1000).toISOString(),
      now: fixedNow.toISOString(),
      title: "Claude Code",
      app: "claude",
    });

    expect(await driver.status(ref)).toBeNull();
    expect(await driver.status(ref)).toBeNull();
    expect(await driver.status(ref)).toBeNull();
    expect(await driver.status(ref)).toBeNull();
    expect(await driver.status(ref)).toBeNull();

    const shCmd = await driver.status(ref);
    expect(shCmd?.state).toBe("unknown");
    expect(shCmd?.app).toBe("sh");
    expect(await driver.status("invalid-ref")).toBeNull();
  });

  test.each([
    [undefined, 2000],
    [250, 2000],
    [NaN, 2000],
    [Infinity, 2000],
    [2 ** 31, 2000],
    [5000, 5000],
  ])("watch with interval %s waits %i ms before reading again", async (pollIntervalMs, expectedDelay) => {
    const events = [];
    const fake = makeFakeRunner((_argv, _opts, index) =>
      index === 0
        ? { stdout: `${E}\t%5\t0\t99999999\tnode\tenv -- /bin/bash\t1700000001\tt1\n` }
        : { code: 1 },
    );
    const driver = createDriver({
      run: fake.run,
      pollIntervalMs,
      sleep: async (ms) => { events.push(ms); },
    });
    await driver.watch(`tmux:window:@1:%5:${E}`, (obs) => events.push(obs?.title ?? null));
    expect(events).toEqual(["t1", expectedDelay, null]);
  });

  test("watch emits initial, changes, null on gone, and stops immediately on AbortSignal", async () => {
    const seq = [
      { code: 0, stdout: `${E}\t%5\t0\t99999999\tnode\tenv -- /bin/bash\t1700000001\tt1\n` },
      { code: 0, stdout: `${E}\t%5\t0\t99999999\tnode\tenv -- /bin/bash\t1700000001\tt1\n` },
      { code: 0, stdout: `${E}\t%5\t0\t99999999\tnode\tenv -- /bin/bash\t1700000005\tt2\n` },
      { code: 1, stderr: "can't find pane: %5" },
    ];
    let idx = 0;
    const driver = createDriver({
      run: async () => seq[Math.min(idx++, seq.length - 1)],
      sleep: async () => {},
      pollIntervalMs: 10,
      now: () => new Date("2026-12-08T12:00:00.000Z"),
    });
    const ref = `tmux:window:@1:%5:${E}`;

    const seen = [];
    const ac = new AbortController();
    await driver.watch(ref, (o) => seen.push(o), ac.signal);
    expect(seen.length).toBe(3);
    expect(seen[0]?.title).toBe("t1");
    expect(seen[1]?.title).toBe("t2");
    expect(seen[2]).toBeNull();

    const ac2 = new AbortController();
    const slowDriver = createDriver({
      run: async () => ({ code: 0, stdout: `${E}\t%5\t0\t99999999\tnode\tenv -- /bin/bash\t1700000001\tt1\n` }),
      pollIntervalMs: 60000,
    });
    const seen2 = [];
    const p = slowDriver.watch(ref, (o) => seen2.push(o), ac2.signal);
    await new Promise((r) => setTimeout(r, 15));
    ac2.abort();
    await p;
    expect(seen2.length).toBe(1);
  });

  test("alive, rename, focus, close, isCurrent, and split build exact tmux arguments and enforce epoch", async () => {
    const fake = makeFakeRunner((argv) => {
      if (argv[1] === "display-message" && argv.includes("#{pid}-#{start_time}")) {
        return { code: 0, stdout: `${E}\n` };
      }
      if (argv[1] === "list-panes" && argv.includes("-s")) {
        return { code: 0, stdout: `${E}\t$2\t0\n` };
      }
      if (argv[1] === "list-panes") {
        return { code: 0, stdout: `${E}\t@3\t0\n` };
      }
      if (argv[1] === "display-message" && argv.some((a) => a.includes("#{window_id}\t#{pane_id}"))) {
        if (argv.includes("%5")) return { code: 0, stdout: `${E}\t$2\t@3\t%5\t0\n` };
        return { code: 0, stdout: `${E}\t$1\t@1\t%1\n` };
      }
      if (argv[1] === "display-message" && argv.some((a) => a.includes("#{pane_dead}"))) {
        return { code: 0, stdout: `${E}\t%5\t0\n` };
      }
      if (argv[1] === "display-message" && argv.some((a) => a === "#{session_id}")) {
        return { code: 0, stdout: "$1\n" };
      }
      if (argv[1] === "split-window") return { code: 0, stdout: `${E}\t%8\n` };
      if (argv[1] === "kill-pane") return { code: 1, stderr: "can't find pane: %8" };
      return { code: 0 };
    });

    const driver = createDriver({
      run: fake.run,
      env: { TMUX: "/tmp/tmux,1,0", TMUX_PANE: "%1", SHELL: "/bin/bash" },
    });

    expect(await driver.alive(`tmux:session:$2:%5:${E}`)).toBe(true);
    expect(await driver.alive(`tmux:window:@3:%5:${E}`)).toBe(true);
    expect(await driver.alive(`tmux:pane:%5:%5:${E}`)).toBe(true);
    expect(await driver.alive("bad-ref")).toBe(false);

    await driver.rename(`tmux:session:$2:%5:${E}`, "new.name");
    await driver.rename(`tmux:window:@3:%5:${E}`, "new.win");
    expect(fake.calls.some((c) => JSON.stringify(c.argv) === JSON.stringify(["tmux", "rename-session", "-t", "$2", "--", "new_name"]))).toBe(true);
    expect(fake.calls.some((c) => JSON.stringify(c.argv) === JSON.stringify(["tmux", "rename-window", "-t", "@3", "--", "new.win"]))).toBe(true);

    const beforeFocus = fake.calls.length;
    await driver.focus(`tmux:window:@3:%5:${E}`);
    expect(fake.calls.slice(beforeFocus).map((c) => c.argv)).toEqual([
      [
        "tmux",
        "display-message",
        "-p",
        "-t",
        "%5",
        "#{pid}-#{start_time}\t#{session_id}\t#{window_id}\t#{pane_id}\t#{pane_dead}",
      ],
      ["tmux", "display-message", "-p", "-t", "%1", "#{session_id}"],
      ["tmux", "select-window", "-t", "@3"],
      ["tmux", "select-pane", "-t", "%5"],
      ["tmux", "switch-client", "-t", "$2"],
    ]);

    expect(await driver.isCurrent(`tmux:session:$1:%1:${E}`)).toBe(true);
    expect(await driver.isCurrent(`tmux:window:@1:%1:${E}`)).toBe(true);
    expect(await driver.isCurrent(`tmux:pane:%1:%1:${E}`)).toBe(true);
    expect(await driver.isCurrent(`tmux:window:@3:%5:${E}`)).toBe(false);
    expect(await driver.isCurrent("tmux:session:$1:%1:9999-1700000999")).toBe(false);

    const outside = createDriver({ run: fake.run, env: {} });
    expect(await outside.isCurrent(`tmux:pane:%1:%1:${E}`)).toBe(false);

    const splitRef = await driver.split(`tmux:window:@3:%5:${E}`, {
      cwd: "/work",
      split: "vertical",
      percentage: 30,
      env: { K: "V" },
      argv: ["top"],
      name: "monitor",
      focus: true,
      zoom: true,
    });
    expect(splitRef).toBe(`tmux:pane:%8:%8:${E}`);
    const splitStart = fake.calls.findIndex((c) => c.argv[1] === "split-window");
    expect(fake.calls.slice(splitStart, splitStart + 4).map((c) => c.argv)).toEqual([
      [
        "tmux",
        "split-window",
        "-d",
        "-v",
        "-l",
        "30%",
        "-t",
        "%5",
        "-c",
        "/work",
        "-P",
        "-F",
        "#{pid}-#{start_time}\t#{pane_id}",
        "--",
        "env",
        "--",
        "K=V",
        "top",
      ],
      ["tmux", "select-pane", "-t", "%8", "-T", "monitor"],
      ["tmux", "select-pane", "-t", "%8"],
      ["tmux", "resize-pane", "-Z", "-t", "%8"],
    ]);

    await driver.close(`tmux:pane:%8:%8:${E}`);
    await driver.close(`tmux:session:$2:%5:${E}`);
    await driver.close(`tmux:window:@3:%5:${E}`);
    await driver.close("not-a-ref");

    const beforeStaleClose = fake.calls.length;
    await driver.close("tmux:window:@3:%5:9999-1700000999");
    expect(fake.calls.slice(beforeStaleClose).some((c) => c.argv[1].startsWith("kill-"))).toBe(false);
  });

  test("open validates options and rolls back created session on split failure", async () => {
    const fake = makeFakeRunner((argv) => {
      if (argv[1] === "new-session") return { code: 0, stdout: `${E}\t$4\t@4\t%4\n` };
      if (argv[1] === "split-window") return { code: 1, stderr: "size too small" };
      return { code: 0 };
    });
    const driver = createDriver({ run: fake.run, env: { SHELL: "/bin/bash" } });

    for (const badOpts of [
      { name: "x", cwd: "/tmp", mode: "window", focus: false, windows: [] },
      { name: "x", cwd: "/tmp", mode: "window", focus: false, windows: [{ panes: [] }] },
      {
        name: "x",
        cwd: "/tmp",
        mode: "window",
        focus: false,
        windows: [{ panes: [{ run: "echo 1", argv: ["echo", "1"] }] }],
      },
    ]) {
      let err = null;
      try {
        await driver.open(null, badOpts);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(LaneError);
      expect(err.kind).toBe("error");
    }

    let splitErr = null;
    try {
      await driver.open(null, {
        name: "rollback-test",
        cwd: "/tmp",
        mode: "session",
        focus: false,
        windows: [{ panes: [{ argv: ["sleep", "10"] }, { argv: ["sleep", "10"], split: "horizontal" }] }],
      });
    } catch (e) {
      splitErr = e;
    }
    expect(splitErr).toBeInstanceOf(LaneError);
    expect(fake.calls.some((c) => c.argv[1] === "kill-session" && c.argv[3] === "$4")).toBe(true);
  });

  test("focus outside tmux verifies pane exists and performs no client focus calls; invalid refs throw LaneError('notFound')", async () => {
    const fake = makeFakeRunner((argv) => {
      if (argv[1] === "display-message") return { code: 0, stdout: `${E}\t$1\t@2\t%3\t0\n` };
      return { code: 0 };
    });
    const outside = createDriver({ run: fake.run, env: {} });
    await outside.focus(`tmux:window:@2:%3:${E}`);
    expect(fake.calls.map((c) => c.argv)).toEqual([
      [
        "tmux",
        "display-message",
        "-p",
        "-t",
        "%3",
        "#{pid}-#{start_time}\t#{session_id}\t#{window_id}\t#{pane_id}\t#{pane_dead}",
      ],
    ]);

    const invalidRefs = [
      "",
      "tmux:window:@1:%1",
      `tmux:session:@1:%1:${E}`,
      `tmux:window:$1:%1:${E}`,
      `tmux:pane:@1:%1:${E}`,
      `tmux:other:%1:%1:${E}`,
    ];
    for (const bad of invalidRefs) {
      for (const op of [
        () => outside.send(bad, "x", { submit: false, paste: false }),
        () => outside.keys(bad, ["Enter"]),
        () => outside.capture(bad, {}),
        () => outside.rename(bad, "x"),
        () => outside.focus(bad),
        () => outside.split(bad, { cwd: "/tmp", argv: ["true"] }),
      ]) {
        let err = null;
        try {
          await op();
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(LaneError);
        expect(err.kind).toBe("notFound");
      }
    }
  });

  test("split supports size and non-POSIX run wrapping, and tmux driver never imports screen-classifier", async () => {
    const fake = makeFakeRunner((argv) => {
      if (argv[1] === "display-message" && argv.includes("#{pid}-#{start_time}")) {
        return { code: 0, stdout: `${E}\n` };
      }
      if (argv[1] === "split-window") return { code: 0, stdout: `${E}\t%12\n` };
      if (argv[1] === "capture-pane") return { code: 0, stdout: "> \n" };
      if (argv[1] === "display-message") return { code: 0, stdout: "99999999\tfish\n" };
      return { code: 0 };
    });
    const driver = createDriver({ run: fake.run, env: { SHELL: "/usr/bin/fish" } });
    const ref = await driver.split(`tmux:window:@1:%2:${E}`, {
      cwd: "/work",
      split: "horizontal",
      size: 40,
      run: "echo hi",
    });
    expect(ref).toBe(`tmux:pane:%12:%12:${E}`);
    expect(fake.calls[1].argv).toEqual([
      "tmux",
      "split-window",
      "-d",
      "-h",
      "-l",
      "40",
      "-t",
      "%2",
      "-c",
      "/work",
      "-P",
      "-F",
      "#{pid}-#{start_time}\t#{pane_id}",
      "--",
      "env",
      "--",
      "/usr/bin/fish",
    ]);
    expect(fake.calls.filter((c) => c.argv[1] === "send-keys").map((c) => c.argv)).toEqual([
      ["tmux", "send-keys", "-t", "%12", "-l", "--", "sh -c 'echo hi'"],
      ["tmux", "send-keys", "-t", "%12", "Enter"],
    ]);

    const src = await readFile(
      new URL("../plugins/pstack/skills/lane/scripts/lib/drivers/tmux.mjs", import.meta.url),
      "utf8",
    );
    expect(src).not.toContain("screen-classifier");
  });

  test("focus ignores dead agent pane under remain-on-exit, falls back to live sibling, and throws notFound when all panes are dead", async () => {
    const fakeSibling = makeFakeRunner((argv) => {
      if (argv[1] === "display-message" && argv.some((a) => a.includes("#{pane_dead}"))) {
        return { code: 0, stdout: `${E}\t$2\t@3\t%5\t1\n` };
      }
      if (argv[1] === "list-panes" && argv.includes("-s")) {
        return {
          code: 0,
          stdout: `${E}\t$2\t@3\t%5\t1\t1\t1\n${E}\t$2\t@3\t%6\t0\t1\t0\n`,
        };
      }
      if (argv[1] === "display-message" && argv.includes("#{session_id}")) {
        return { code: 0, stdout: "$1\n" };
      }
      return { code: 0 };
    });
    const driver = createDriver({
      run: fakeSibling.run,
      env: { TMUX: "/tmp/tmux,1,0", TMUX_PANE: "%1" },
    });
    await driver.focus(`tmux:session:$2:%5:${E}`);
    expect(fakeSibling.calls.some((c) => c.argv[1] === "select-pane" && c.argv[3] === "%6")).toBe(true);
    expect(fakeSibling.calls.some((c) => c.argv[1] === "select-pane" && c.argv[3] === "%5")).toBe(false);

    const fakeAllDead = makeFakeRunner((argv) => {
      if (argv[1] === "display-message" && argv.some((a) => a.includes("#{pane_dead}"))) {
        return { code: 0, stdout: `${E}\t$2\t@3\t%5\t1\n` };
      }
      if (argv[1] === "list-panes") {
        return { code: 0, stdout: `${E}\t$2\t@3\t%5\t1\t1\n` };
      }
      return { code: 0 };
    });
    const deadDriver = createDriver({
      run: fakeAllDead.run,
      env: { TMUX: "/tmp/tmux,1,0", TMUX_PANE: "%1" },
    });
    let deadErr = null;
    try {
      await deadDriver.focus(`tmux:window:@3:%5:${E}`);
    } catch (err) {
      deadErr = err;
    }
    expect(deadErr).toBeInstanceOf(LaneError);
    expect(deadErr.kind).toBe("notFound");
  });

  test("focus and open tolerate detached tmux servers with no attached client, and split zoom implies select-pane", async () => {
    const fake = makeFakeRunner((argv) => {
      if (argv[1] === "display-message" && argv.includes("#{pid}-#{start_time}")) {
        return { code: 0, stdout: `${E}\n` };
      }
      if (argv[1] === "display-message" && argv.some((a) => a.includes("#{window_id}\t#{pane_id}"))) {
        return { code: 0, stdout: `${E}\t$2\t@3\t%5\n` };
      }
      if (argv[1] === "display-message" && argv.some((a) => a === "#{session_id}")) {
        return { code: 0, stdout: "$1\n" };
      }
      if (argv[1] === "switch-client") {
        return { code: 1, stderr: "no current client\n" };
      }
      if (argv[1] === "split-window") return { code: 0, stdout: `${E}\t%15\n` };
      return { code: 0 };
    });
    const detachedInside = createDriver({
      run: fake.run,
      env: { TMUX: "/tmp/tmux,1,0", TMUX_PANE: "%1" },
    });
    await detachedInside.focus(`tmux:session:$2:%5:${E}`);
    expect(fake.calls.some((c) => c.argv[1] === "switch-client" && c.argv[3] === "$2")).toBe(true);

    const outside = createDriver({ run: fake.run, env: {} });
    await outside.split(`tmux:window:@3:%5:${E}`, { cwd: "/work", argv: ["top"], zoom: true });
    const splitCalls = fake.calls.slice(-3).map((c) => c.argv);
    expect(splitCalls[1]).toEqual(["tmux", "select-pane", "-t", "%15"]);
    expect(splitCalls[2]).toEqual(["tmux", "resize-pane", "-Z", "-t", "%15"]);
  });
});

describe("tmux driver: real tmux conformance, Node lifecycle, and adversarial regressions", () => {
  const realTest = HAS_TMUX ? test : test.skip;
  const realNodeTest = HAS_TMUX && HAS_NODE ? test : test.skip;

  realTest(
    HAS_TMUX
      ? "passes driver conformance suite against a real isolated tmux server"
      : `skipped: ${REAL_TMUX_SKIP_REASON}`,
    async () => {
      const socket = `probe-64-conf-${process.pid}`;
      const workDir = await makeTempDir("lane-tmux-conf-");
      const cleanEnv = Object.fromEntries(
        Object.entries(process.env).filter(([k, v]) => typeof v === "string" && k !== "TMUX" && k !== "TMUX_PANE"),
      );
      try {
        const seed = spawnSync(
          "tmux",
          [
            "-L",
            socket,
            "new-session",
            "-d",
            "-s",
            "seed-conf",
            "-n",
            "control",
            "-c",
            workDir,
            "-P",
            "-F",
            "#{session_id}\t#{pane_id}",
            "--",
            "/bin/sleep",
            "180",
          ],
          { encoding: "utf8" },
        );
        expect(seed.status).toBe(0);
        const [seedSess, seedPane] = seed.stdout.trim().split("\t");
        const insideEnv = { ...cleanEnv, TMUX: `/tmp/tmux-probe/${socket},1,0`, TMUX_PANE: seedPane };
        const summary = await conformance(
          () =>
            createDriver({
              socket,
              env: insideEnv,
              pollIntervalMs: 50,
            }),
          {
            nodeBin: process.execPath,
            readFocus: () => {
              const res = spawnSync(
                "tmux",
                ["-L", socket, "display-message", "-p", "-t", seedSess, "#{window_id}"],
                { encoding: "utf8" },
              );
              return res.status === 0 ? res.stdout.trim() : null;
            },
            readParentSession: (_driver, _host, ref) => {
              const paneId = ref.split(":")[3];
              const res = spawnSync(
                "tmux",
                ["-L", socket, "display-message", "-p", "-t", paneId, "#{session_id}\t#{session_name}"],
                { encoding: "utf8" },
              );
              if (res.status !== 0) return null;
              const [id = "", name = ""] = res.stdout.replace(/\r?\n$/, "").split("\t");
              return name.length > 0 ? { id: id || null, name } : null;
            },
          },
        );
        expect(summary.failed).toBe(0);
        expect(summary.passed).toBe(summary.results.length);
        expect(summary.results.some((r) => r.name.includes("parentSession") && r.passed)).toBe(true);
        expect(summary.skipped.some((s) => s.includes("focus:false"))).toBe(false);
        expect(summary.skipped.some((s) => s.includes("parentSession"))).toBe(false);
        const sessionsRes = spawnSync("tmux", ["-L", socket, "list-sessions", "-F", "#{session_name}"], {
          encoding: "utf8",
        });
        expect(sessionsRes.status).toBe(0);
        expect(sessionsRes.stdout.trim().split("\n")).toEqual(["seed-conf"]);
      } finally {
        killAndVerifyProbeSocket(socket);
      }
    },
    60000,
  );

  realNodeTest(
    HAS_TMUX && HAS_NODE
      ? "real Node child process completes open(run), send(paste+submit), and watch without exiting code 13"
      : `skipped: requires tmux and node on PATH`,
    async () => {
      const socket = `probe-64-node-${process.pid}`;
      const dir = await makeTempDir("lane-tmux-node-");
      const script = join(dir, "driver-check.mjs");
      const submittedFile = join(dir, "submitted.txt");
      const cleanEnv = Object.fromEntries(
        Object.entries(process.env).filter(([k, v]) => typeof v === "string" && k !== "TMUX" && k !== "TMUX_PANE"),
      );

      const receiver = join(dir, "receiver.cjs");
      writeFileSync(
        receiver,
        `const fs = require("node:fs");
process.stdout.write("NODE_READY\\n");
process.stdin.once("data", (b) => {
  fs.writeFileSync(${JSON.stringify(submittedFile)}, b);
  process.exit(0);
});
`,
        "utf8",
      );

      writeFileSync(
        script,
        `import { createDriver } from ${JSON.stringify(DRIVER_MODULE_URL)};
import { existsSync, readFileSync } from "node:fs";

const driver = createDriver({ socket: ${JSON.stringify(socket)}, pollIntervalMs: 50, pasteSettleMs: 80 });
const ref = await driver.open(null, {
  name: "probe-64-node-lane",
  cwd: ${JSON.stringify(dir)},
  mode: "session",
  focus: false,
  windows: [{ panes: [{ run: ${JSON.stringify(`node ${JSON.stringify(receiver)}`)}, agent: true }] }],
});
const deadline = Date.now() + 5000;
while (Date.now() < deadline && !(await driver.capture(ref, {})).includes("NODE_READY")) {
  await new Promise((r) => setTimeout(r, 30));
}
const seen = [];
const ac = new AbortController();
const watching = driver.watch(ref, (obs) => seen.push(obs ? obs.state : null), ac.signal);
await driver.send(ref, "hello-from-node;", { paste: true, submit: true });
await watching;
ac.abort();
const payload = existsSync(${JSON.stringify(submittedFile)}) ? readFileSync(${JSON.stringify(submittedFile)}, "utf8") : "";
await driver.close(ref);
process.stdout.write(JSON.stringify({ seen, payload }));
`,
        "utf8",
      );

      try {
        const res = spawnSync("node", [script], {
          cwd: dir,
          env: cleanEnv,
          encoding: "utf8",
          timeout: 20000,
        });
        expect(res.status).toBe(0);
        expect(res.stderr).not.toContain("Detected unsettled top-level await");
        const parsed = JSON.parse(res.stdout);
        expect(parsed.payload.trim()).toBe("hello-from-node;");
        expect(parsed.seen[0]).toBe("unknown");
        expect(parsed.seen.at(-1)).toBeNull();
      } finally {
        killAndVerifyProbeSocket(socket);
      }
    },
    30000,
  );

  /**
   * @param {string} tag
   * @param {(ctx: { socket: string, workDir: string, seedEpoch: string, seedSess: string, seedWin: string, seedPane: string, driver: import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").LaneDriver }) => Promise<void>} fn
   */
  async function withSeededTmux(tag, fn) {
    const socket = `probe-64-${tag}-${process.pid}`;
    const workDir = await makeTempDir(`lane-tmux-${tag}-`);
    const baseEnv = Object.fromEntries(
      Object.entries(process.env).filter(([k, v]) => typeof v === "string" && k !== "TMUX" && k !== "TMUX_PANE"),
    );
    try {
      const seed = spawnSync(
        "tmux",
        [
          "-L",
          socket,
          "new-session",
          "-d",
          "-s",
          "seed-proj",
          "-n",
          "control",
          "-c",
          workDir,
          "-P",
          "-F",
          "#{pid}-#{start_time}\t#{session_id}\t#{window_id}\t#{pane_id}",
          "--",
          "/bin/sleep",
          "120",
        ],
        { encoding: "utf8" },
      );
      expect(seed.status).toBe(0);
      const [seedEpoch, seedSess, seedWin, seedPane] = seed.stdout.trim().split("\t");
      const driver = createDriver({
        socket,
        env: { ...baseEnv, TMUX: `/tmp/tmux-probe/${socket},1,0`, TMUX_PANE: seedPane },
        pollIntervalMs: 50,
      });
      await fn({ socket, workDir, seedEpoch, seedSess, seedWin, seedPane, driver });
    } finally {
      killAndVerifyProbeSocket(socket);
    }
  }

  realTest(
    HAS_TMUX ? "real tmux enforces isCurrent and places after: 'last' rightmost past window gaps" : `skipped: ${REAL_TMUX_SKIP_REASON}`,
    () =>
      withSeededTmux("place", async ({ socket, workDir, seedEpoch, seedSess, seedWin, seedPane, driver }) => {
        expect(await driver.isCurrent(`tmux:session:${seedSess}:${seedPane}:${seedEpoch}`)).toBe(true);
        expect(await driver.isCurrent(`tmux:window:${seedWin}:${seedPane}:${seedEpoch}`)).toBe(true);
        expect(await driver.isCurrent(`tmux:pane:${seedPane}:${seedPane}:${seedEpoch}`)).toBe(true);

        spawnSync("tmux", ["-L", socket, "new-window", "-d", "-t", `${seedSess}:8`, "-n", "tail", "--", "/bin/sleep", "60"]);
        const placedRef = await driver.open(null, {
          name: "wr-rightmost",
          cwd: workDir,
          mode: "window",
          after: "last",
          focus: false,
          windows: [
            { panes: [{ argv: ["/bin/sleep", "60"], agent: true }] },
            { name: "wr-rightmost-2", panes: [{ argv: ["/bin/sleep", "60"] }] },
          ],
        });
        const winList = spawnSync("tmux", ["-L", socket, "list-windows", "-t", seedSess, "-F", "#{window_index}:#{window_name}"], {
          encoding: "utf8",
        }).stdout.trim().split("\n");
        expect(winList).toContain("9:wr-rightmost");
        expect(winList).toContain("10:wr-rightmost-2");
        await driver.close(placedRef);
        spawnSync("tmux", ["-L", socket, "kill-window", "-t", `${seedSess}:10`]);
      }),
    30000,
  );

  realTest(
    HAS_TMUX
      ? "real tmux runs executables whose path contains '=' (single-element and with env) without env leakage"
      : `skipped: ${REAL_TMUX_SKIP_REASON}`,
    () =>
      withSeededTmux("eqpath", async ({ workDir, driver }) => {
        const eqDir = join(workDir, "a=b dir");
        mkdirSync(eqDir, { recursive: true });
        const eqExe = join(eqDir, "agent.sh");
        const singleOut = join(workDir, "eq-single.txt");
        const envOut = join(workDir, "eq-env.txt");
        const siblingOut = join(workDir, "eq-sibling.txt");
        writeFileSync(
          eqExe,
          `#!/bin/sh
out="$1"
if [ -z "$out" ]; then
  printf 'SINGLE|argc=%d|foo=%s\\n' "$#" "\${FOO-unset}" > ${JSON.stringify(singleOut)}
else
  shift
  printf 'ENV|argc=%d|arg1=%s|foo=%s\\n' "$#" "\${1-}" "\${FOO-unset}" > "$out"
  exec /bin/sleep 60
fi
`,
          { mode: 0o700 },
        );

        await driver.open(null, {
          name: "wr-eq-single",
          cwd: workDir,
          mode: "window",
          focus: false,
          windows: [{ panes: [{ argv: [eqExe] }] }],
        });
        expect(await waitUntil(() => existsSync(singleOut))).toBe(true);
        expect(readFileSync(singleOut, "utf8").trim()).toBe("SINGLE|argc=0|foo=unset");

        const multiRef = await driver.open(null, {
          name: "wr-eq-env",
          cwd: workDir,
          mode: "session",
          focus: false,
          windows: [
            {
              panes: [
                {
                  argv: [eqExe, envOut, "c;"],
                  env: { FOO: "bar;" },
                  agent: true,
                },
                {
                  argv: ["/bin/sh", "-c", `printf 'SIB|foo=%s\\n' "\${FOO-unset}" > ${JSON.stringify(siblingOut)}; sleep 60`],
                  split: "horizontal",
                },
              ],
            },
          ],
        });
        expect(await waitUntil(() => existsSync(envOut) && existsSync(siblingOut))).toBe(true);
        expect(readFileSync(envOut, "utf8").trim()).toBe("ENV|argc=1|arg1=c;|foo=bar;");
        expect(readFileSync(siblingOut, "utf8").trim()).toBe("SIB|foo=unset");
        await driver.close(multiRef);
      }),
    30000,
  );

  realTest(
    HAS_TMUX ? "real tmux passes trailing semicolons and single-element argv with spaces without tmux reparsing" : `skipped: ${REAL_TMUX_SKIP_REASON}`,
    () =>
      withSeededTmux("semi", async ({ socket, workDir, driver }) => {
        const spacedExe = join(workDir, "record argv");
        const argvOut = join(workDir, "argv-out.txt");
        writeFileSync(spacedExe, `#!/bin/sh\nprintf '%s|%s\\n' "$#" "$LIST" > ${JSON.stringify(argvOut)}\n`, { mode: 0o700 });
        await driver.open(null, {
          name: "wr-spaced-argv",
          cwd: workDir,
          mode: "window",
          focus: false,
          windows: [{ panes: [{ argv: [spacedExe], env: { LIST: "a;b;" } }] }],
        });
        expect(await waitUntil(() => existsSync(argvOut))).toBe(true);
        expect(readFileSync(argvOut, "utf8").trim()).toBe("0|a;b;");

        const injRef = await driver.open(null, {
          name: "wr-inj",
          cwd: workDir,
          mode: "window",
          focus: false,
          windows: [{ panes: [{ argv: ["/bin/sh", "-c", "sleep 60;", "set-option", "-g", "@probe_injected", "yes"], agent: true }] }],
        });
        const optCheck = spawnSync("tmux", ["-L", socket, "show-options", "-gv", "@probe_injected"], { encoding: "utf8" });
        expect(optCheck.stdout.trim()).toBe("");
        await driver.close(injRef);

        const catRef = await driver.open(null, {
          name: "wr-semi-send",
          cwd: workDir,
          mode: "window",
          focus: false,
          windows: [{ panes: [{ argv: ["/bin/cat"], agent: true }] }],
        });
        await driver.send(catRef, "typed: x = 1;", { submit: true, paste: false });
        await driver.send(catRef, ";", { submit: true, paste: true });
        expect(
          await waitUntil(async () => {
            const cap = await driver.capture(catRef, {});
            return cap.includes("typed: x = 1;") && cap.split("\n").some((l) => l.trim() === ";");
          }),
        ).toBe(true);
        await driver.close(catRef);
      }),
    30000,
  );

  realTest(
    HAS_TMUX ? "real tmux isolates Pane.env across panes/windows and isolates OpenOpts.env across grouped lanes" : `skipped: ${REAL_TMUX_SKIP_REASON}`,
    () =>
      withSeededTmux("env", async ({ workDir, driver }) => {
        const envProbe = (file) => ["/bin/sh", "-c", `printf '%s:%s' "\${A-unset}" "\${B-unset}" > ${JSON.stringify(file)}; sleep 60`];
        const [fW0P0, fW0P1, fW1P0, fG1, fG2] = ["w0p0.txt", "w0p1.txt", "w1p0.txt", "g1.txt", "g2.txt"].map((f) => join(workDir, f));

        const envSessRef = await driver.open(null, {
          name: "wr-env-iso",
          cwd: workDir,
          mode: "session",
          focus: false,
          windows: [
            {
              name: "w0",
              panes: [
                { argv: envProbe(fW0P0), env: { A: "pane0-only" }, agent: true },
                { argv: envProbe(fW0P1), split: "horizontal" },
              ],
            },
            { name: "w1", panes: [{ argv: envProbe(fW1P0) }] },
          ],
        });
        expect(await waitUntil(() => existsSync(fW0P0) && existsSync(fW0P1) && existsSync(fW1P0))).toBe(true);
        expect(readFileSync(fW0P0, "utf8")).toBe("pane0-only:unset");
        expect(readFileSync(fW0P1, "utf8")).toBe("unset:unset");
        expect(readFileSync(fW1P0, "utf8")).toBe("unset:unset");
        await driver.close(envSessRef);

        const g1 = await driver.open(null, {
          name: "wr-g1",
          cwd: workDir,
          mode: "window",
          group: { project: "seed-proj" },
          env: { B: "lane1-only" },
          focus: false,
          windows: [{ panes: [{ argv: envProbe(fG1), agent: true }] }],
        });
        const g2 = await driver.open(null, {
          name: "wr-g2",
          cwd: workDir,
          mode: "window",
          group: { project: "seed-proj" },
          focus: false,
          windows: [{ panes: [{ argv: envProbe(fG2), agent: true }] }],
        });
        expect(await waitUntil(() => existsSync(fG1) && existsSync(fG2))).toBe(true);
        expect(readFileSync(fG1, "utf8")).toBe("unset:lane1-only");
        expect(readFileSync(fG2, "utf8")).toBe("unset:unset");
        await driver.close(g1);
        expect(await driver.alive(g1)).toBe(false);
        expect(await driver.alive(g2)).toBe(true);
        await driver.close(g2);
      }),
    30000,
  );

  realTest(
    HAS_TMUX ? "real tmux keeps surviving session alive/focusable after agent pane exits and detects foreground bash child" : `skipped: ${REAL_TMUX_SKIP_REASON}`,
    () =>
      withSeededTmux("alive", async ({ workDir, driver }) => {
        const aliveRef = await driver.open(null, {
          name: "wr-surviving",
          cwd: workDir,
          mode: "session",
          focus: true,
          windows: [
            {
              panes: [
                { argv: ["/bin/sleep", "60"] },
                { argv: ["/bin/sleep", "60"], split: "horizontal", agent: true },
              ],
            },
          ],
        });
        expect(await driver.alive(aliveRef)).toBe(true);
        await driver.keys(aliveRef, ["C-c"]);
        expect(await waitUntil(async () => (await driver.status(aliveRef)) === null)).toBe(true);
        expect(await driver.alive(aliveRef)).toBe(true);
        await driver.focus(aliveRef);
        await driver.close(aliveRef);

        const fgRef = await driver.open(null, {
          name: "wr-fg-bash",
          cwd: workDir,
          mode: "window",
          focus: false,
          windows: [
            {
              panes: [
                {
                  run: `bash -c 'printf "FG_READY\\n"; IFS= read -r line; printf "FG_DONE:%s\\n" "$line"'`,
                  agent: true,
                },
              ],
            },
          ],
        });
        expect(await waitUntil(async () => (await driver.capture(fgRef, {})).includes("\nFG_READY\n"))).toBe(true);
        expect((await driver.status(fgRef))?.state).toBe("unknown");
        await driver.send(fgRef, "go", { submit: true, paste: false });
        expect(await waitUntil(async () => (await driver.status(fgRef)) === null)).toBe(true);
        expect(await driver.alive(fgRef)).toBe(true);
        await driver.close(fgRef);
      }),
    30000,
  );

  realTest(
    HAS_TMUX
      ? "real tmux under remain-on-exit on skips dead agent pane in focus() and throws notFound when all panes are dead"
      : `skipped: ${REAL_TMUX_SKIP_REASON}`,
    () =>
      withSeededTmux("remain", async ({ socket, workDir, driver }) => {
        spawnSync("tmux", ["-L", socket, "set-option", "-g", "remain-on-exit", "on"]);

        const mixedRef = await driver.open(null, {
          name: "wr-remain-mixed",
          cwd: workDir,
          mode: "session",
          focus: false,
          windows: [
            {
              panes: [
                { argv: ["/bin/sleep", "60"] },
                { argv: ["/bin/true"], split: "horizontal", agent: true },
              ],
            },
          ],
        });
        const deadAgentPaneId = mixedRef.split(":")[3];
        const mixedSessId = mixedRef.split(":")[2];
        expect(await waitUntil(async () => (await driver.status(mixedRef)) === null)).toBe(true);
        expect(await driver.alive(mixedRef)).toBe(true);
        await driver.focus(mixedRef);
        const activePane = spawnSync(
          "tmux",
          ["-L", socket, "display-message", "-p", "-t", mixedSessId, "#{pane_id}\t#{pane_dead}"],
          { encoding: "utf8" },
        ).stdout.trim();
        const [activePaneId, activePaneDead] = activePane.split("\t");
        expect(activePaneId).not.toBe(deadAgentPaneId);
        expect(activePaneDead).toBe("0");
        await driver.close(mixedRef);

        const allDeadRef = await driver.open(null, {
          name: "wr-remain-dead",
          cwd: workDir,
          mode: "window",
          focus: false,
          windows: [{ panes: [{ argv: ["/bin/true"], agent: true }] }],
        });
        expect(await waitUntil(async () => !(await driver.alive(allDeadRef)))).toBe(true);
        let err = null;
        try {
          await driver.focus(allDeadRef);
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(LaneError);
        expect(err.kind).toBe("notFound");
        await driver.close(allDeadRef);
      }),
    30000,
  );

  realTest(
    HAS_TMUX ? "real tmux binds references to server epoch so a restart cannot match or kill a new server's windows" : `skipped: ${REAL_TMUX_SKIP_REASON}`,
    () =>
      withSeededTmux("epoch", async ({ socket, workDir, seedEpoch, driver }) => {
        const dotRef = await driver.open(null, {
          name: "v1.2:test",
          cwd: workDir,
          mode: "session",
          focus: false,
          windows: [{ panes: [{ argv: ["/bin/sleep", "60"], agent: true }] }],
        });
        expect(await driver.find(null, "v1.2:test")).toBe(dotRef);
        const dotPaneId = dotRef.split(":")[3];
        expect(await driver.adopt(null, dotPaneId)).toBe(`tmux:pane:${dotPaneId}:${dotPaneId}:${seedEpoch}`);

        spawnSync("tmux", ["-L", socket, "kill-server"]);
        await new Promise((r) => setTimeout(r, 150));
        spawnSync("tmux", ["-L", socket, "new-session", "-d", "-s", "user-sess", "-n", "editor", "--", "/bin/sleep", "60"]);
        spawnSync("tmux", ["-L", socket, "new-window", "-d", "-t", "user-sess:", "-n", "user-build", "--", "/bin/sleep", "60"]);

        expect(await driver.alive(dotRef)).toBe(false);
        expect(await driver.status(dotRef)).toBeNull();
        await driver.close(dotRef);
        const remainingWins = spawnSync("tmux", ["-L", socket, "list-windows", "-a", "-F", "#{window_name}"], {
          encoding: "utf8",
        }).stdout.trim().split("\n");
        expect(remainingWins).toEqual(["editor", "user-build"]);

        let staleErr = null;
        try {
          await driver.focus(dotRef);
        } catch (err) {
          staleErr = err;
        }
        expect(staleErr).toBeInstanceOf(LaneError);
        expect(staleErr.kind).toBe("notFound");
      }),
    30000,
  );

  realTest(
    HAS_TMUX
      ? "real tmux handles concurrent parentSession opens in the same session and leaves 0 sessions after closing both"
      : `skipped: ${REAL_TMUX_SKIP_REASON}`,
    async () => {
      const socket = `probe-244-race-${process.pid}`;
      const workDir = await makeTempDir("lane-tmux-244-race-");
      const cleanEnv = Object.fromEntries(
        Object.entries(process.env).filter(([k, v]) => typeof v === "string" && k !== "TMUX" && k !== "TMUX_PANE"),
      );
      const driver = createDriver({ socket, env: cleanEnv, pollIntervalMs: 50 });
      try {
        const results = await Promise.allSettled([
          driver.open(null, {
            name: "wr-race-1",
            cwd: workDir,
            mode: "window",
            parentSession: "probe-244-race",
            focus: false,
            windows: [{ panes: [{ argv: ["/bin/sleep", "60"], agent: true }] }],
          }),
          driver.open(null, {
            name: "wr-race-2",
            cwd: workDir,
            mode: "window",
            parentSession: "probe-244-race",
            focus: false,
            windows: [{ panes: [{ argv: ["/bin/sleep", "60"], agent: true }] }],
          }),
        ]);
        expect(results[0].status).toBe("fulfilled");
        expect(results[1].status).toBe("fulfilled");
        const ref1 = /** @type {PromiseFulfilledResult<string>} */ (results[0]).value;
        const ref2 = /** @type {PromiseFulfilledResult<string>} */ (results[1]).value;
        expect(ref1.startsWith("tmux:window:")).toBe(true);
        expect(ref2.startsWith("tmux:window:")).toBe(true);

        const info1 = spawnSync(
          "tmux",
          ["-L", socket, "display-message", "-p", "-t", ref1.split(":")[3], "#{session_id}\t#{session_name}"],
          { encoding: "utf8" },
        ).stdout.trim();
        const info2 = spawnSync(
          "tmux",
          ["-L", socket, "display-message", "-p", "-t", ref2.split(":")[3], "#{session_id}\t#{session_name}"],
          { encoding: "utf8" },
        ).stdout.trim();
        const [sessId1, sessName1] = info1.split("\t");
        const [sessId2, sessName2] = info2.split("\t");
        expect(sessName1).toBe("probe-244-race");
        expect(sessName2).toBe("probe-244-race");
        expect(sessId1).toBe(sessId2);

        await driver.close(ref1);
        expect(await driver.alive(ref1)).toBe(false);
        expect(await driver.alive(ref2)).toBe(true);

        await driver.close(ref2);
        expect(await driver.alive(ref2)).toBe(false);
        const listRes = spawnSync("tmux", ["-L", socket, "list-sessions"], { encoding: "utf8" });
        expect(listRes.status).not.toBe(0);
      } finally {
        killAndVerifyProbeSocket(socket);
      }
    },
    30000,
  );

  realTest(
    HAS_TMUX
      ? "real tmux escapes '#' in parentSession without executing #(...) and reuses the exact literal session name"
      : `skipped: ${REAL_TMUX_SKIP_REASON}`,
    async () => {
      const socket = `probe-244-fmt-${process.pid}`;
      const workDir = await makeTempDir("lane-tmux-244-fmt-");
      const markerPath = join(workDir, "should-not-exist");
      const parentName = `probe-244-#(touch ${markerPath})-#hash`;
      const cleanEnv = Object.fromEntries(
        Object.entries(process.env).filter(([k, v]) => typeof v === "string" && k !== "TMUX" && k !== "TMUX_PANE"),
      );
      const driver = createDriver({ socket, env: cleanEnv, pollIntervalMs: 50 });
      try {
        const ref1 = await driver.open(null, {
          name: "wr-fmt-1",
          cwd: workDir,
          mode: "window",
          parentSession: parentName,
          focus: false,
          windows: [{ panes: [{ argv: ["/bin/sleep", "60"], agent: true }] }],
        });
        expect(existsSync(markerPath)).toBe(false);
        const [sessId1, sessName1] = spawnSync(
          "tmux",
          ["-L", socket, "display-message", "-p", "-t", ref1.split(":")[3], "#{session_id}\t#{session_name}"],
          { encoding: "utf8" },
        )
          .stdout.replace(/\r?\n$/, "")
          .split("\t");
        expect(sessName1).toBe(parentName);

        const ref2 = await driver.open(null, {
          name: "wr-fmt-2",
          cwd: workDir,
          mode: "window",
          parentSession: parentName,
          focus: false,
          windows: [{ panes: [{ argv: ["/bin/sleep", "60"], agent: true }] }],
        });
        expect(existsSync(markerPath)).toBe(false);
        const [sessId2, sessName2] = spawnSync(
          "tmux",
          ["-L", socket, "display-message", "-p", "-t", ref2.split(":")[3], "#{session_id}\t#{session_name}"],
          { encoding: "utf8" },
        )
          .stdout.replace(/\r?\n$/, "")
          .split("\t");
        expect(sessName2).toBe(parentName);
        expect(sessId2).toBe(sessId1);

        await driver.close(ref1);
        await driver.close(ref2);
        const listRes = spawnSync("tmux", ["-L", socket, "list-sessions"], { encoding: "utf8" });
        expect(listRes.status).not.toBe(0);
      } finally {
        killAndVerifyProbeSocket(socket);
      }
    },
    30000,
  );

  realTest(
    HAS_TMUX
      ? "real tmux creates and reuses a separate session literally named '$0' instead of misrouting into seed session $0"
      : `skipped: ${REAL_TMUX_SKIP_REASON}`,
    async () => {
      const socket = `probe-244-dollar-${process.pid}`;
      const workDir = await makeTempDir("lane-tmux-244-dollar-");
      const cleanEnv = Object.fromEntries(
        Object.entries(process.env).filter(([k, v]) => typeof v === "string" && k !== "TMUX" && k !== "TMUX_PANE"),
      );
      try {
        const seed = spawnSync(
          "tmux",
          [
            "-L",
            socket,
            "new-session",
            "-d",
            "-s",
            "seed-proj",
            "-n",
            "control",
            "-c",
            workDir,
            "-P",
            "-F",
            "#{session_id}\t#{pane_id}",
            "--",
            "/bin/sleep",
            "120",
          ],
          { encoding: "utf8" },
        );
        expect(seed.status).toBe(0);
        const [seedSess, seedPane] = seed.stdout.trim().split("\t");
        expect(seedSess).toBe("$0");

        const driver = createDriver({
          socket,
          env: { ...cleanEnv, TMUX: `/tmp/tmux-probe/${socket},1,0`, TMUX_PANE: seedPane },
          pollIntervalMs: 50,
        });

        const ref1 = await driver.open(null, {
          name: "wr-dollar-1",
          cwd: workDir,
          mode: "window",
          parentSession: "$0",
          focus: false,
          windows: [{ panes: [{ argv: ["/bin/sleep", "60"], agent: true }] }],
        });
        const [sessId1, sessName1] = spawnSync(
          "tmux",
          ["-L", socket, "display-message", "-p", "-t", ref1.split(":")[3], "#{session_id}\t#{session_name}"],
          { encoding: "utf8" },
        )
          .stdout.replace(/\r?\n$/, "")
          .split("\t");
        expect(sessId1).not.toBe(seedSess);
        expect(sessName1).toBe("$0");

        const ref2 = await driver.open(null, {
          name: "wr-dollar-2",
          cwd: workDir,
          mode: "window",
          parentSession: "$0",
          focus: false,
          windows: [{ panes: [{ argv: ["/bin/sleep", "60"], agent: true }] }],
        });
        const [sessId2, sessName2] = spawnSync(
          "tmux",
          ["-L", socket, "display-message", "-p", "-t", ref2.split(":")[3], "#{session_id}\t#{session_name}"],
          { encoding: "utf8" },
        )
          .stdout.replace(/\r?\n$/, "")
          .split("\t");
        expect(sessId2).toBe(sessId1);
        expect(sessName2).toBe("$0");

        await driver.close(ref1);
        await driver.close(ref2);
        const sessions = spawnSync("tmux", ["-L", socket, "list-sessions", "-F", "#{session_name}"], {
          encoding: "utf8",
        })
          .stdout.trim()
          .split("\n");
        expect(sessions).toEqual(["seed-proj"]);
      } finally {
        killAndVerifyProbeSocket(socket);
      }
    },
    30000,
  );

  realTest(
    HAS_TMUX
      ? "real tmux adopt('%N') returns pane-scoped ref so isCurrent excludes sibling panes and close kills only that pane"
      : `skipped: ${REAL_TMUX_SKIP_REASON}`,
    async () => {
      const socket = `probe-273-adopt-${process.pid}`;
      const workDir = await makeTempDir("lane-tmux-273-adopt-");
      const baseEnv = Object.fromEntries(
        Object.entries(process.env).filter(([k, v]) => typeof v === "string" && k !== "TMUX" && k !== "TMUX_PANE"),
      );
      try {
        const seed = spawnSync(
          "tmux",
          [
            "-L",
            socket,
            "new-session",
            "-d",
            "-s",
            "probe-273-sess",
            "-n",
            "work",
            "-c",
            workDir,
            "-P",
            "-F",
            "#{pid}-#{start_time}\t#{session_id}\t#{window_id}\t#{pane_id}",
            "--",
            "/bin/sleep",
            "120",
          ],
          { encoding: "utf8" },
        );
        expect(seed.status).toBe(0);
        const [epoch, sessId, winId, pane1] = seed.stdout.trim().split("\t");

        const split = spawnSync(
          "tmux",
          [
            "-L",
            socket,
            "split-window",
            "-d",
            "-h",
            "-t",
            pane1,
            "-c",
            workDir,
            "-P",
            "-F",
            "#{pane_id}",
            "--",
            "/bin/sleep",
            "120",
          ],
          { encoding: "utf8" },
        );
        expect(split.status).toBe(0);
        const pane2 = split.stdout.trim();

        const driverPane1 = createDriver({
          socket,
          env: { ...baseEnv, TMUX: `/tmp/tmux-probe/${socket},1,0`, TMUX_PANE: pane1 },
          pollIntervalMs: 50,
        });
        const driverPane2 = createDriver({
          socket,
          env: { ...baseEnv, TMUX: `/tmp/tmux-probe/${socket},1,0`, TMUX_PANE: pane2 },
          pollIntervalMs: 50,
        });

        const adoptedPane2 = await driverPane1.adopt(null, pane2);
        expect(adoptedPane2).toBe(`tmux:pane:${pane2}:${pane2}:${epoch}`);

        const adoptedWin = await driverPane1.adopt(null, winId);
        expect(adoptedWin).toBe(`tmux:window:${winId}:${pane1}:${epoch}`);

        const adoptedSess = await driverPane1.adopt(null, sessId);
        expect(adoptedSess).toBe(`tmux:session:${sessId}:${pane1}:${epoch}`);

        expect(await driverPane1.isCurrent(adoptedPane2)).toBe(false);
        expect(await driverPane2.isCurrent(adoptedPane2)).toBe(true);
        expect(await driverPane1.isCurrent(adoptedWin)).toBe(true);
        expect(await driverPane2.isCurrent(adoptedWin)).toBe(true);

        await driverPane1.close(adoptedPane2);
        expect(await driverPane1.alive(adoptedPane2)).toBe(false);
        expect(await driverPane1.alive(adoptedWin)).toBe(true);

        const remainingPanes = spawnSync(
          "tmux",
          ["-L", socket, "list-panes", "-t", winId, "-F", "#{pane_id}"],
          { encoding: "utf8" },
        )
          .stdout.trim()
          .split("\n");
        expect(remainingPanes).toEqual([pane1]);
      } finally {
        killAndVerifyProbeSocket(socket);
      }
    },
    30000,
  );

  test(
    "real tmux capture preserves ANSI escape sequences in both full and bounded lines modes",
    async () => {
      if (!HAS_TMUX) {
        console.warn(`skip: ${REAL_TMUX_SKIP_REASON}`);
        return;
      }
      const socket = `probe-89-ansi-${process.pid}-${Date.now()}`;
      const workDir = await makeTempDir("lane-tmux-ansi-");
      const baseEnv = { ...process.env };
      delete baseEnv.TMUX;
      delete baseEnv.TMUX_PANE;

      try {
        const driver = createDriver({ socket, env: baseEnv, pollIntervalMs: 50 });
        const ref = await driver.open(null, {
          name: "probe-89-ansi",
          cwd: workDir,
          mode: "session",
          focus: false,
          windows: [
            {
              panes: [
                {
                  argv: [
                    "/bin/sh",
                    "-c",
                    "printf '\\033[31mred-marker\\033[0m\\n\\033[32mgreen-marker\\033[0m\\n'; sleep 120",
                  ],
                  agent: true,
                },
              ],
            },
          ],
        });

        let fullOut = "";
        const ready = await waitUntil(async () => {
          fullOut = await driver.capture(ref, {});
          return fullOut.includes("green-marker");
        }, 4000);
        expect(ready).toBe(true);
        expect(fullOut).toMatch(/\x1b\[31mred-marker/);
        expect(fullOut).toMatch(/\x1b\[32mgreen-marker/);

        const boundedOut = await driver.capture(ref, { lines: 2 });
        expect(boundedOut).toMatch(/\x1b\[31mred-marker/);
        expect(boundedOut).toMatch(/\x1b\[32mgreen-marker/);

        await driver.close(ref);
      } finally {
        killAndVerifyProbeSocket(socket);
      }
    },
    30000,
  );
});
