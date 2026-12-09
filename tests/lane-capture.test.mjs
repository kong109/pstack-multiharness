import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../plugins/pstack/skills/lane/scripts/lib/cli.mjs";
import { defaultContext } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { LaneError } from "../plugins/pstack/skills/lane/scripts/lib/errors.mjs";
import { writeLane, writePointer } from "../plugins/pstack/skills/lane/scripts/lib/lanes.mjs";

/** @type {string[]} */
const tempDirs = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

/**
 * @param {string} prefix
 * @returns {Promise<string>}
 */
async function makeTempDir(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/**
 * @param {string} cwd
 * @param {string[]} args
 */
function git(cwd, args) {
  execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    stdio: "ignore",
  });
}

/**
 * @param {string} root
 * @param {string} name
 * @returns {Promise<string>}
 */
async function initRepo(root, name = "repo") {
  const repoDir = join(root, name);
  await mkdir(repoDir, { recursive: true });
  git(repoDir, ["init", "-b", "main"]);
  await writeFile(join(repoDir, "README.md"), "hello\n", "utf8");
  git(repoDir, ["add", "README.md"]);
  git(repoDir, ["commit", "-m", "initial"]);
  return repoDir;
}

/**
 * @param {string} repoDir
 * @param {string} wtPath
 * @param {string} branch
 */
function addWorktree(repoDir, wtPath, branch) {
  git(repoDir, ["worktree", "add", "-b", branch, wtPath]);
}

/**
 * @param {{ cwd: string, stateDir: string, driver: import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").LaneDriver }} opts
 */
function makeHarness(opts) {
  let stdout = "";
  let stderr = "";
  const ctx = defaultContext({
    cwd: opts.cwd,
    dirs: {
      config: join(opts.stateDir, "config"),
      state: join(opts.stateDir, "state"),
    },
    stdout: {
      write(chunk) {
        stdout += chunk;
      },
    },
    stderr: {
      write(chunk) {
        stderr += chunk;
      },
    },
    driverFor: async () => opts.driver,
  });

  return {
    ctx,
    readStdout: () => stdout,
    readStderr: () => stderr,
  };
}

/**
 * @param {Partial<import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Lane>} overrides
 * @returns {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Lane}
 */
function makeLaneRecord(overrides) {
  return {
    handle: "feat",
    project: "repo",
    host: "local",
    mux: "rex",
    worktree: "/tmp/wt",
    branch: "feat",
    base: "main",
    agent: "stub",
    session: null,
    launch: null,
    epoch: "test-epoch-1",
    extraWindows: [],
    mode: "window",
    target: null,
    parentSession: null,
    headless: false,
    homecoming: null,
    createdAt: "2026-06-01T12:00:00.000Z",
    ...overrides,
  };
}

/**
 * @param {ReturnType<typeof createTestDriver>} driver
 * @param {string} worktree
 * @param {string | null} [host]
 */
async function openAgent(driver, worktree, host = null) {
  const session = await driver.open(host, {
    name: "lane-feat",
    cwd: worktree,
    windows: [{ panes: [{ agent: true, run: "agent" }] }],
    mode: "window",
    focus: false,
  });
  driver.setStatus(session, { state: "working" });
  return session;
}

