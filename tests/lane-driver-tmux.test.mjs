import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assertDriver, conformance } from "../plugins/pstack/skills/lane/scripts/lib/drivers/contract.mjs";
import { loadDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/index.mjs";
import { createDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/tmux.mjs";
import { LaneError } from "../plugins/pstack/skills/lane/scripts/lib/errors.mjs";

const HAS_TMUX = spawnSync("tmux", ["-V"], { encoding: "utf8" }).status === 0;
const REAL_TMUX_SKIP_REASON = "tmux binary is not installed on PATH";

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

  test("real exec throws LaneError('timeout') on timeoutMs and merges env", async () => {
    const driver = createDriver({ env: { ...process.env, BASE_VAR: "from-base" } });
    const res = await driver.exec(
      null,
      [process.execPath, "-e", "process.stdout.write(process.env.BASE_VAR + ':' + process.env.CALL_VAR)"],
      { env: { CALL_VAR: "from-call" } },
    );
    expect(res.code).toBe(0);
    expect(res.stdout).toBe("from-base:from-call");

    let caught = null;
    try {
      await driver.exec(null, [process.execPath, "-e", "setTimeout(() => {}, 5000)"], { timeoutMs: 50 });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(LaneError);
    expect(caught.kind).toBe("timeout");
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
      "$1\twr-alpha\t@1\tmain\t%1\t0\t1",
      "$1\twr-alpha\t@2\twork\t%2\t1\t0",
      "$1\twr-alpha\t@2\twork\t%3\t1\t1",
      "$2\tother\t@3\tshared\t%4\t1\t1",
      "$3\tcaller-sess\t@4\tshared\t%5\t0\t0",
      "$3\tcaller-sess\t@4\tshared\t%6\t0\t1",
      "$4\tdot_name\t@5\twin\t%7\t1\t1",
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

    expect(await driver.find(null, "wr-alpha")).toBe("tmux:session:$1:%3");
    expect(fake.calls[0].argv).toEqual([
      "tmux",
      "list-panes",
      "-a",
      "-F",
      "#{session_id}\t#{session_name}\t#{window_id}\t#{window_name}\t#{pane_id}\t#{window_active}\t#{pane_active}",
    ]);

    expect(await driver.find(null, "shared")).toBe("tmux:window:@4:%6");
    expect(await driver.find(null, "dot.name")).toBe("tmux:session:$4:%7");
    expect(await driver.find(null, "wr-alp")).toBeNull();
    expect(await driver.find(null, "shar")).toBeNull();
    expect(await driver.find(null, "")).toBeNull();
    expect(await driver.find(null, "nonexistent")).toBeNull();
  });

  test("adopt resolves %N, @N, $N and returns null for invalid or missing ids", async () => {
    const listing = [
      "$1\t@1\t%1\t0\t1",
      "$1\t@2\t%2\t1\t0",
      "$1\t@2\t%3\t1\t1",
    ].join("\n");
    const fake = makeFakeRunner(() => ({ code: 0, stdout: `${listing}\n` }));
    const driver = createDriver({ run: fake.run });

    expect(await driver.adopt(null, "%2")).toBe("tmux:window:@2:%2");
    expect(fake.calls[0].argv).toEqual([
      "tmux",
      "list-panes",
      "-a",
      "-F",
      "#{session_id}\t#{window_id}\t#{pane_id}\t#{window_active}\t#{pane_active}",
    ]);
    expect(await driver.adopt(null, "@2")).toBe("tmux:window:@2:%3");
    expect(await driver.adopt(null, "$1")).toBe("tmux:session:$1:%3");
    expect(await driver.adopt(null, "%99")).toBeNull();
    expect(await driver.adopt(null, "@99")).toBeNull();
    expect(await driver.adopt(null, "$99")).toBeNull();
    expect(await driver.adopt(null, "bad-id")).toBeNull();
  });
});

describe("tmux driver: open variants", () => {
  test("window mode inside tmux with after: 'current' (-a), after: 'last', focus true/false", async () => {
    const makeEnvDriver = () => {
      const fake = makeFakeRunner((argv) => {
        if (argv[1] === "display-message" && argv.some((a) => a.includes("#{automatic-rename}"))) {
          return { code: 0, stdout: "$1\tdev\t@2\teditor\t0\n" };
        }
        if (argv[1] === "new-window") return { code: 0, stdout: "$1\t@5\t%10\n" };
        if (argv[1] === "capture-pane") return { code: 0, stdout: "$ \n" };
        if (argv[1] === "display-message" && argv.some((a) => a.includes("#{pane_current_command}"))) {
          return { code: 0, stdout: "bash\n" };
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
    expect(refCurrent).toBe("tmux:window:@5:%10");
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
        "#{session_id}\t#{window_id}\t#{pane_id}",
        "--",
        "/bin/bash",
      ],
      ["tmux", "capture-pane", "-p", "-t", "%10"],
      ["tmux", "display-message", "-p", "-t", "%10", "#{pane_current_command}"],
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
    expect(refLast).toBe("tmux:window:@5:%10");
    expect(b.fake.calls.map((c) => c.argv)).toEqual([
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
        "-t",
        "$1:",
        "-n",
        "wr-bg",
        "-c",
        "/work/bg",
        "-P",
        "-F",
        "#{session_id}\t#{window_id}\t#{pane_id}",
        "--",
        "claude",
        "--continue",
      ],
    ]);
  });

  test("window mode outside tmux falls back to detached session and skips caller focus even when focus: true", async () => {
    const fake = makeFakeRunner((argv) => {
      if (argv[1] === "new-session") return { code: 0, stdout: "$7\t@8\t%9\n" };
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

    expect(ref).toBe("tmux:session:$7:%9");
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
        "#{session_id}\t#{window_id}\t#{pane_id}",
        "--",
        "node",
        "-v",
      ],
    ]);
  });

  test("session mode multi-window with splits, target, size, percentage, zoom, name, env, skipped pane, agent pick, and switch-client", async () => {
    let splitSeq = 0;
    const fake = makeFakeRunner((argv) => {
      if (argv[1] === "display-message" && argv.some((a) => a.includes("#{automatic-rename}"))) {
        return { code: 0, stdout: "$0\torigin\t@0\tctrl\t1\n" };
      }
      if (argv[1] === "new-session") return { code: 0, stdout: "$2\t@10\t%20\n" };
      if (argv[1] === "new-window") return { code: 0, stdout: "$2\t@11\t%23\n" };
      if (argv[1] === "split-window") {
        splitSeq++;
        return { code: 0, stdout: `%${20 + splitSeq}\n` };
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
            { argv: ["vim"], name: "editor", env: { OVERRIDE: "pane0" } },
            { argv: ["ignored-no-split"] },
            { argv: ["tail", "-f", "log"], split: "horizontal", percentage: 40, name: "logs" },
            { argv: ["htop"], split: "vertical", size: 15, target: 0, zoom: true },
          ],
        },
        {
          name: "agent",
          panes: [{ argv: ["claude"], agent: true, focus: true }],
        },
      ],
    });

    expect(ref).toBe("tmux:session:$2:%23");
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
        "-e",
        "SHARED=1",
        "-e",
        "OVERRIDE=pane0",
        "-P",
        "-F",
        "#{session_id}\t#{window_id}\t#{pane_id}",
        "--",
        "vim",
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
        "-e",
        "SHARED=1",
        "-e",
        "OVERRIDE=base",
        "-P",
        "-F",
        "#{pane_id}",
        "--",
        "tail",
        "-f",
        "log",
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
        "-e",
        "SHARED=1",
        "-e",
        "OVERRIDE=base",
        "-P",
        "-F",
        "#{pane_id}",
        "--",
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
        "-e",
        "SHARED=1",
        "-e",
        "OVERRIDE=base",
        "-P",
        "-F",
        "#{session_id}\t#{window_id}\t#{pane_id}",
        "--",
        "claude",
      ],
      ["tmux", "select-window", "-t", "@11"],
      ["tmux", "select-pane", "-t", "%23"],
      ["tmux", "switch-client", "-t", "$2"],
    ]);
  });

  test("group uses user-set window name, falls back to project on auto-rename, avoids session collision, reuses existing group session, and close kills only window", async () => {
    const runGroupCase = async ({ callerLine, hasSessionCode, project }) => {
      const fake = makeFakeRunner((argv) => {
        if (argv[1] === "display-message") return { code: 0, stdout: `${callerLine}\n` };
        if (argv[1] === "has-session") return { code: hasSessionCode };
        if (argv[1] === "new-session") return { code: 0, stdout: "$9\t@20\t%30\n" };
        if (argv[1] === "new-window") return { code: 0, stdout: "$9\t@21\t%31\n" };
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
    expect(userNamed.ref).toBe("tmux:window:@20:%30");
    expect(userNamed.argvs[1]).toEqual(["tmux", "has-session", "-t", "=feature-tab"]);
    expect(userNamed.argvs[2].slice(0, 7)).toEqual(["tmux", "new-session", "-d", "-s", "feature-tab", "-n", "wr-task"]);
    expect(userNamed.argvs[3]).toEqual(["tmux", "kill-window", "-t", "@20"]);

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
    expect(existingGroup.ref).toBe("tmux:window:@21:%31");
    expect(existingGroup.argvs[1]).toEqual(["tmux", "has-session", "-t", "=feature-tab"]);
    expect(existingGroup.argvs[2].slice(0, 7)).toEqual(["tmux", "new-window", "-d", "-t", "=feature-tab:", "-n", "wr-task"]);
    expect(existingGroup.argvs[3]).toEqual(["tmux", "kill-window", "-t", "@21"]);
  });

  test("Pane.run wraps commands with sh -c for non-POSIX shells like fish and types verbatim for POSIX shells", async () => {
    const fakeFish = makeFakeRunner((argv) => {
      if (argv[1] === "new-session") return { code: 0, stdout: "$1\t@1\t%1\n" };
      if (argv[1] === "capture-pane") return { code: 0, stdout: "> \n" };
      if (argv[1] === "display-message") return { code: 0, stdout: "fish\n" };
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
  });
});

describe("tmux driver: send, keys, capture, status, watch, alive, rename, focus, close, isCurrent, split", () => {
  test("send handles typed and bracketed paste modes with and without submit and cleans up buffer on failure", async () => {
    const sleeps = [];
    const fake = makeFakeRunner(() => ({ code: 0 }));
    const driver = createDriver({
      run: fake.run,
      pasteSettleMs: 75,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    await driver.send("tmux:window:@1:%5", "hello", { submit: false, paste: false });
    await driver.send("tmux:window:@1:%5", "world", { submit: true, paste: false });
    await driver.send("tmux:window:@1:%5", "line1\nline2", { submit: true, paste: true });

    expect(fake.calls[0].argv).toEqual(["tmux", "send-keys", "-t", "%5", "-l", "--", "hello"]);
    expect(fake.calls[1].argv).toEqual(["tmux", "send-keys", "-t", "%5", "-l", "--", "world"]);
    expect(fake.calls[2].argv).toEqual(["tmux", "send-keys", "-t", "%5", "Enter"]);
    expect(fake.calls[3].argv.slice(0, 3)).toEqual(["tmux", "set-buffer", "-b"]);
    const bufName = fake.calls[3].argv[3];
    expect(fake.calls[3].argv.slice(4)).toEqual(["--", "line1\nline2"]);
    expect(fake.calls[4].argv).toEqual(["tmux", "paste-buffer", "-p", "-d", "-b", bufName, "-t", "%5"]);
    expect(fake.calls[5].argv).toEqual(["tmux", "send-keys", "-t", "%5", "Enter"]);
    expect(sleeps).toEqual([75]);

    const failPaste = makeFakeRunner((argv) => {
      if (argv[1] === "paste-buffer") return { code: 1, stderr: "can't find pane: %5" };
      return { code: 0 };
    });
    const failDriver = createDriver({ run: failPaste.run });
    let caught = null;
    try {
      await failDriver.send("tmux:window:@1:%5", "text", { submit: true, paste: true });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(LaneError);
    expect(caught.kind).toBe("notFound");
    expect(failPaste.calls[2].argv.slice(0, 3)).toEqual(["tmux", "delete-buffer", "-b"]);
  });

  test("keys passes tmux key names verbatim and ignores empty list", async () => {
    const fake = makeFakeRunner(() => ({ code: 0 }));
    const driver = createDriver({ run: fake.run });
    await driver.keys("tmux:pane:%4:%4", []);
    expect(fake.calls).toEqual([]);
    await driver.keys("tmux:pane:%4:%4", ["C-c", "Escape", "Enter"]);
    expect(fake.calls[0].argv).toEqual(["tmux", "send-keys", "-t", "%4", "C-c", "Escape", "Enter"]);
  });

  test("capture returns raw output without lines and trims only trailing blank padding with lines without stripping ANSI", async () => {
    const ansiRaw = "\x1b[31mred\x1b[0m\nline2\n\x1b[32mgreen\x1b[0m\n\n\n";
    const fake = makeFakeRunner(() => ({ code: 0, stdout: ansiRaw }));
    const driver = createDriver({ run: fake.run });

    expect(await driver.capture("tmux:window:@1:%2", {})).toBe(ansiRaw);
    expect(fake.calls[0].argv).toEqual(["tmux", "capture-pane", "-p", "-J", "-t", "%2", "-S", "-"]);

    expect(await driver.capture("tmux:window:@1:%2", { lines: 2 })).toBe("line2\n\x1b[32mgreen\x1b[0m");
    expect(fake.calls[1].argv).toEqual(["tmux", "capture-pane", "-p", "-J", "-t", "%2", "-S", "-2"]);

    expect(await driver.capture("tmux:window:@1:%2", { lines: 0 })).toBe("");
  });

  test("status returns unknown observation with activeAt from window_activity and null when shell is foreground, dead, or gone", async () => {
    const fixedNow = new Date("2026-12-08T12:00:00.000Z");
    const responses = [
      { code: 0, stdout: "%5\t0\tclaude\t/bin/bash\t1700000000\tClaude Code\n" },
      { code: 0, stdout: "%5\t0\t-bash\t/bin/bash\t1700000000\tbash\n" },
      { code: 0, stdout: "%5\t0\tzsh\t\t1700000000\tzsh\n" },
      { code: 0, stdout: "%5\t1\tclaude\tclaude\t1700000000\tdead\n" },
      { code: 0, stdout: "\t\t\t\t\t\n" },
      { code: 1, stderr: "can't find pane: %5" },
      { code: 0, stdout: "%5\t0\tsh\tsh -c \"sleep 10\"\t1700000000\t\n" },
    ];
    let i = 0;
    const fake = makeFakeRunner(() => responses[i++]);
    const driver = createDriver({ run: fake.run, now: () => fixedNow });

    const obs = await driver.status("tmux:window:@1:%5");
    expect(fake.calls[0].argv).toEqual([
      "tmux",
      "display-message",
      "-p",
      "-t",
      "%5",
      "#{pane_id}\t#{pane_dead}\t#{pane_current_command}\t#{pane_start_command}\t#{window_activity}\t#{pane_title}",
    ]);
    expect(obs).toEqual({
      state: "unknown",
      changedAt: null,
      activeAt: new Date(1700000000 * 1000).toISOString(),
      now: fixedNow.toISOString(),
      title: "Claude Code",
      app: "claude",
    });

    expect(await driver.status("tmux:window:@1:%5")).toBeNull();
    expect(await driver.status("tmux:window:@1:%5")).toBeNull();
    expect(await driver.status("tmux:window:@1:%5")).toBeNull();
    expect(await driver.status("tmux:window:@1:%5")).toBeNull();
    expect(await driver.status("tmux:window:@1:%5")).toBeNull();

    const shCmd = await driver.status("tmux:window:@1:%5");
    expect(shCmd?.state).toBe("unknown");
    expect(shCmd?.app).toBe("sh");
    expect(await driver.status("invalid-ref")).toBeNull();
  });

  test("watch emits initial, changes, null on gone, and stops immediately on AbortSignal", async () => {
    const seq = [
      { code: 0, stdout: "%5\t0\tnode\t/bin/bash\t1700000001\tt1\n" },
      { code: 0, stdout: "%5\t0\tnode\t/bin/bash\t1700000001\tt1\n" },
      { code: 0, stdout: "%5\t0\tnode\t/bin/bash\t1700000005\tt2\n" },
      { code: 1, stderr: "can't find pane: %5" },
    ];
    let idx = 0;
    const driver = createDriver({
      run: async () => seq[Math.min(idx++, seq.length - 1)],
      sleep: async () => {},
      pollIntervalMs: 10,
      now: () => new Date("2026-12-08T12:00:00.000Z"),
    });

    const seen = [];
    const ac = new AbortController();
    await driver.watch("tmux:window:@1:%5", (o) => seen.push(o), ac.signal);
    expect(seen.length).toBe(3);
    expect(seen[0]?.title).toBe("t1");
    expect(seen[1]?.title).toBe("t2");
    expect(seen[2]).toBeNull();

    const ac2 = new AbortController();
    const slowDriver = createDriver({
      run: async () => ({ code: 0, stdout: "%5\t0\tnode\t/bin/bash\t1700000001\tt1\n" }),
      pollIntervalMs: 60000,
    });
    const seen2 = [];
    const p = slowDriver.watch("tmux:window:@1:%5", (o) => seen2.push(o), ac2.signal);
    await new Promise((r) => setTimeout(r, 15));
    ac2.abort();
    await p;
    expect(seen2.length).toBe(1);
  });

  test("alive, rename, focus, close, isCurrent, and split build exact tmux arguments", async () => {
    const fake = makeFakeRunner((argv) => {
      if (argv[1] === "display-message" && argv.some((a) => a.includes("#{pane_dead}"))) {
        return { code: 0, stdout: "%5\t0\n" };
      }
      if (argv[1] === "display-message" && argv.some((a) => a.includes("#{window_id}\t#{pane_id}"))) {
        if (argv.includes("%5")) return { code: 0, stdout: "$2\t@3\t%5\n" };
        return { code: 0, stdout: "$1\t@1\t%1\n" };
      }
      if (argv[1] === "display-message" && argv.some((a) => a === "#{session_id}")) {
        return { code: 0, stdout: "$1\n" };
      }
      if (argv[1] === "split-window") return { code: 0, stdout: "%8\n" };
      if (argv[1] === "kill-pane") return { code: 1, stderr: "can't find pane: %8" };
      return { code: 0 };
    });

    const driver = createDriver({
      run: fake.run,
      env: { TMUX: "/tmp/tmux,1,0", TMUX_PANE: "%1", SHELL: "/bin/bash" },
    });

    expect(await driver.alive("tmux:window:@3:%5")).toBe(true);
    expect(await driver.alive("bad-ref")).toBe(false);

    await driver.rename("tmux:session:$2:%5", "new.name");
    await driver.rename("tmux:window:@3:%5", "new.win");
    expect(fake.calls[1].argv).toEqual(["tmux", "rename-session", "-t", "$2", "--", "new_name"]);
    expect(fake.calls[2].argv).toEqual(["tmux", "rename-window", "-t", "@3", "--", "new.win"]);

    await driver.focus("tmux:window:@3:%5");
    expect(fake.calls.slice(3, 8).map((c) => c.argv)).toEqual([
      ["tmux", "display-message", "-p", "-t", "%5", "#{session_id}\t#{window_id}\t#{pane_id}"],
      ["tmux", "display-message", "-p", "-t", "%1", "#{session_id}"],
      ["tmux", "select-window", "-t", "@3"],
      ["tmux", "select-pane", "-t", "%5"],
      ["tmux", "switch-client", "-t", "$2"],
    ]);

    expect(await driver.isCurrent("tmux:session:$1:%1")).toBe(true);
    expect(await driver.isCurrent("tmux:window:@1:%1")).toBe(true);
    expect(await driver.isCurrent("tmux:pane:%1:%1")).toBe(true);
    expect(await driver.isCurrent("tmux:window:@3:%5")).toBe(false);

    const outside = createDriver({ run: fake.run, env: {} });
    expect(await outside.isCurrent("tmux:pane:%1:%1")).toBe(false);

    const splitRef = await driver.split("tmux:window:@3:%5", {
      cwd: "/work",
      split: "vertical",
      percentage: 30,
      env: { K: "V" },
      argv: ["top"],
      name: "monitor",
      focus: true,
      zoom: true,
    });
    expect(splitRef).toBe("tmux:pane:%8:%8");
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
        "-e",
        "K=V",
        "-P",
        "-F",
        "#{pane_id}",
        "--",
        "top",
      ],
      ["tmux", "select-pane", "-t", "%8", "-T", "monitor"],
      ["tmux", "select-pane", "-t", "%8"],
      ["tmux", "resize-pane", "-Z", "-t", "%8"],
    ]);

    await driver.close("tmux:pane:%8:%8");
    await driver.close("tmux:session:$2:%5");
    await driver.close("tmux:window:@3:%5");
    await driver.close("not-a-ref");
  });

  test("open validates options and rolls back created session on split failure", async () => {
    const fake = makeFakeRunner((argv) => {
      if (argv[1] === "new-session") return { code: 0, stdout: "$4\t@4\t%4\n" };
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
      if (argv[1] === "display-message") return { code: 0, stdout: "$1\t@2\t%3\n" };
      return { code: 0 };
    });
    const outside = createDriver({ run: fake.run, env: {} });
    await outside.focus("tmux:window:@2:%3");
    expect(fake.calls.map((c) => c.argv)).toEqual([
      ["tmux", "display-message", "-p", "-t", "%3", "#{session_id}\t#{window_id}\t#{pane_id}"],
    ]);

    const invalidRefs = ["", "tmux:session:@1:%1", "tmux:window:$1:%1", "tmux:pane:@1:%1", "tmux:other:%1:%1"];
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
      if (argv[1] === "split-window") return { code: 0, stdout: "%12\n" };
      if (argv[1] === "capture-pane") return { code: 0, stdout: "> \n" };
      if (argv[1] === "display-message") return { code: 0, stdout: "fish\n" };
      return { code: 0 };
    });
    const driver = createDriver({ run: fake.run, env: { SHELL: "/usr/bin/fish" } });
    const ref = await driver.split("tmux:window:@1:%2", {
      cwd: "/work",
      split: "horizontal",
      size: 40,
      run: "echo hi",
    });
    expect(ref).toBe("tmux:pane:%12:%12");
    expect(fake.calls[0].argv).toEqual([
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
      "#{pane_id}",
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

  test("focus and open tolerate detached tmux servers with no attached client, and split zoom implies select-pane", async () => {
    const fake = makeFakeRunner((argv) => {
      if (argv[1] === "display-message" && argv.some((a) => a.includes("#{window_id}\t#{pane_id}"))) {
        return { code: 0, stdout: "$2\t@3\t%5\n" };
      }
      if (argv[1] === "display-message" && argv.some((a) => a === "#{session_id}")) {
        return { code: 0, stdout: "$1\n" };
      }
      if (argv[1] === "switch-client") {
        return { code: 1, stderr: "no current client\n" };
      }
      if (argv[1] === "split-window") return { code: 0, stdout: "%15\n" };
      return { code: 0 };
    });
    const detachedInside = createDriver({
      run: fake.run,
      env: { TMUX: "/tmp/tmux,1,0", TMUX_PANE: "%1" },
    });
    await detachedInside.focus("tmux:session:$2:%5");
    expect(fake.calls.some((c) => c.argv[1] === "switch-client" && c.argv[3] === "$2")).toBe(true);

    const outside = createDriver({ run: fake.run, env: {} });
    await outside.split("tmux:window:@3:%5", { cwd: "/work", argv: ["top"], zoom: true });
    const splitCalls = fake.calls.slice(-3).map((c) => c.argv);
    expect(splitCalls[1]).toEqual(["tmux", "select-pane", "-t", "%15"]);
    expect(splitCalls[2]).toEqual(["tmux", "resize-pane", "-Z", "-t", "%15"]);
  });
});

describe("tmux driver: real tmux conformance and integration", () => {
  const realTest = HAS_TMUX ? test : test.skip;

  realTest(
    HAS_TMUX
      ? "passes driver conformance suite against a real isolated tmux server"
      : `skipped: ${REAL_TMUX_SKIP_REASON}`,
    async () => {
      const socket = `probe-64-conf-${process.pid}`;
      const cleanEnv = Object.fromEntries(
        Object.entries(process.env).filter(([k, v]) => typeof v === "string" && k !== "TMUX" && k !== "TMUX_PANE"),
      );
      try {
        const summary = await conformance(
          () =>
            createDriver({
              socket,
              env: cleanEnv,
              pollIntervalMs: 50,
            }),
          {
            nodeBin: process.execPath,
          },
        );
        expect(summary.failed).toBe(0);
        expect(summary.passed).toBe(summary.results.length);
      } finally {
        killAndVerifyProbeSocket(socket);
      }
    },
    60000,
  );

  realTest(
    HAS_TMUX
      ? "real tmux handles inside-tmux window mode, group session lifecycle, isCurrent, adopt, focus, and dot/colon sanitization"
      : `skipped: ${REAL_TMUX_SKIP_REASON}`,
    async () => {
      const socket = `probe-64-int-${process.pid}`;
      const workDir = await makeTempDir("lane-tmux-int-");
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
            "#{session_id}\t#{window_id}\t#{pane_id}",
            "--",
            "/bin/bash",
          ],
          { encoding: "utf8" },
        );
        expect(seed.status).toBe(0);
        const [seedSess, seedWin, seedPane] = seed.stdout.trim().split("\t");
        const baseEnv = Object.fromEntries(
          Object.entries(process.env).filter(([k, v]) => typeof v === "string" && k !== "TMUX" && k !== "TMUX_PANE"),
        );
        const insideDriver = createDriver({
          socket,
          env: {
            ...baseEnv,
            TMUX: `/tmp/tmux-probe/${socket},1,0`,
            TMUX_PANE: seedPane,
          },
          pollIntervalMs: 50,
        });

        expect(await insideDriver.isCurrent(`tmux:session:${seedSess}:${seedPane}`)).toBe(true);
        expect(await insideDriver.isCurrent(`tmux:window:${seedWin}:${seedPane}`)).toBe(true);
        expect(await insideDriver.isCurrent(`tmux:pane:${seedPane}:${seedPane}`)).toBe(true);

        const winRef = await insideDriver.open(null, {
          name: "wr-inside-win",
          cwd: workDir,
          mode: "window",
          after: "current",
          focus: false,
          windows: [{ panes: [{ argv: [process.execPath, "-e", "setTimeout(()=>{}, 60000)"], agent: true }] }],
        });
        expect(winRef.startsWith("tmux:window:@")).toBe(true);
        expect(await insideDriver.find(null, "wr-inside-win")).toBe(winRef);
        expect(await insideDriver.isCurrent(winRef)).toBe(false);

        const paneId = winRef.split(":")[3];
        const winId = winRef.split(":")[2];
        expect(await insideDriver.adopt(null, paneId)).toBe(winRef);
        expect(await insideDriver.adopt(null, winId)).toBe(winRef);
        expect(await insideDriver.adopt(null, seedSess)).toBe(`tmux:session:${seedSess}:${seedPane}`);

        const g1 = await insideDriver.open(null, {
          name: "wr-g1",
          cwd: workDir,
          mode: "window",
          group: { project: "seed-proj" },
          focus: false,
          windows: [{ panes: [{ argv: [process.execPath, "-e", "setTimeout(()=>{}, 60000)"], agent: true }] }],
        });
        const g2 = await insideDriver.open(null, {
          name: "wr-g2",
          cwd: workDir,
          mode: "window",
          group: { project: "seed-proj" },
          focus: false,
          windows: [{ panes: [{ argv: [process.execPath, "-e", "setTimeout(()=>{}, 60000)"], agent: true }] }],
        });
        expect(g1.startsWith("tmux:window:@")).toBe(true);
        expect(g2.startsWith("tmux:window:@")).toBe(true);
        await insideDriver.close(g1);
        expect(await insideDriver.alive(g1)).toBe(false);
        expect(await insideDriver.alive(g2)).toBe(true);
        await insideDriver.close(g2);

        const dotRef = await insideDriver.open(null, {
          name: "v1.2:test",
          cwd: workDir,
          mode: "session",
          focus: true,
          windows: [{ panes: [{ argv: [process.execPath, "-e", "setTimeout(()=>{}, 60000)"], agent: true }] }],
        });
        expect(dotRef.startsWith("tmux:session:$")).toBe(true);
        expect(await insideDriver.find(null, "v1.2:test")).toBe(dotRef);
        await insideDriver.focus(dotRef);
        await insideDriver.close(dotRef);
        await insideDriver.close(winRef);
      } finally {
        killAndVerifyProbeSocket(socket);
      }
    },
    30000,
  );
});
