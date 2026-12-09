import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { main } from "../plugins/pstack/skills/lane/scripts/lib/cli.mjs";
import { defaultContext } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import {
  listPointers,
  projectOf,
  readLane,
  writeLane,
  writePointer,
} from "../plugins/pstack/skills/lane/scripts/lib/lanes.mjs";
import { cases as openParityCases } from "../tools/lane-parity/cases/open.mjs";
import { validateCase } from "../tools/lane-parity/policy.mjs";

const FIXED_NOW = new Date("2026-05-01T12:00:00.000Z");

const GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Lane Test",
  GIT_AUTHOR_EMAIL: "lane-test@example.com",
  GIT_COMMITTER_NAME: "Lane Test",
  GIT_COMMITTER_EMAIL: "lane-test@example.com",
};

function git(cwd, args) {
  const res = spawnSync("git", args, {
    cwd,
    env: GIT_ENV,
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

async function writeRelFile(root, relPath, content) {
  const full = join(root, relPath);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content, "utf8");
  return full;
}

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "lane-open-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function initRepo(repoDir, files = {}) {
  await mkdir(repoDir, { recursive: true });
  git(repoDir, ["init", "-b", "main"]);
  await writeRelFile(repoDir, "README.md", "hello\n");
  for (const [relPath, content] of Object.entries(files)) {
    await writeRelFile(repoDir, relPath, content);
  }
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-m", "init"]);
  return realpath(repoDir);
}

async function addWorktree(repoDir, wtDir, branch) {
  git(repoDir, ["worktree", "add", "-b", branch, wtDir]);
  return realpath(wtDir);
}

async function createHarness(rootDir, opts = {}) {
  const homeDir = join(rootDir, ".home");
  const configDir = join(rootDir, ".xdg-config", "lane");
  const stateDir = join(rootDir, ".xdg-state", "lane");
  const claudeDir = join(homeDir, ".claude");
  await mkdir(homeDir, { recursive: true });
  await mkdir(configDir, { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await mkdir(claudeDir, { recursive: true });

  const rexDriver = opts.driver ?? createTestDriver({ id: "rex", now: () => FIXED_NOW });
  const drivers = {
    rex: rexDriver,
    ...(opts.drivers ?? {}),
  };

  const baseEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: homeDir,
    XDG_CONFIG_HOME: join(rootDir, ".xdg-config"),
    XDG_STATE_HOME: join(rootDir, ".xdg-state"),
    CLAUDE_CONFIG_DIR: claudeDir,
    REX_BLOCK: "test-rex-block",
    ...(opts.env ?? {}),
  };

  function makeContext(cwd, streamSink) {
    return defaultContext({
      cwd,
      home: homeDir,
      env: baseEnv,
      dirs: { config: configDir, state: stateDir },
      now: opts.now ?? (() => FIXED_NOW),
      driverFor: async (mux) => {
        const d = drivers[mux];
        if (!d) throw new Error(`no test driver configured for "${mux}"`);
        return d;
      },
      stdout: {
        write(chunk) {
          streamSink.stdout += String(chunk);
          return true;
        },
      },
      stderr: {
        write(chunk) {
          streamSink.stderr += String(chunk);
          return true;
        },
      },
      ...(opts.contextOverrides ?? {}),
    });
  }

  async function run(argv, cwd) {
    const sink = { stdout: "", stderr: "" };
    const ctx = makeContext(cwd, sink);
    const code = await main(argv, ctx);
    return { code, stdout: sink.stdout, stderr: sink.stderr, ctx, driver: rexDriver, drivers };
  }

  return {
    homeDir,
    configDir,
    stateDir,
    claudeDir,
    driver: rexDriver,
    drivers,
    makeContext,
    run,
  };
}

async function seedLane(harness, cwd, wtPath, overrides = {}) {
  const ctx = harness.makeContext(cwd, { stdout: "", stderr: "" });
  const host = overrides.host ?? "local";
  const mux = overrides.mux ?? "rex";
  const io = await ctx.ioFor(host, mux);
  const project = overrides.project ?? (await projectOf(io, wtPath));
  const lane = {
    handle: overrides.handle ?? "feat-a",
    project,
    host,
    mux,
    worktree: wtPath,
    branch: overrides.branch ?? "feat-a",
    base: overrides.base ?? "main",
    agent: overrides.agent !== undefined ? overrides.agent : "claude",
    session: overrides.session !== undefined ? overrides.session : null,
    launch: overrides.launch !== undefined ? overrides.launch : null,
    epoch: overrides.epoch !== undefined ? overrides.epoch : null,
    extraWindows: overrides.extraWindows ?? [],
    mode: overrides.mode ?? "window",
    target: overrides.target !== undefined ? overrides.target : null,
    parentSession: overrides.parentSession !== undefined ? overrides.parentSession : null,
    headless: overrides.headless ?? false,
    homecoming: overrides.homecoming ?? null,
    createdAt: overrides.createdAt ?? "2026-05-01T10:00:00.000Z",
  };
  await writeLane(io, lane);
  await writePointer(ctx, lane);
  return lane;
}

describe("lane open CLI usage & boundary validation", () => {
  test("returns exit 2 when no name is given without --new", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"));
      const h = await createHarness(tmp);
      const res = await h.run(["open"], repo);
      expect(res.code).toBe(2);
      expect(res.stdout).toBe("");
      expect(res.stderr).toContain("Error:");
    });
  });

  test("returns exit 2 for --mode + -s conflict, invalid --mode, and conflicting brief flags", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"));
      const h = await createHarness(tmp);

      const conflictMode = await h.run(["open", "--mode", "window", "-s", "wt-a"], repo);
      expect(conflictMode.code).toBe(2);
      expect(conflictMode.stderr).toContain("--mode");

      const badMode = await h.run(["open", "--mode", "split", "wt-a"], repo);
      expect(badMode.code).toBe(2);
      expect(badMode.stderr).toContain("window");

      const conflictPrompt = await h.run(["open", "-p", "hi", "-P", "brief.md", "wt-a"], repo);
      expect(conflictPrompt.code).toBe(2);
      expect(conflictPrompt.stderr).toContain("--prompt");

      const conflictEditor = await h.run(["open", "-p", "hi", "-e", "wt-a"], repo);
      expect(conflictEditor.code).toBe(2);

      const unknownFlag = await h.run(["open", "--bogus", "wt-a"], repo);
      expect(unknownFlag.code).toBe(2);
    });
  });

  test("returns exit 1 (not 5) with ✗ message when a single target is not found", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"));
      const h = await createHarness(tmp);

      const res = await h.run(["open", "does-not-exist"], repo);
      expect(res.code).toBe(1);
      expect(res.stdout).toBe("");
      expect(res.stderr).toContain("✗ ");
      expect(res.stderr).not.toContain("Error:");
    });
  });
});