describe("lane capture", () => {
  test("captures output with default 200-line limit", async () => {
    const root = await makeTempDir("lane-capture-");
    const repo = await initRepo(root);
    const wt = join(root, "repo__worktrees", "feat");
    addWorktree(repo, wt, "feat");

    const driver = createTestDriver();
    const session = await openAgent(driver, wt);
    for (let i = 1; i <= 250; i += 1) {
      await driver.send(session, `line-${i}`, { submit: true, paste: false });
    }

    const harness = makeHarness({ cwd: repo, stateDir: root, driver });
    await writeLane(harness.ctx.local, makeLaneRecord({ worktree: wt, session }));

    const code = await main(["capture", "feat"], harness.ctx);
    expect(code).toBe(0);
    expect(harness.readStderr()).toBe("");

    const outLines = harness.readStdout().slice(0, -1).split("\n");
    expect(outLines).toHaveLength(200);
    expect(outLines[0]).toBe("line-51");
    expect(outLines[199]).toBe("line-250");
    expect(harness.readStdout().endsWith("\n")).toBe(true);
  });

  test("truncates with -n and --lines even when driver returns more lines than requested", async () => {
    const root = await makeTempDir("lane-capture-");
    const repo = await initRepo(root);
    const wt = join(root, "repo__worktrees", "feat");
    addWorktree(repo, wt, "feat");

    const baseDriver = createTestDriver();
    const session = await openAgent(baseDriver, wt);
    const oversizedRaw = Array.from({ length: 20 }, (_, i) => `row-${i + 1}`).join("\n") + "\n";
    /** @type {Array<{ session: string, opts: { lines?: number } }>} */
    const captureCalls = [];
    const driver = {
      ...baseDriver,
      async capture(sessionRef, opts) {
        captureCalls.push({ session: sessionRef, opts });
        return oversizedRaw;
      },
    };

    const harnessShort = makeHarness({ cwd: repo, stateDir: root, driver });
    await writeLane(harnessShort.ctx.local, makeLaneRecord({ worktree: wt, session }));

    expect(await main(["capture", "-n", "3", "feat"], harnessShort.ctx)).toBe(0);
    expect(harnessShort.readStdout()).toBe("row-18\nrow-19\nrow-20\n");
    expect(captureCalls[0]).toEqual({ session, opts: {} });

    const harnessLong = makeHarness({ cwd: repo, stateDir: root, driver });
    expect(await main(["capture", "--lines", "2", "feat"], harnessLong.ctx)).toBe(0);
    expect(harnessLong.readStdout()).toBe("row-19\nrow-20\n");
    expect(captureCalls[1]).toEqual({ session, opts: {} });
  });

  test("returns exit 0 and writes nothing for --lines 0", async () => {
    const root = await makeTempDir("lane-capture-");
    const repo = await initRepo(root);
    const wt = join(root, "repo__worktrees", "feat");
    addWorktree(repo, wt, "feat");

    const driver = createTestDriver();
    const session = await openAgent(driver, wt);
    await driver.send(session, "some output", { submit: true, paste: false });

    const harness = makeHarness({ cwd: repo, stateDir: root, driver });
    await writeLane(harness.ctx.local, makeLaneRecord({ worktree: wt, session }));

    const code = await main(["capture", "--lines", "0", "feat"], harness.ctx);
    expect(code).toBe(0);
    expect(harness.readStdout()).toBe("");
    expect(harness.readStderr()).toBe("");
  });

  test("strips ANSI CSI, OSC, and 2-byte ESC sequences", async () => {
    const root = await makeTempDir("lane-capture-");
    const repo = await initRepo(root);
    const wt = join(root, "repo__worktrees", "feat");
    addWorktree(repo, wt, "feat");

    const baseDriver = createTestDriver();
    const session = await openAgent(baseDriver, wt);
    const driver = {
      ...baseDriver,
      async capture() {
        return [
          "\x1b[32mgreen\x1b[0m plain",
          "\x1b[2K\x1b[1;1Hcursor-move",
          "\x1b]0;window-title\x07after-osc-bel",
          "\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\",
          "\x1bMtwo-byte-esc\x1bE",
        ].join("\n") + "\n";
      },
    };

    const harness = makeHarness({ cwd: repo, stateDir: root, driver });
    await writeLane(harness.ctx.local, makeLaneRecord({ worktree: wt, session }));

    const code = await main(["capture", "feat"], harness.ctx);
    expect(code).toBe(0);
    expect(harness.readStdout()).toBe(
      "green plain\ncursor-move\nafter-osc-bel\nlink\ntwo-byte-esc\n",
    );
  });

  test("trims trailing blank lines including ANSI-only lines while preserving interior blanks", async () => {
    const root = await makeTempDir("lane-capture-");
    const repo = await initRepo(root);
    const wt = join(root, "repo__worktrees", "feat");
    addWorktree(repo, wt, "feat");

    const baseDriver = createTestDriver();
    const session = await openAgent(baseDriver, wt);
    const driver = {
      ...baseDriver,
      async capture() {
        return "\nfirst\n\nsecond\n   \n\t\n\x1b[0m   \x1b[31m\n\n";
      },
    };

    const harness = makeHarness({ cwd: repo, stateDir: root, driver });
    await writeLane(harness.ctx.local, makeLaneRecord({ worktree: wt, session }));

    const code = await main(["capture", "feat"], harness.ctx);
    expect(code).toBe(0);
    expect(harness.readStdout()).toBe("\nfirst\n\nsecond\n");
  });

  test("handles CRLF line endings and all-blank output", async () => {
    const root = await makeTempDir("lane-capture-");
    const repo = await initRepo(root);
    const wt = join(root, "repo__worktrees", "feat");
    addWorktree(repo, wt, "feat");

    const baseDriver = createTestDriver();
    const session = await openAgent(baseDriver, wt);

    const crlfDriver = {
      ...baseDriver,
      async capture() {
        return "alpha\r\nbeta\r\n   \r\n";
      },
    };
    const harness1 = makeHarness({ cwd: repo, stateDir: root, driver: crlfDriver });
    await writeLane(harness1.ctx.local, makeLaneRecord({ worktree: wt, session }));
    expect(await main(["capture", "feat"], harness1.ctx)).toBe(0);
    expect(harness1.readStdout()).toBe("alpha\nbeta\n");

    const blankDriver = {
      ...baseDriver,
      async capture() {
        return "   \r\n\t\n\x1b[0m\n";
      },
    };
    const harness2 = makeHarness({ cwd: repo, stateDir: root, driver: blankDriver });
    expect(await main(["capture", "feat"], harness2.ctx)).toBe(0);
    expect(harness2.readStdout()).toBe("");
  });

  test("exits 5 (agent_not_found) when lane has session: null", async () => {
    const root = await makeTempDir("lane-capture-");
    const repo = await initRepo(root);
    const wt = join(root, "repo__worktrees", "feat");
    addWorktree(repo, wt, "feat");

    const driver = createTestDriver();
    const harness = makeHarness({ cwd: repo, stateDir: root, driver });
    await writeLane(harness.ctx.local, makeLaneRecord({ worktree: wt, session: null }));

    const code = await main(["capture", "feat"], harness.ctx);
    expect(code).toBe(5);
    expect(harness.readStdout()).toBe("");
    expect(harness.readStderr()).toContain("agent_not_found");
  });

  test("exits 5 (agent_not_found) when driver.status returns null (exited agent)", async () => {
    const root = await makeTempDir("lane-capture-");
    const repo = await initRepo(root);
    const wt = join(root, "repo__worktrees", "feat");
    addWorktree(repo, wt, "feat");

    const driver = createTestDriver();
    const session = await openAgent(driver, wt);
    driver.exitProgram(session);

    const harness = makeHarness({ cwd: repo, stateDir: root, driver });
    await writeLane(harness.ctx.local, makeLaneRecord({ worktree: wt, session }));

    const code = await main(["capture", "feat"], harness.ctx);
    expect(code).toBe(5);
    expect(harness.readStdout()).toBe("");
    expect(harness.readStderr()).toContain("agent_not_found");
  });

  test("exits 5 (agent_not_found) for an unknown lane", async () => {
    const root = await makeTempDir("lane-capture-");
    const repo = await initRepo(root);

    const driver = createTestDriver();
    const harness = makeHarness({ cwd: repo, stateDir: root, driver });

    const code = await main(["capture", "does-not-exist"], harness.ctx);
    expect(code).toBe(5);
    expect(harness.readStdout()).toBe("");
    expect(harness.readStderr()).toContain("agent_not_found");
  });

  test("exits 4 (ambiguous_target) when target matches multiple lanes", async () => {
    const root = await makeTempDir("lane-capture-");
    const repoA = await initRepo(root, "proj-a");
    const repoB = await initRepo(root, "proj-b");
    const wtA = join(root, "proj-a__worktrees", "shared");
    const wtB = join(root, "proj-b__worktrees", "shared");
    addWorktree(repoA, wtA, "shared");
    addWorktree(repoB, wtB, "shared");

    const outside = join(root, "outside");
    await mkdir(outside, { recursive: true });

    const driver = createTestDriver();
    const sessionA = await openAgent(driver, wtA);
    const sessionB = await openAgent(driver, wtB);

    const harness = makeHarness({ cwd: outside, stateDir: root, driver });
    const laneA = makeLaneRecord({
      handle: "shared",
      project: "proj-a",
      worktree: wtA,
      branch: "shared",
      session: sessionA,
    });
    const laneB = makeLaneRecord({
      handle: "shared",
      project: "proj-b",
      worktree: wtB,
      branch: "shared",
      session: sessionB,
    });
    await writeLane(harness.ctx.local, laneA);
    await writeLane(harness.ctx.local, laneB);
    await writePointer(harness.ctx, laneA);
    await writePointer(harness.ctx, laneB);

    const code = await main(["capture", "shared"], harness.ctx);
    expect(code).toBe(4);
    expect(harness.readStdout()).toBe("");
    expect(harness.readStderr()).toContain("ambiguous_target");
  });

  test("exits 1 when host is unreachable or driver.capture fails", async () => {
    const root = await makeTempDir("lane-capture-");
    const repo = await initRepo(root);
    const wt = join(root, "repo__worktrees", "feat");
    addWorktree(repo, wt, "feat");

    const driver = createTestDriver();
    const session = await openAgent(driver, wt);
    driver.setUnreachable(null, true);

    const harness1 = makeHarness({ cwd: repo, stateDir: root, driver });
    await writeLane(harness1.ctx.local, makeLaneRecord({ worktree: wt, session }));
    expect(await main(["capture", "feat"], harness1.ctx)).toBe(1);
    expect(harness1.readStderr()).toContain("unreachable");

    driver.setUnreachable(null, false);
    const failingCaptureDriver = {
      ...driver,
      async capture() {
        throw new LaneError("error", "mux capture failed");
      },
    };
    const harness2 = makeHarness({ cwd: repo, stateDir: root, driver: failingCaptureDriver });
    expect(await main(["capture", "feat"], harness2.ctx)).toBe(1);
    expect(harness2.readStderr()).toContain("mux capture failed");
  });

  test.each([
    [["--lines=-1", "feat"]],
    [["--lines", "-1", "feat"]],
    [["-n", "abc", "feat"]],
    [["--lines", "1.5", "feat"]],
    [["--lines=", "feat"]],
    [["--lines", "65536", "feat"]],
    [["--lines", "999999", "feat"]],
  ])("exits 2 for invalid --lines %j", async (argv) => {
    const root = await makeTempDir("lane-capture-");
    const repo = await initRepo(root);
    const driver = createTestDriver();
    const harness = makeHarness({ cwd: repo, stateDir: root, driver });

    const code = await main(["capture", ...argv], harness.ctx);
    expect(code).toBe(2);
    expect(harness.readStdout()).toBe("");
    expect(harness.readStderr()).toContain("Error:");
  });

  test("accepts --lines 65535 (u16 max)", async () => {
    const root = await makeTempDir("lane-capture-");
    const repo = await initRepo(root);
    const wt = join(root, "repo__worktrees", "feat");
    addWorktree(repo, wt, "feat");

    const driver = createTestDriver();
    const session = await openAgent(driver, wt);
    await driver.send(session, "ok", { submit: true, paste: false });

    const harness = makeHarness({ cwd: repo, stateDir: root, driver });
    await writeLane(harness.ctx.local, makeLaneRecord({ worktree: wt, session }));

    const code = await main(["capture", "--lines", "65535", "feat"], harness.ctx);
    expect(code).toBe(0);
    expect(harness.readStdout()).toContain("ok\n");
  });

  test("exits 2 when <NAME> is missing", async () => {
    const root = await makeTempDir("lane-capture-");
    const repo = await initRepo(root);
    const driver = createTestDriver();
    const harness = makeHarness({ cwd: repo, stateDir: root, driver });

    const code = await main(["capture"], harness.ctx);
    expect(code).toBe(2);
    expect(harness.readStdout()).toBe("");
    expect(harness.readStderr()).toContain("missing required argument <name>");
  });

  test("trims trailing blank lines exceeding -n before slicing to -n lines", async () => {
    const root = await makeTempDir("lane-capture-");
    const repo = await initRepo(root);
    const wt = join(root, "repo__worktrees", "feat");
    addWorktree(repo, wt, "feat");

    const driver = createTestDriver();
    const session = await openAgent(driver, wt);
    await driver.send(session, "line-1\nline-2\nline-3\n   \n\t\n\n\n\n", {
      submit: true,
      paste: false,
    });

    const harness = makeHarness({ cwd: repo, stateDir: root, driver });
    await writeLane(harness.ctx.local, makeLaneRecord({ worktree: wt, session }));

    const code = await main(["capture", "-n", "2", "feat"], harness.ctx);
    expect(code).toBe(0);
    expect(harness.readStdout()).toBe("line-2\nline-3\n");
  });

  test("strips 3-byte intermediate ESC sequences (\\x1b(B) and C1 CSI sequences (\\x9b)", async () => {
    const root = await makeTempDir("lane-capture-");
    const repo = await initRepo(root);
    const wt = join(root, "repo__worktrees", "feat");
    addWorktree(repo, wt, "feat");

    const baseDriver = createTestDriver();
    const session = await openAgent(baseDriver, wt);
    const driver = {
      ...baseDriver,
      async capture() {
        return "\x1b(Breset-charset\x1b)0\n\x9b31mc1-red\x9b0m plain\n";
      },
    };

    const harness = makeHarness({ cwd: repo, stateDir: root, driver });
    await writeLane(harness.ctx.local, makeLaneRecord({ worktree: wt, session }));

    const code = await main(["capture", "feat"], harness.ctx);
    expect(code).toBe(0);
    expect(harness.readStdout()).toBe("reset-charset\nc1-red plain\n");
  });
});