describe("lane open local lifecycle, focus, background, headless, and untracked worktrees", () => {
  test("opens a closed lane, persists session/launch/epoch, and prints Rex output", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"));
      const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "feat-alpha"), "feat-alpha");
      const h = await createHarness(tmp);
      await seedLane(h, repo, wt, {
        handle: "feat-alpha",
        branch: "feat-alpha",
        mode: "window",
        session: null,
      });

      const res = await h.run(["open", "feat-alpha"], repo);
      expect(res.code).toBe(0);
      expect(res.stderr).toBe("");
      expect(res.stdout).toBe(
        `✓ Opened Rex window for 'feat-alpha'\n  Worktree: ${wt}\n`,
      );

      expect(h.driver.calls.open).toHaveLength(1);
      expect(h.driver.calls.open[0].opts.name).toBe("wr-feat-alpha");
      expect(h.driver.calls.open[0].opts.mode).toBe("window");
      expect(h.driver.calls.open[0].opts.focus).toBe(true);
      expect(h.driver.calls.open[0].opts.cwd).toBe(wt);

      const updated = await readLane(res.ctx.local, wt);
      expect(updated).not.toBeNull();
      expect(updated.session).toBe(h.driver.calls.open[0].session);
      expect(updated.epoch).toBe("test-epoch-1");
      expect(updated.launch).toEqual({ at: FIXED_NOW.toISOString(), prompted: false });
      expect(updated.headless).toBe(false);
    });
  });

  test("focuses an alive lane without reopening, and respects -b/--background on alive and closed lanes", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"));
      const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "feat-live"), "feat-live");
      const h = await createHarness(tmp);
      await seedLane(h, repo, wt, {
        handle: "feat-live",
        branch: "feat-live",
        mode: "window",
        session: null,
      });

      const first = await h.run(["open", "-b", "feat-live"], repo);
      expect(first.code).toBe(0);
      expect(h.driver.calls.open).toHaveLength(1);
      expect(h.driver.calls.open[0].opts.focus).toBe(false);
      const sessionRef = h.driver.calls.open[0].session;

      const focusRes = await h.run(["open", "feat-live"], repo);
      expect(focusRes.code).toBe(0);
      expect(h.driver.calls.open).toHaveLength(1);
      expect(h.driver.calls.focus).toEqual([{ session: sessionRef }]);
      expect(focusRes.stdout).toBe(
        `✓ Switched to existing Rex window for 'feat-live'\n  Worktree: ${wt}\n`,
      );

      const keepRes = await h.run(["open", "--background", "feat-live"], repo);
      expect(keepRes.code).toBe(0);
      expect(h.driver.calls.open).toHaveLength(1);
      expect(h.driver.calls.focus).toHaveLength(1);
      expect(keepRes.stdout).toBe(
        `✓ Kept existing Rex window for 'feat-live'\n  Worktree: ${wt}\n`,
      );
    });
  });

  test("promotes a headless lane to managed with live session and headless: false", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"));
      const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "headless-wt"), "headless-wt");
      const h = await createHarness(tmp);
      await seedLane(h, repo, wt, {
        handle: "headless-wt",
        branch: "headless-wt",
        mode: "session",
        session: null,
        headless: true,
      });

      const res = await h.run(["open", "headless-wt"], repo);
      expect(res.code).toBe(0);
      expect(res.stdout).toBe(
        `✓ Opened Rex session for 'headless-wt'\n  Worktree: ${wt}\n`,
      );
      expect(h.driver.calls.open).toHaveLength(1);
      expect(h.driver.calls.open[0].opts.mode).toBe("session");

      const updated = await readLane(res.ctx.local, wt);
      expect(updated.headless).toBe(false);
      expect(updated.session).toBe(h.driver.calls.open[0].session);
      expect(updated.epoch).toBe("test-epoch-1");
      expect(updated.launch).toEqual({ at: FIXED_NOW.toISOString(), prompted: false });
    });
  });

  test("opens an untracked git worktree and creates lane.json and a local pointer", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"));
      const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "raw-wt"), "feat/raw-wt");
      const h = await createHarness(tmp);

      const res = await h.run(["open", "raw-wt"], repo);
      expect(res.code).toBe(0);
      expect(res.stderr).toBe("");
      expect(res.stdout).toBe(
        `✓ Opened Rex session for 'raw-wt'\n  Worktree: ${wt}\n`,
      );

      const lane = await readLane(res.ctx.local, wt);
      expect(lane).not.toBeNull();
      expect(lane.handle).toBe("raw-wt");
      expect(lane.branch).toBe("feat/raw-wt");
      expect(lane.base).toBe("main");
      expect(lane.host).toBe("local");
      expect(lane.mux).toBe("rex");
      expect(lane.mode).toBe("session");
      expect(lane.headless).toBe(false);
      expect(lane.homecoming).toBeNull();
      expect(lane.createdAt).toBe(FIXED_NOW.toISOString());

      const pointers = await listPointers(res.ctx);
      expect(pointers.some((p) => p.handle === "raw-wt" && p.worktree === wt)).toBe(true);
    });
  });

  test("attaches and focuses a pre-existing mux window for an untracked worktree", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"));
      const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "existing-wt"), "existing-wt");
      const h = await createHarness(tmp);

      const preExisting = await h.driver.open(null, {
        name: "wr-existing-wt",
        cwd: wt,
        windows: [{ panes: [{}] }],
        mode: "session",
        focus: false,
      });

      const res = await h.run(["open", "existing-wt"], repo);
      expect(res.code).toBe(0);
      expect(res.stdout).toBe(
        `✓ Switched to existing Rex session for 'existing-wt'\n  Worktree: ${wt}\n`,
      );
      expect(h.driver.calls.open).toHaveLength(1);
      expect(h.driver.calls.focus).toEqual([{ session: preExisting }]);

      const lane = await readLane(res.ctx.local, wt);
      expect(lane).not.toBeNull();
      expect(lane.session).toBe(preExisting);
    });
  });

  test("resolves target by branch name and infers current worktree with --new", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"));
      const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "feat-login"), "feat/login");
      const h = await createHarness(tmp);
      await seedLane(h, repo, wt, {
        handle: "feat-login",
        branch: "feat/login",
        mode: "window",
        session: null,
      });

      const byBranch = await h.run(["open", "feat/login"], repo);
      expect(byBranch.code).toBe(0);
      expect(byBranch.stdout).toContain("✓ Opened Rex window for 'feat/login'");
      expect(h.driver.calls.open).toHaveLength(1);

      const byCwdNew = await h.run(["open", "--new"], wt);
      expect(byCwdNew.code).toBe(0);
      expect(byCwdNew.stdout).toContain("✓ Opened Rex window for 'feat-login'");
      expect(h.driver.calls.open).toHaveLength(2);
      expect(h.driver.calls.open[1].opts.name).toBe("wr-feat-login-2");
    });
  });
});

describe("lane open --new, mode change, --target-name, and --parent-session", () => {
  test("-n/--new probes -2 and -3, appends extraWindows, and preserves primary session/launch/epoch", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"));
      const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "multi-win"), "multi-win");
      const h = await createHarness(tmp);
      await seedLane(h, repo, wt, {
        handle: "multi-win",
        branch: "multi-win",
        mode: "window",
        session: null,
      });

      const first = await h.run(["open", "multi-win"], repo);
      expect(first.code).toBe(0);
      const primaryRef = h.driver.calls.open[0].session;
      const before = await readLane(first.ctx.local, wt);

      h.driver.setEpoch("test-epoch-2");
      const second = await h.run(["open", "-n", "multi-win"], repo);
      expect(second.code).toBe(0);
      expect(h.driver.calls.open[1].opts.name).toBe("wr-multi-win-2");
      const extra1 = h.driver.calls.open[1].session;

      const third = await h.run(["open", "--new", "multi-win"], repo);
      expect(third.code).toBe(0);
      expect(h.driver.calls.open[2].opts.name).toBe("wr-multi-win-3");
      const extra2 = h.driver.calls.open[2].session;

      const after = await readLane(third.ctx.local, wt);
      expect(after.session).toBe(primaryRef);
      expect(after.launch).toEqual(before.launch);
      expect(after.epoch).toBe("test-epoch-1");
      expect(after.extraWindows).toEqual([extra1, extra2]);
    });
  });

  test("-n/--new is refused in session mode (explicit flag and stored mode)", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"));
      const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "sess-lane"), "sess-lane");
      const h = await createHarness(tmp);
      await seedLane(h, repo, wt, {
        handle: "sess-lane",
        branch: "sess-lane",
        mode: "session",
        session: null,
      });

      const explicitMode = await h.run(["open", "--new", "--mode", "session", "sess-lane"], repo);
      expect(explicitMode.code).toBe(1);
      expect(explicitMode.stderr).toContain("--new is not supported in session mode");

      const shortFlag = await h.run(["open", "-n", "-s", "sess-lane"], repo);
      expect(shortFlag.code).toBe(1);
      expect(shortFlag.stderr).toContain("--new is not supported in session mode");

      const storedMode = await h.run(["open", "--new", "sess-lane"], repo);
      expect(storedMode.code).toBe(1);
      expect(storedMode.stderr).toContain("--new is not supported in session mode");
      expect(h.driver.calls.open).toHaveLength(0);
    });
  });

  test("mode change closes primary and extraWindows, clears extraWindows, and persists new mode", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"));
      const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "switch-wt"), "switch-wt");
      const h = await createHarness(tmp);
      await seedLane(h, repo, wt, {
        handle: "switch-wt",
        branch: "switch-wt",
        mode: "window",
        session: null,
      });

      await h.run(["open", "switch-wt"], repo);
      await h.run(["open", "-n", "switch-wt"], repo);
      const win1 = h.driver.calls.open[0].session;
      const win2 = h.driver.calls.open[1].session;

      const toSession = await h.run(["open", "-s", "switch-wt"], repo);
      expect(toSession.code).toBe(0);
      expect(toSession.stdout).toContain("✓ Opened Rex session for 'switch-wt'");
      expect(h.driver.calls.close.map((c) => c.session)).toEqual([win1, win2]);
      expect(await h.driver.alive(win1)).toBe(false);
      expect(await h.driver.alive(win2)).toBe(false);

      const sessRef = h.driver.calls.open[2].session;
      const afterSession = await readLane(toSession.ctx.local, wt);
      expect(afterSession.mode).toBe("session");
      expect(afterSession.session).toBe(sessRef);
      expect(afterSession.extraWindows).toEqual([]);

      const toWindow = await h.run(["open", "--mode", "window", "switch-wt"], repo);
      expect(toWindow.code).toBe(0);
      expect(toWindow.stdout).toContain("✓ Opened Rex window for 'switch-wt'");
      expect(await h.driver.alive(sessRef)).toBe(false);
      const afterWindow = await readLane(toWindow.ctx.local, wt);
      expect(afterWindow.mode).toBe("window");
    });
  });

  test("invalid layout on mode change (fromWindowsKey in window mode) fails before closing live session", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"), {
        ".lane.yaml": [
          "mode: session",
          "windows:",
          "  - name: main",
          "    panes:",
          "      - command: <agent>",
          "",
        ].join("\n"),
      });
      const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "win-cfg"), "win-cfg");
      const h = await createHarness(tmp);
      await seedLane(h, repo, wt, {
        handle: "win-cfg",
        branch: "win-cfg",
        mode: "session",
        session: null,
      });

      const opened = await h.run(["open", "win-cfg"], repo);
      expect(opened.code).toBe(0);
      const liveRef = h.driver.calls.open[0].session;

      const failed = await h.run(["open", "--mode", "window", "win-cfg"], repo);
      expect(failed.code).toBe(1);
      expect(failed.stderr).toContain("'windows' configuration requires 'mode: session'");
      expect(await h.driver.alive(liveRef)).toBe(true);
      expect(h.driver.calls.close).toHaveLength(0);
    });
  });

  test("--target-name slugifies, persists across reopens, and refuses collisions with other sessions", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"));
      const wt1 = await addWorktree(repo, join(tmp, "repo__worktrees", "wt-one"), "wt-one");
      const wt2 = await addWorktree(repo, join(tmp, "repo__worktrees", "wt-two"), "wt-two");
      const h = await createHarness(tmp);
      await seedLane(h, repo, wt1, { handle: "wt-one", branch: "wt-one", mode: "window" });
      await seedLane(h, repo, wt2, { handle: "wt-two", branch: "wt-two", mode: "window" });

      const open1 = await h.run(["open", "--target-name", "My Custom Tab!", "wt-one"], repo);
      expect(open1.code).toBe(0);
      expect(h.driver.calls.open[0].opts.name).toBe("wr-my-custom-tab");
      const lane1 = await readLane(open1.ctx.local, wt1);
      expect(lane1.target).toBe("my-custom-tab");

      const collide = await h.run(["open", "--target-name", "my-custom-tab", "wt-two"], repo);
      expect(collide.code).toBe(1);
      expect(collide.stderr).toContain(
        "A Rex window named 'wr-my-custom-tab' already exists. Use a different target name.",
      );
      expect(h.driver.calls.open).toHaveLength(1);

      const ownFocus = await h.run(["open", "--target-name", "my-custom-tab", "wt-one"], repo);
      expect(ownFocus.code).toBe(0);
      expect(h.driver.calls.open).toHaveLength(1);
      expect(h.driver.calls.focus).toEqual([{ session: lane1.session }]);

      await h.driver.close(lane1.session);
      const reopen = await h.run(["open", "wt-one"], repo);
      expect(reopen.code).toBe(0);
      expect(h.driver.calls.open).toHaveLength(2);
      expect(h.driver.calls.open[1].opts.name).toBe("wr-my-custom-tab");
    });
  });

  test("--parent-session validates, persists, clears sessionGrouping, and is refused in session mode", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"), {
        ".lane.yaml": "mode: window\nsession_grouping: source_tab\n",
      });
      const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "parent-wt"), "parent-wt");
      const h = await createHarness(tmp);
      await seedLane(h, repo, wt, { handle: "parent-wt", branch: "parent-wt", mode: "window" });

      const badBlank = await h.run(["open", "--parent-session", "   ", "parent-wt"], repo);
      expect(badBlank.code).toBe(1);
      expect(badBlank.stderr).toContain("Parent session cannot be empty");

      const badSession = await h.run(["open", "-s", "--parent-session", "Main", "parent-wt"], repo);
      expect(badSession.code).toBe(1);
      expect(badSession.stderr).toContain("--parent-session requires window mode");

      const ok = await h.run(["open", "--parent-session", "Main Session", "parent-wt"], repo);
      expect(ok.code).toBe(0);
      expect(h.driver.calls.open[0].opts.group).toBeUndefined();
      expect(h.driver.calls.open[0].opts.parentSession).toBe("Main Session");
      const updated = await readLane(ok.ctx.local, wt);
      expect(updated.parentSession).toBe("Main Session");
      expect(h.driver.readParentSession(updated.session)).toBe("Main Session");

      await h.driver.close(updated.session);
      const reopen = await h.run(["open", "parent-wt"], repo);
      expect(reopen.code).toBe(0);
      expect(h.driver.calls.open[1].opts.parentSession).toBe("Main Session");
      const reopened = await readLane(reopen.ctx.local, wt);
      expect(reopened.parentSession).toBe("Main Session");
      expect(h.driver.readParentSession(reopened.session)).toBe("Main Session");

      const toSession = await h.run(["open", "-s", "parent-wt"], repo);
      expect(toSession.code).toBe(0);
      expect(h.driver.calls.open[2].opts.mode).toBe("session");
      expect(h.driver.calls.open[2].opts.parentSession).toBeUndefined();
      const inSession = await readLane(toSession.ctx.local, wt);
      expect(inSession.parentSession).toBeNull();
      expect(h.driver.readParentSession(inSession.session)).toBeNull();
    });
  });

  test("reopens a stored session-mode lane as a session even with session_grouping: source_tab", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"), {
        ".lane.yaml": "mode: session\nsession_grouping: source_tab\n",
      });
      const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "keep-sess"), "keep-sess");
      const h = await createHarness(tmp);
      await seedLane(h, repo, wt, {
        handle: "keep-sess",
        branch: "keep-sess",
        mode: "session",
        headless: false,
        session: null,
      });

      const res = await h.run(["open", "keep-sess"], repo);
      expect(res.code).toBe(0);
      expect(h.driver.calls.open[0].opts.mode).toBe("session");
      expect(h.driver.calls.open[0].opts.group).toBeUndefined();
    });
  });
});

describe("lane open --continue, briefs, --run-hooks, --force-files, --config, --mux, and trust", () => {
  test("-c/--continue passes resume: true into the agent pane command", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"));
      const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "cont-wt"), "cont-wt");
      const h = await createHarness(tmp);
      await seedLane(h, repo, wt, { handle: "cont-wt", branch: "cont-wt", mode: "window" });

      const res = await h.run(["open", "-c", "cont-wt"], repo);
      expect(res.code).toBe(0);
      const agentPane = h.driver.calls.open[0].opts.windows[0].panes.find((p) => p.agent);
      expect(agentPane?.run).toContain("--continue");
    });
  });

  test("-p, -P, -e, and --prompt-file-only write .lane/brief-*.md verbatim and exclude .lane/", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"));
      const wtInline = await addWorktree(repo, join(tmp, "repo__worktrees", "wt-inline"), "wt-inline");
      const wtFile = await addWorktree(repo, join(tmp, "repo__worktrees", "wt-file"), "wt-file");
      const wtOnly = await addWorktree(repo, join(tmp, "repo__worktrees", "wt-only"), "wt-only");
      const wtEditor = await addWorktree(repo, join(tmp, "repo__worktrees", "wt-editor"), "wt-editor");

      const editorScript = await writeRelFile(
        tmp,
        "fake-editor.sh",
        '#!/bin/sh\nprintf "From editor body\\n" > "$1"\n',
      );
      await chmod(editorScript, 0o755);

      const h = await createHarness(tmp, { env: { EDITOR: editorScript } });
      await seedLane(h, repo, wtInline, { handle: "wt-inline", branch: "wt-inline", mode: "window" });
      await seedLane(h, repo, wtFile, { handle: "wt-file", branch: "wt-file", mode: "window" });
      await seedLane(h, repo, wtOnly, { handle: "wt-only", branch: "wt-only", mode: "window" });
      await seedLane(h, repo, wtEditor, { handle: "wt-editor", branch: "wt-editor", mode: "window" });

      const rawPrompt = "Fix {{ branch }} literally";
      const resInline = await h.run(["open", "-p", rawPrompt, "wt-inline"], repo);
      expect(resInline.code).toBe(0);
      const briefFiles = (await readdir(join(wtInline, ".lane"))).filter((f) => f.startsWith("brief-"));
      expect(briefFiles).toHaveLength(1);
      expect(await readFile(join(wtInline, ".lane", briefFiles[0]), "utf8")).toBe(rawPrompt);
      const excludeText = await readFile(join(repo, ".git", "info", "exclude"), "utf8");
      expect(excludeText).toContain(".lane/");
      const inlinePane = h.driver.calls.open[0].opts.windows[0].panes.find((p) => p.agent);
      expect(inlinePane?.run).toContain(`.lane/${briefFiles[0]}`);
      expect((await readLane(resInline.ctx.local, wtInline)).launch?.prompted).toBe(true);

      await writeRelFile(repo, "brief.md", "---\nagent: claude\n---\nPrompt from file body\n");
      const resFile = await h.run(["open", "-P", "brief.md", "wt-file"], repo);
      expect(resFile.code).toBe(0);
      const fileBriefs = (await readdir(join(wtFile, ".lane"))).filter((f) => f.startsWith("brief-"));
      expect(fileBriefs).toHaveLength(1);
      expect(await readFile(join(wtFile, ".lane", fileBriefs[0]), "utf8")).toBe(
        "Prompt from file body\n",
      );

      const resOnly = await h.run(["open", "-p", "File only body", "--prompt-file-only", "wt-only"], repo);
      expect(resOnly.code).toBe(0);
      const onlyBriefs = (await readdir(join(wtOnly, ".lane"))).filter((f) => f.startsWith("brief-"));
      expect(onlyBriefs).toHaveLength(1);
      const onlyPane = h.driver.calls.open[2].opts.windows[0].panes.find((p) => p.agent);
      expect(onlyPane?.run).not.toContain(".lane/brief-");
      expect((await readLane(resOnly.ctx.local, wtOnly)).launch?.prompted).toBe(false);

      const resEditor = await h.run(["open", "-e", "wt-editor"], repo);
      expect(resEditor.code).toBe(0);
      const edBriefs = (await readdir(join(wtEditor, ".lane"))).filter((f) => f.startsWith("brief-"));
      expect(edBriefs).toHaveLength(1);
      expect(await readFile(join(wtEditor, ".lane", edBriefs[0]), "utf8")).toBe("From editor body");
    });
  });

  test("config prompt_file_only allows prompt on non-agent panes, while default rejects unconsumed prompt", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"), {
        ".lane.yaml": [
          "mode: window",
          "panes:",
          "  - command: clear",
          "",
        ].join("\n"),
      });
      const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "no-agent"), "no-agent");
      const h = await createHarness(tmp);
      await seedLane(h, repo, wt, { handle: "no-agent", branch: "no-agent", mode: "window" });

      const rejected = await h.run(["open", "-p", "needs agent", "no-agent"], repo);
      expect(rejected.code).toBe(1);
      expect(rejected.stderr).toContain("no pane is configured to run the agent");

      await writeRelFile(
        repo,
        "file-only.yaml",
        [
          "mode: window",
          "prompt_file_only: true",
          "panes:",
          "  - command: clear",
          "",
        ].join("\n"),
      );
      const allowed = await h.run(
        ["open", "--config", "file-only.yaml", "-p", "file only config", "no-agent"],
        repo,
      );
      expect(allowed.code).toBe(0);
      const briefs = (await readdir(join(wt, ".lane"))).filter((f) => f.startsWith("brief-"));
      expect(briefs).toHaveLength(1);
    });
  });

  test("propagates timeout exit code 124 for single-target open", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"));
      const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "timeout-wt"), "timeout-wt");
      const { LaneError } = await import("../plugins/pstack/skills/lane/scripts/lib/errors.mjs");
      const baseDriver = createTestDriver({ id: "rex", now: () => FIXED_NOW });
      const timeoutDriver = {
        ...baseDriver,
        async open() {
          throw new LaneError("timeout", "Timed out waiting for agent to start before sending brief");
        },
      };
      const h = await createHarness(tmp, { driver: timeoutDriver });
      await seedLane(h, repo, wt, { handle: "timeout-wt", branch: "timeout-wt", mode: "window" });

      const res = await h.run(["open", "timeout-wt"], repo);
      expect(res.code).toBe(124);
      expect(res.stderr).toContain("timeout:");
    });
  });

  test("--run-hooks and --force-files are off by default and work when passed (including monorepo relDir)", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"), {
        ".gitignore": "CLAUDE.local.md\nbackend/.env\nbackend/shared.txt\nbackend/hook-ran.txt\n",
        "backend/.lane.yaml": [
          "mode: window",
          "files:",
          "  copy:",
          "    - .env",
          "  symlink:",
          "    - shared.txt",
          "post_create:",
          '  - printf "%s|%s|%s|%s" "$LANE_HANDLE" "$LANE_WORKTREE_PATH" "$LANE_PROJECT_ROOT" "$LANE_CONFIG_DIR" > hook-ran.txt',
          "",
        ].join("\n"),
        "backend/app.txt": "ok\n",
      });
      await writeRelFile(repo, "backend/.env", "TOKEN=dev\n");
      await writeRelFile(repo, "backend/shared.txt", "shared-val\n");
      await writeRelFile(repo, "CLAUDE.local.md", "# root claude\n");

      const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "mono-wt"), "mono-wt");
      const h = await createHarness(tmp);
      await seedLane(h, repo, wt, { handle: "mono-wt", branch: "mono-wt", mode: "window" });

      const subCwd = join(repo, "backend");
      const plain = await h.run(["open", "mono-wt"], subCwd);
      expect(plain.code).toBe(0);
      expect(existsSync(join(wt, "backend", ".env"))).toBe(false);
      expect(existsSync(join(wt, "backend", "hook-ran.txt"))).toBe(false);
      expect(h.driver.calls.open[0].opts.cwd).toBe(join(wt, "backend"));

      const withFlags = await h.run(
        ["open", "--new", "--force-files", "--run-hooks", "mono-wt"],
        subCwd,
      );
      expect(withFlags.code).toBe(0);
      expect(withFlags.stdout).toContain("Running setup commands...\n");
      expect(withFlags.stdout).toContain("✓ Setup complete\n");
      expect(withFlags.stdout).toContain("✓ Opened Rex window for 'mono-wt'");

      expect(await readFile(join(wt, "backend", ".env"), "utf8")).toBe("TOKEN=dev\n");
      const sharedLink = join(wt, "backend", "shared.txt");
      expect((await lstat(sharedLink)).isSymbolicLink()).toBe(true);
      expect(isAbsolute(await readlink(sharedLink))).toBe(false);

      const claudeLink = join(wt, "backend", "CLAUDE.local.md");
      expect((await lstat(claudeLink)).isSymbolicLink()).toBe(true);
      expect(await realpath(claudeLink)).toBe(await realpath(join(repo, "CLAUDE.local.md")));

      const hookRecord = await readFile(join(wt, "backend", "hook-ran.txt"), "utf8");
      const [handleVar, wtVar, rootVar, cfgVar] = hookRecord.split("|");
      expect(handleVar).toBe("mono-wt");
      expect(wtVar).toBe(wt);
      expect(rootVar).toBe(repo);
      expect(cfgVar).toBe(join(wt, "backend"));
    });
  });

  test("--config loads alternate config file and --mux selects another driver", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"));
      const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "alt-wt"), "alt-wt");
      await writeRelFile(
        repo,
        "alt-config.yaml",
        "mode: session\nwindow_prefix: alt-\n",
      );

      const tmuxDriver = createTestDriver({ id: "tmux", now: () => FIXED_NOW });
      const h = await createHarness(tmp, { drivers: { tmux: tmuxDriver } });
      await seedLane(h, repo, wt, {
        handle: "alt-wt",
        branch: "alt-wt",
        mode: "window",
        headless: true,
      });

      const res = await h.run(["open", "--config", "alt-config.yaml", "--mux", "tmux", "alt-wt"], repo);
      expect(res.code).toBe(0);
      expect(res.stdout).toBe(
        `✓ Opened tmux window for 'alt-wt'\n  Worktree: ${wt}\n`,
      );
      expect(tmuxDriver.calls.open).toHaveLength(1);
      expect(tmuxDriver.calls.open[0].opts.name).toBe("alt-alt-wt");
      expect(h.driver.calls.open).toHaveLength(0);

      const lane = await readLane(res.ctx.local, wt);
      expect(lane.mux).toBe("tmux");
    });
  });

  test("preapprove updates trust store and prints trust warnings to stderr without blocking open", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"));
      const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "trust-wt"), "trust-wt");
      const h = await createHarness(tmp);
      await seedLane(h, repo, wt, { handle: "trust-wt", branch: "trust-wt", mode: "window" });

      const first = await h.run(["open", "trust-wt"], repo);
      expect(first.code).toBe(0);
      expect(first.stderr).toBe("");
      const claudeJson = JSON.parse(await readFile(join(h.claudeDir, ".claude.json"), "utf8"));
      expect(claudeJson.projects[repo]?.hasTrustDialogAccepted).toBe(true);

      await writeFile(join(h.claudeDir, ".claude.json"), "{invalid json", "utf8");
      await h.driver.close(h.driver.calls.open[0].session);

      const second = await h.run(["open", "trust-wt"], repo);
      expect(second.code).toBe(0);
      expect(second.stderr).toContain("warning: claude folder trust warning:");
      expect(second.stdout).toContain("✓ Opened Rex window for 'trust-wt'");
    });
  });
});

describe("lane open multi-worktree batch and remote lane behavior", () => {
  test("opens multiple worktrees, handles partial failure, total failure, and multi-target flag refusals", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"));
      const wt1 = await addWorktree(repo, join(tmp, "repo__worktrees", "batch-1"), "batch-1");
      const wt2 = await addWorktree(repo, join(tmp, "repo__worktrees", "batch-2"), "batch-2");
      const h = await createHarness(tmp);
      await seedLane(h, repo, wt1, { handle: "batch-1", branch: "batch-1", mode: "window" });
      await seedLane(h, repo, wt2, { handle: "batch-2", branch: "batch-2", mode: "window" });

      const promptMulti = await h.run(["open", "-p", "hi", "batch-1", "batch-2"], repo);
      expect(promptMulti.code).toBe(1);
      expect(promptMulti.stderr).toContain("Prompt arguments (-p, -P, -e) cannot be used when opening multiple worktrees");

      const targetMulti = await h.run(["open", "--target-name", "x", "batch-1", "batch-2"], repo);
      expect(targetMulti.code).toBe(1);
      expect(targetMulti.stderr).toContain("--target-name and --parent-session cannot be used when opening multiple worktrees");

      const parentMulti = await h.run(["open", "--parent-session", "x", "batch-1", "batch-2"], repo);
      expect(parentMulti.code).toBe(1);
      expect(parentMulti.stderr).toContain("--target-name and --parent-session cannot be used when opening multiple worktrees");

      const bothOk = await h.run(["open", "batch-1", "batch-2"], repo);
      expect(bothOk.code).toBe(0);
      expect(bothOk.stdout).toContain("✓ Opened Rex window for 'batch-1'");
      expect(bothOk.stdout).toContain("✓ Opened Rex window for 'batch-2'");

      const partial = await h.run(["open", "batch-1", "no-such-wt"], repo);
      expect(partial.code).toBe(1);
      expect(partial.stdout).toContain("✓ Switched to existing Rex window for 'batch-1'");
      expect(partial.stderr).toContain("✗ ");
      expect(partial.stderr).toContain("Error: Failed to open 1 of 2 worktrees");

      const allFail = await h.run(["open", "missing-1", "missing-2"], repo);
      expect(allFail.code).toBe(1);
      expect(allFail.stderr).toContain("Error: Failed to open all 2 worktrees");
    });
  });

  test("handles remote lane focus, background keep, dead reopen, and refuses all 7 unsupported flags", async () => {
    await withTempDir(async (tmp) => {
      const localRepo = await initRepo(join(tmp, "local-repo"));
      const localWt = await addWorktree(
        localRepo,
        join(tmp, "local-repo__worktrees", "local-wt"),
        "local-wt",
      );
      const remoteRepo = await initRepo(join(tmp, "remote-repo"));
      const remoteWt = await addWorktree(
        remoteRepo,
        join(tmp, "remote-repo__worktrees", "rem-wt"),
        "rem-wt",
      );

      const h = await createHarness(tmp);
      await writeRelFile(
        h.configDir,
        "config.yaml",
        [
          "hosts:",
          "  box:",
          "    os: macos",
          `    projects: ${join(tmp, "remote-projects")}`,
          "    rex: rex-box",
          "",
        ].join("\n"),
      );

      const localProject = await projectOf(h.makeContext(localRepo, { stdout: "", stderr: "" }).local, localRepo);
      await seedLane(h, localRepo, localWt, {
        handle: "local-wt",
        branch: "local-wt",
        project: localProject,
        mode: "window",
      });

      const liveRemoteRef = await h.driver.open("rex-box", {
        name: "wr-rem-wt",
        cwd: remoteWt,
        windows: [{ panes: [{ run: "claude", agent: true }] }],
        mode: "window",
        focus: false,
      });

      await seedLane(h, localRepo, remoteWt, {
        handle: "rem-wt",
        branch: "rem-wt",
        project: localProject,
        host: "box",
        mux: "rex",
        mode: "window",
        session: liveRemoteRef,
      });

      const unsupportedFlagCases = [
        { argv: ["open", "-p", "hi", "local-wt", "rem-wt"], label: null },
        { argv: ["open", "-p", "hi", "rem-wt"], label: "Prompt arguments (-p, -P, -e)" },
        { argv: ["open", "-c", "rem-wt"], label: "--continue" },
        { argv: ["open", "-n", "rem-wt"], label: "--new" },
        { argv: ["open", "--run-hooks", "rem-wt"], label: "--run-hooks" },
        { argv: ["open", "--force-files", "rem-wt"], label: "--force-files" },
        { argv: ["open", "--target-name", "alt", "rem-wt"], label: "--target-name" },
        { argv: ["open", "--parent-session", "main", "rem-wt"], label: "--parent-session" },
      ];

      for (const c of unsupportedFlagCases) {
        const res = await h.run(c.argv, localRepo);
        expect(res.code).toBe(1);
        if (c.label) {
          expect(res.stderr).toContain(
            `${c.label} cannot be used with remote workspace 'rem-wt' on 'box'`,
          );
        }
      }

      const mixedBatch = await h.run(["open", "--run-hooks", "local-wt", "rem-wt"], localRepo);
      expect(mixedBatch.code).toBe(1);
      expect(mixedBatch.stderr).toContain("--run-hooks cannot be used with remote workspace 'rem-wt' on 'box'");
      expect(h.driver.calls.open).toHaveLength(1);

      const focusRemote = await h.run(["open", "rem-wt"], localRepo);
      expect(focusRemote.code).toBe(0);
      expect(focusRemote.stdout).toBe("✓ Switched to remote workspace 'rem-wt' on Rex\n");
      expect(h.driver.calls.focus).toEqual([{ session: liveRemoteRef }]);

      const keepRemote = await h.run(["open", "-b", "rem-wt"], localRepo);
      expect(keepRemote.code).toBe(0);
      expect(keepRemote.stdout).toBe("✓ Kept existing remote workspace 'rem-wt' on Rex\n");
      expect(h.driver.calls.focus).toHaveLength(1);

      await h.driver.close(liveRemoteRef);
      const reopenRemote = await h.run(["open", "rem-wt"], localRepo);
      expect(reopenRemote.code).toBe(0);
      expect(reopenRemote.stdout).toBe("✓ Started remote workspace 'rem-wt' on 'box'\n");
      expect(h.driver.calls.open).toHaveLength(2);
      expect(h.driver.calls.open[1].host).toBe("rex-box");
      expect(h.driver.calls.open[1].opts.group).toBeUndefined();

      const remoteIo = await reopenRemote.ctx.ioFor("box", "rex");
      const updatedRemote = await readLane(remoteIo, remoteWt);
      expect(updatedRemote.session).toBe(h.driver.calls.open[1].session);
      expect(updatedRemote.epoch).toBe("test-epoch-1");
    });
  });

  test("--force-files sources from mainRoot + relDir when run from a linked worktree or with external --config", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"));
      await mkdir(join(repo, "sub"), { recursive: true });
      await writeFile(join(repo, ".gitignore"), ".env\nsub/.env\n", "utf8");
      await writeFile(
        join(repo, ".lane.yaml"),
        ["files:", "  copy:", "    - .env", ""].join("\n"),
        "utf8",
      );
      await writeFile(
        join(repo, "sub", ".lane.yaml"),
        ["files:", "  copy:", "    - .env", ""].join("\n"),
        "utf8",
      );
      await git(repo, ["add", ".gitignore", ".lane.yaml", "sub/.lane.yaml"]);
      await git(repo, ["commit", "-m", "add root and sub lane configs"]);

      await writeFile(join(repo, ".env"), "ROOT_SECRET=from-main\n", "utf8");
      await writeFile(join(repo, "sub", ".env"), "SUB_SECRET=from-main-sub\n", "utf8");

      const wt1 = await addWorktree(repo, join(tmp, "repo__worktrees", "wt-1"), "wt-1");
      const wt2 = await addWorktree(repo, join(tmp, "repo__worktrees", "wt-2"), "wt-2");
      const wt3 = await addWorktree(repo, join(tmp, "repo__worktrees", "wt-3"), "wt-3");

      const extDir = join(tmp, "external-cfg");
      await mkdir(extDir, { recursive: true });
      const extConfig = join(extDir, "custom.yaml");
      await writeFile(extConfig, ["files:", "  copy:", "    - .env", ""].join("\n"), "utf8");
      await writeFile(join(extDir, ".env"), "WRONG=from-external-dir\n", "utf8");

      const h = await createHarness(tmp);
      await seedLane(h, repo, wt1, { handle: "wt-1", branch: "wt-1", session: null });
      await seedLane(h, repo, wt2, { handle: "wt-2", branch: "wt-2", session: null });
      await seedLane(h, repo, wt3, { handle: "wt-3", branch: "wt-3", session: null });

      const fromLinked = await h.run(["open", "-b", "--force-files", "wt-2"], join(wt1, "sub"));
      expect(fromLinked.code).toBe(0);
      expect(await readFile(join(wt2, "sub", ".env"), "utf8")).toBe("SUB_SECRET=from-main-sub\n");

      const withExternal = await h.run(
        ["open", "-b", "--force-files", "--config", extConfig, "wt-3"],
        wt1,
      );
      expect(withExternal.code).toBe(0);
      expect(await readFile(join(wt3, ".env"), "utf8")).toBe("ROOT_SECRET=from-main\n");
    });
  });

  test("remote preapprove does not leak controller HOME or CLAUDE_CONFIG_DIR onto remote host", async () => {
    await withTempDir(async (tmp) => {
      const localRepo = await initRepo(join(tmp, "local-repo"));
      const remoteRepo = await initRepo(join(tmp, "remote-repo"));
      const remoteWt = await addWorktree(
        remoteRepo,
        join(tmp, "remote-repo__worktrees", "rem-trust"),
        "rem-trust",
      );
      const remoteHome = join(tmp, "remote-home");
      await mkdir(remoteHome, { recursive: true });

      const remoteDriver = createTestDriver({
        id: "rex",
        env: { ...process.env, HOME: remoteHome, CLAUDE_CONFIG_DIR: "" },
      });
      const h = await createHarness(tmp, { driver: remoteDriver });
      await writeRelFile(
        h.configDir,
        "config.yaml",
        [
          "hosts:",
          "  box:",
          "    os: linux",
          `    projects: ${join(tmp, "remote-projects")}`,
          "    rex: rex-box",
          "",
        ].join("\n"),
      );

      const localProject = await projectOf(
        h.makeContext(localRepo, { stdout: "", stderr: "" }).local,
        localRepo,
      );
      await seedLane(h, localRepo, remoteWt, {
        handle: "rem-trust",
        branch: "rem-trust",
        project: localProject,
        host: "box",
        agent: "claude",
        session: null,
        mode: "session",
      });

      const res = await h.run(["open", "-b", "rem-trust"], localRepo);
      expect(res.code).toBe(0);

      expect(existsSync(join(h.claudeDir, ".claude.json"))).toBe(false);
      const remoteClaudePath = join(remoteHome, ".claude.json");
      expect(existsSync(remoteClaudePath)).toBe(true);
      const remoteTrust = JSON.parse(await readFile(remoteClaudePath, "utf8"));
      expect(remoteTrust.projects[remoteRepo]?.hasTrustDialogAccepted).toBe(true);
    });
  });

  test("closed lane with stored target refuses --target-name collision instead of hijacking another lane's live session", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"));
      const wt1 = await addWorktree(repo, join(tmp, "repo__worktrees", "wt-1"), "wt-1");
      const wt2 = await addWorktree(repo, join(tmp, "repo__worktrees", "wt-2"), "wt-2");
      const h = await createHarness(tmp);

      await seedLane(h, repo, wt1, {
        handle: "wt-1",
        branch: "wt-1",
        mode: "window",
        target: "shared",
        session: null,
      });
      const liveWt2Ref = await h.driver.open(null, {
        name: "wr-shared",
        cwd: wt2,
        windows: [{ panes: [{}] }],
        mode: "window",
        focus: false,
      });
      await seedLane(h, repo, wt2, {
        handle: "wt-2",
        branch: "wt-2",
        mode: "window",
        target: "shared",
        session: liveWt2Ref,
      });

      const hijack = await h.run(["open", "--target-name", "shared", "wt-1"], repo);
      expect(hijack.code).toBe(1);
      expect(hijack.stderr).toContain(
        "A Rex window named 'wr-shared' already exists. Use a different target name.",
      );
      expect(h.driver.calls.focus).toHaveLength(0);

      const wt1After = await readLane(hijack.ctx.local, wt1);
      expect(wt1After.session).toBeNull();
    });
  });

  test("--mux switch in the same mode closes prior-driver sessions and clears extraWindows", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"));
      const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "mux-wt"), "mux-wt");
      const rexDriver = createTestDriver({ id: "rex", epoch: "rex-epoch" });
      const tmuxDriver = createTestDriver({ id: "tmux", epoch: null });
      const h = await createHarness(tmp, {
        driver: rexDriver,
        drivers: { rex: rexDriver, tmux: tmuxDriver },
      });
      await seedLane(h, repo, wt, {
        handle: "mux-wt",
        branch: "mux-wt",
        mux: "rex",
        mode: "window",
        session: null,
      });

      const first = await h.run(["open", "-b", "mux-wt"], repo);
      expect(first.code).toBe(0);
      const second = await h.run(["open", "-b", "-n", "mux-wt"], repo);
      expect(second.code).toBe(0);

      const beforeSwitch = await readLane(second.ctx.local, wt);
      expect(beforeSwitch.mux).toBe("rex");
      expect(beforeSwitch.extraWindows).toHaveLength(1);
      const rexPrimary = beforeSwitch.session;
      const rexExtra = beforeSwitch.extraWindows[0];

      const switched = await h.run(["open", "-b", "--mux", "tmux", "mux-wt"], repo);
      expect(switched.code).toBe(0);
      expect(await rexDriver.alive(rexPrimary)).toBe(false);
      expect(await rexDriver.alive(rexExtra)).toBe(false);

      const afterSwitch = await readLane(switched.ctx.local, wt);
      expect(afterSwitch.mux).toBe("tmux");
      expect(afterSwitch.session).toBe(tmuxDriver.calls.open[0].session);
      expect(afterSwitch.extraWindows).toEqual([]);
    });
  });

  test("--target-name matching an extraWindows entry focuses it without overwriting Lane.session or Lane.target", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"));
      const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "extra-wt"), "extra-wt");
      const h = await createHarness(tmp);
      await seedLane(h, repo, wt, {
        handle: "extra-wt",
        branch: "extra-wt",
        mode: "window",
        session: null,
      });

      const first = await h.run(["open", "-b", "--target-name", "shared", "extra-wt"], repo);
      expect(first.code).toBe(0);
      const extra = await h.run(["open", "-b", "-n", "extra-wt"], repo);
      expect(extra.code).toBe(0);

      const beforeFocus = await readLane(extra.ctx.local, wt);
      const primaryRef = beforeFocus.session;
      const extraRef = beforeFocus.extraWindows[0];
      expect(beforeFocus.target).toBe("shared");
      expect(extraRef).toBeTruthy();
      expect(extraRef).not.toBe(primaryRef);

      const focusExtra = await h.run(["open", "--target-name", "shared-2", "extra-wt"], repo);
      expect(focusExtra.code).toBe(0);
      expect(h.driver.calls.focus).toEqual([{ session: extraRef }]);
      expect(h.driver.calls.open).toHaveLength(2);

      const afterFocus = await readLane(focusExtra.ctx.local, wt);
      expect(afterFocus.session).toBe(primaryRef);
      expect(afterFocus.target).toBe("shared");
      expect(afterFocus.extraWindows).toEqual([extraRef]);
    });
  });

  test("mode change with unconsumed prompt fails before closing the existing live session", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"));
      await writeFile(
        join(repo, ".lane.yaml"),
        ["panes:", "  - command: echo not-an-agent", ""].join("\n"),
        "utf8",
      );
      await git(repo, ["add", ".lane.yaml"]);
      await git(repo, ["commit", "-m", "non-agent pane layout"]);

      const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "prompt-wt"), "prompt-wt");
      const h = await createHarness(tmp);
      const liveRef = await h.driver.open(null, {
        name: "wr-prompt-wt",
        cwd: wt,
        windows: [{ panes: [{}] }],
        mode: "window",
        focus: false,
      });
      await seedLane(h, repo, wt, {
        handle: "prompt-wt",
        branch: "prompt-wt",
        mode: "window",
        session: liveRef,
      });

      const failed = await h.run(["open", "-s", "-p", "hi", "prompt-wt"], repo);
      expect(failed.code).toBe(1);
      expect(failed.stderr).toContain("no pane is configured to run the agent");
      expect(await h.driver.alive(liveRef)).toBe(true);
      expect(h.driver.calls.close).toHaveLength(0);
    });
  });

  test("--mux switch succeeds with warning when prior mux driver is unavailable or throws on alive", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"));
      const wtDead = await addWorktree(repo, join(tmp, "repo__worktrees", "dead-mux"), "dead-mux");
      const wtThrow = await addWorktree(repo, join(tmp, "repo__worktrees", "throw-mux"), "throw-mux");

      const deadRex = createTestDriver({ id: "rex", available: false });
      const throwingHerdr = {
        ...createTestDriver({ id: "herdr" }),
        async alive() {
          throw new Error("herdr inspect failed (4): connection refused");
        },
      };
      const tmuxDriver = createTestDriver({ id: "tmux", epoch: "tmux-boot-1" });
      const h = await createHarness(tmp, {
        driver: deadRex,
        drivers: { rex: deadRex, herdr: throwingHerdr, tmux: tmuxDriver },
      });

      await seedLane(h, repo, wtDead, {
        handle: "dead-mux",
        branch: "dead-mux",
        mux: "rex",
        mode: "window",
        session: "stale-rex-ref",
        extraWindows: ["stale-rex-extra"],
      });
      await seedLane(h, repo, wtThrow, {
        handle: "throw-mux",
        branch: "throw-mux",
        mux: "herdr",
        mode: "window",
        session: "stale-herdr-ref",
      });

      const resDead = await h.run(["open", "-b", "--mux", "tmux", "dead-mux"], repo);
      expect(resDead.code).toBe(0);
      expect(resDead.stderr).toContain("warning: could not close previous rex session(s): driver is unavailable");
      const afterDead = await readLane(resDead.ctx.local, wtDead);
      expect(afterDead.mux).toBe("tmux");
      expect(afterDead.session).toBe(tmuxDriver.calls.open[0].session);
      expect(afterDead.extraWindows).toEqual([]);

      const resThrow = await h.run(["open", "-b", "--mux", "tmux", "throw-mux"], repo);
      expect(resThrow.code).toBe(0);
      expect(resThrow.stderr).toContain(
        "warning: could not close previous herdr session(s): herdr inspect failed (4): connection refused",
      );
      const afterThrow = await readLane(resThrow.ctx.local, wtThrow);
      expect(afterThrow.mux).toBe("tmux");
      expect(afterThrow.session).toBe(tmuxDriver.calls.open[1].session);
    });
  });

  test("--mux switch on a closed lane skips driverFor for an unavailable/unimplemented prior mux", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"));
      const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "closed-mux"), "closed-mux");

      const tmuxDriver = createTestDriver({ id: "tmux", epoch: "tmux-boot-1" });
      const requestedMuxes = [];
      const h = await createHarness(tmp, {
        driver: tmuxDriver,
        drivers: { tmux: tmuxDriver },
        contextOverrides: {
          driverFor: async (mux) => {
            requestedMuxes.push(mux);
            if (mux === "tmux") return tmuxDriver;
            throw new Error(`${mux} driver not implemented`);
          },
        },
      });

      await seedLane(h, repo, wt, {
        handle: "closed-mux",
        branch: "closed-mux",
        mux: "tuios",
        mode: "window",
        session: null,
        extraWindows: [],
      });

      const res = await h.run(["open", "-b", "--mux", "tmux", "closed-mux"], repo);
      expect(res.code).toBe(0);
      expect(res.stderr).toBe("");
      expect(requestedMuxes).not.toContain("tuios");

      const after = await readLane(res.ctx.local, wt);
      expect(after.mux).toBe("tmux");
      expect(after.session).toBe(tmuxDriver.calls.open[0].session);
      expect(after.extraWindows).toEqual([]);
    });
  });

  test("mode change without prompt fails on malformed pane command before closing live session", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"));
      await writeFile(
        join(repo, ".lane.yaml"),
        ['panes:', '  - command: \'<agent> "unclosed\'', ""].join("\n"),
        "utf8",
      );
      await git(repo, ["add", ".lane.yaml"]);
      await git(repo, ["commit", "-m", "malformed pane command"]);

      const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "bad-pane"), "bad-pane");
      const h = await createHarness(tmp);
      const liveRef = await h.driver.open(null, {
        name: "wr-bad-pane",
        cwd: wt,
        windows: [{ panes: [{}] }],
        mode: "window",
        focus: false,
      });
      await seedLane(h, repo, wt, {
        handle: "bad-pane",
        branch: "bad-pane",
        mode: "window",
        session: liveRef,
      });

      const failed = await h.run(["open", "-s", "bad-pane"], repo);
      expect(failed.code).toBe(1);
      expect(failed.stderr).toContain("unclosed double quote");
      expect(await h.driver.alive(liveRef)).toBe(true);
      expect(h.driver.calls.close).toHaveLength(0);
    });
  });

  test("mode change with failing --run-hooks fails before closing existing live session", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"));
      await writeFile(
        join(repo, ".lane.yaml"),
        ["post_create:", "  - exit 42", ""].join("\n"),
        "utf8",
      );
      await git(repo, ["add", ".lane.yaml"]);
      await git(repo, ["commit", "-m", "failing hook"]);

      const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "hook-wt"), "hook-wt");
      const h = await createHarness(tmp);
      const liveRef = await h.driver.open(null, {
        name: "wr-hook-wt",
        cwd: wt,
        windows: [{ panes: [{}] }],
        mode: "window",
        focus: false,
      });
      await seedLane(h, repo, wt, {
        handle: "hook-wt",
        branch: "hook-wt",
        mode: "window",
        session: liveRef,
      });

      const failed = await h.run(["open", "-s", "--run-hooks", "hook-wt"], repo);
      expect(failed.code).toBe(1);
      expect(await h.driver.alive(liveRef)).toBe(true);
      expect(h.driver.calls.close).toHaveLength(0);
    });
  });

  test("cold server epoch fallback reads driver.epoch after startSession when pre-open epoch is null", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"));
      const wt = await addWorktree(repo, join(tmp, "repo__worktrees", "cold-wt"), "cold-wt");
      const baseDriver = createTestDriver({ id: "tmux", epoch: null });
      const coldDriver = {
        ...baseDriver,
        async open(host, opts) {
          const ref = await baseDriver.open(host, opts);
          baseDriver.setEpoch("tmux-started-1");
          return ref;
        },
      };
      const h = await createHarness(tmp, {
        driver: coldDriver,
        drivers: { tmux: coldDriver },
      });
      await seedLane(h, repo, wt, {
        handle: "cold-wt",
        branch: "cold-wt",
        mux: "tmux",
        mode: "window",
        session: null,
      });

      const res = await h.run(["open", "-b", "--mux", "tmux", "cold-wt"], repo);
      expect(res.code).toBe(0);
      const updated = await readLane(res.ctx.local, wt);
      expect(updated.epoch).toBe("tmux-started-1");
    });
  });
});

describe("tools/lane-parity/cases/open.mjs static policy validation", () => {
  test("every open parity case passes validateCase", () => {
    expect(openParityCases.length).toBeGreaterThanOrEqual(6);
    for (const parityCase of openParityCases) {
      const verdict = validateCase(parityCase);
      expect(verdict.mode).toBe("both");
    }
  });
});
