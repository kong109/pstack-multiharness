import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { main } from "../plugins/pstack/skills/lane/scripts/lib/cli.mjs";
import { defaultContext } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { LaneError } from "../plugins/pstack/skills/lane/scripts/lib/errors.mjs";
import {
  projectOf,
  readLane,
  writeLane,
  writePointer,
} from "../plugins/pstack/skills/lane/scripts/lib/lanes.mjs";
import { cases as parityCases } from "../tools/lane-parity/cases/resurrect.mjs";
import { validateCase } from "../tools/lane-parity/policy.mjs";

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
  const dir = await mkdtemp(join(tmpdir(), "lane-resurrect-"));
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

function makeLane(overrides) {
  return {
    handle: "feat",
    project: "demo-repo",
    host: "local",
    mux: "rex",
    worktree: "/tmp/wt",
    branch: "feat",
    base: "main",
    agent: "claude",
    session: "old-pane-1",
    launch: { at: "2026-01-01T00:00:00.000Z", prompted: false },
    epoch: "boot-1",
    extraWindows: [],
    mode: "session",
    target: null,
    parentSession: null,
    headless: false,
    homecoming: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

async function makeTestEnv(rootDir, { cwd, driver, drivers, envOverrides, ioFor, hostName, now } = {}) {
  const fakeHome = join(rootDir, ".fake-home");
  const configDir = join(rootDir, ".xdg-config", "lane");
  const stateDir = join(rootDir, ".xdg-state", "lane");
  const claudeConfigDir = join(fakeHome, ".claude-config");
  const codexHome = join(fakeHome, ".codex-home");
  await mkdir(fakeHome, { recursive: true });
  await mkdir(configDir, { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await mkdir(claudeConfigDir, { recursive: true });
  await mkdir(codexHome, { recursive: true });

  const defaultDriver = driver ?? createTestDriver({ epoch: "boot-2" });
  const env = {
    ...process.env,
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    CLAUDE_CONFIG_DIR: claudeConfigDir,
    CODEX_HOME: codexHome,
    XDG_CONFIG_HOME: join(rootDir, ".xdg-config"),
    XDG_STATE_HOME: join(rootDir, ".xdg-state"),
    ...(envOverrides ?? {}),
  };

  let stdout = "";
  let stderr = "";

  const ctx = defaultContext({
    cwd,
    home: fakeHome,
    env,
    dirs: { config: configDir, state: stateDir },
    now: now ?? (() => new Date("2026-06-01T12:00:00.000Z")),
    driverFor: async (mux) => {
      if (drivers && Object.hasOwn(drivers, mux)) {
        const entry = drivers[mux];
        if (typeof entry === "function") return entry(mux);
        return entry;
      }
      return defaultDriver;
    },
    ...(ioFor ? { ioFor } : {}),
    ...(hostName ? { hostName } : {}),
    stdout: {
      write(chunk) {
        stdout += String(chunk);
        return true;
      },
    },
    stderr: {
      write(chunk) {
        stderr += String(chunk);
        return true;
      },
    },
  });

  return {
    ctx,
    driver: defaultDriver,
    fakeHome,
    claudeConfigDir,
    codexHome,
    configDir,
    stateDir,
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

test("empty project prints nothing-to-restore message and exits 0", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "demo-repo"));
    const env = await makeTestEnv(tmp, { cwd: repo });

    const code = await main(["resurrect"], env.ctx);
    expect(code).toBe(0);
    expect(env.getStderr()).toBe("");
    expect(env.getStdout()).toBe("No agent state files found. Nothing to restore.\n");
    expect(env.driver.calls.open).toHaveLength(0);
  });
});

test("rejects unexpected positional argument and unknown flag with exit 2", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "demo-repo"));

    const posEnv = await makeTestEnv(tmp, { cwd: repo });
    expect(await main(["resurrect", "extra"], posEnv.ctx)).toBe(2);
    expect(posEnv.getStderr()).toContain("unexpected argument");

    const flagEnv = await makeTestEnv(tmp, { cwd: repo });
    expect(await main(["resurrect", "--bogus"], flagEnv.ctx)).toBe(2);
    expect(flagEnv.getStderr()).toContain("unknown flag");
  });
});

test("fails outside a git repository with exit 1", async () => {
  await withTempDir(async (tmp) => {
    const plain = join(tmp, "not-a-repo");
    await mkdir(plain, { recursive: true });
    const env = await makeTestEnv(tmp, { cwd: plain });

    const code = await main(["resurrect"], env.ctx);
    expect(code).toBe(1);
    expect(env.getStdout()).toBe("");
    expect(env.getStderr().length).toBeGreaterThan(0);
  });
});

test("restores dead lane after server restart with resume, no focus, no hooks, no file ops, and updated lane.json", async () => {
  await withTempDir(async (tmp) => {
    const hookMarker = join(tmp, "hook-ran.txt");
    const repo = await initRepo(join(tmp, "demo-repo"), {
      ".gitignore": "secret.env\nshared.txt\n",
      ".lane.yaml": [
        "agent: claude",
        "files:",
        "  copy:",
        "    - secret.env",
        "  symlink:",
        "    - shared.txt",
        "post_create:",
        `  - touch ${hookMarker}`,
        "",
      ].join("\n"),
    });
    await writeRelFile(repo, "secret.env", "A=1\n");
    await writeRelFile(repo, "shared.txt", "shared\n");

    const wt = await addWorktree(repo, join(tmp, "demo-repo__worktrees", "feat-alpha"), "feat-alpha");
    const env = await makeTestEnv(tmp, {
      cwd: repo,
      driver: createTestDriver({ epoch: "boot-2" }),
    });
    const project = await projectOf(env.ctx.local, repo);

    await writeLane(
      env.ctx.local,
      makeLane({
        handle: "feat-alpha",
        project,
        worktree: wt,
        branch: "feat-alpha",
        agent: "claude",
        session: "dead-pane-1",
        epoch: "boot-1",
        extraWindows: ["extra-win-1", "extra-win-2"],
        mode: "window",
        target: "custom-target",
        parentSession: "main-sess",
      }),
    );

    const code = await main(["resurrect"], env.ctx);
    expect(code).toBe(0);
    expect(env.getStderr()).toBe("");
    expect(env.getStdout()).toBe(
      `  ${"feat-alpha".padEnd(20)} -> restoring\n\n✓ Restored 1 worktree(s): feat-alpha\n`,
    );

    expect(env.driver.calls.open).toHaveLength(1);
    const openCall = env.driver.calls.open[0];
    expect(openCall.host).toBeNull();
    expect(openCall.opts.focus).toBe(false);
    expect(openCall.opts.mode).toBe("window");
    expect(openCall.opts.name).toBe("wr-custom-target");
    expect(openCall.opts.cwd).toBe(wt);
    expect(openCall.opts.group).toBeUndefined();
    const agentPane = openCall.opts.windows.flatMap((w) => w.panes).find((p) => p.agent === true);
    expect(agentPane).toBeDefined();
    expect(agentPane.run).toContain("--continue");
    expect(env.driver.readFocus(null)).toBeNull();

    expect(existsSync(hookMarker)).toBe(false);
    expect(existsSync(join(wt, "secret.env"))).toBe(false);
    expect(existsSync(join(wt, "shared.txt"))).toBe(false);

    const updated = await readLane(env.ctx.local, wt);
    expect(updated).not.toBeNull();
    expect(updated.session).toBe(openCall.session);
    expect(updated.launch).toEqual({ at: "2026-06-01T12:00:00.000Z", prompted: false });
    expect(updated.epoch).toBe("boot-2");
    expect(updated.extraWindows).toEqual([]);
    expect(updated.headless).toBe(false);
    expect(updated.mode).toBe("window");
    expect(updated.target).toBe("custom-target");
    expect(updated.parentSession).toBe("main-sess");

    const claudeTrust = JSON.parse(await readFile(join(env.claudeConfigDir, ".claude.json"), "utf8"));
    expect(claudeTrust.projects[repo]?.hasTrustDialogAccepted).toBe(true);
  });
});

test("restores when driver.epoch now returns null while lane.epoch was non-empty", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "demo-repo"));
    const wt = await addWorktree(repo, join(tmp, "wt-null-epoch"), "feat-null-epoch");
    const env = await makeTestEnv(tmp, {
      cwd: repo,
      driver: createTestDriver({ epoch: null }),
    });
    const project = await projectOf(env.ctx.local, repo);

    await writeLane(
      env.ctx.local,
      makeLane({
        handle: "feat-null-epoch",
        project,
        worktree: wt,
        branch: "feat-null-epoch",
        agent: "codex",
        session: "dead-pane",
        epoch: "boot-1",
      }),
    );

    const code = await main(["resurrect"], env.ctx);
    expect(code).toBe(0);
    expect(env.driver.calls.open).toHaveLength(1);
    const pane = env.driver.calls.open[0].opts.windows[0].panes[0];
    expect(pane.run).toContain("resume --last");

    const updated = await readLane(env.ctx.local, wt);
    expect(updated.epoch).toBeNull();
    expect(updated.session).toBe(env.driver.calls.open[0].session);
  });
});

test("ignores closed-on-purpose, closed-by-hand under same epoch, null-epoch, headless, and merged/pulled lanes", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "demo-repo"));
    const wtClosed = await addWorktree(repo, join(tmp, "wt-closed"), "closed-branch");
    const wtHand = await addWorktree(repo, join(tmp, "wt-hand"), "hand-branch");
    const wtNullEpoch = await addWorktree(repo, join(tmp, "wt-no-epoch"), "no-epoch-branch");
    const wtHeadless = await addWorktree(repo, join(tmp, "wt-headless"), "headless-branch");
    const wtMerged = await addWorktree(repo, join(tmp, "wt-merged"), "merged-branch");
    const wtPulled = await addWorktree(repo, join(tmp, "wt-pulled"), "pulled-branch");

    const env = await makeTestEnv(tmp, {
      cwd: repo,
      driver: createTestDriver({ epoch: "boot-1" }),
    });
    const project = await projectOf(env.ctx.local, repo);

    await writeLane(
      env.ctx.local,
      makeLane({ handle: "closed", project, worktree: wtClosed, branch: "closed-branch", session: null, epoch: "boot-0" }),
    );
    await writeLane(
      env.ctx.local,
      makeLane({ handle: "hand", project, worktree: wtHand, branch: "hand-branch", session: "dead-same-boot", epoch: "boot-1" }),
    );
    await writeLane(
      env.ctx.local,
      makeLane({ handle: "no-epoch", project, worktree: wtNullEpoch, branch: "no-epoch-branch", session: "dead-no-epoch", epoch: null }),
    );
    await writeLane(
      env.ctx.local,
      makeLane({ handle: "headless", project, worktree: wtHeadless, branch: "headless-branch", session: "dead-hl", epoch: "boot-0", headless: true }),
    );
    await writeLane(
      env.ctx.local,
      makeLane({
        handle: "merged",
        project,
        worktree: wtMerged,
        branch: "merged-branch",
        session: "dead-merged",
        epoch: "boot-0",
        homecoming: { stage: "merged", head: "abc", local: wtMerged, createdBranch: false, createdOnOrigin: false },
      }),
    );
    await writeLane(
      env.ctx.local,
      makeLane({
        handle: "pulled",
        project,
        worktree: wtPulled,
        branch: "pulled-branch",
        session: "dead-pulled",
        epoch: "boot-0",
        homecoming: { stage: "pulled", head: "abc", local: wtPulled, createdBranch: false, createdOnOrigin: false },
      }),
    );

    const code = await main(["resurrect"], env.ctx);
    expect(code).toBe(0);
    expect(env.getStderr()).toBe("");
    expect(env.getStdout()).toBe("No agent state files found. Nothing to restore.\n");
    expect(env.driver.calls.open).toHaveLength(0);
  });
});

test("skips already-open lane and main worktree lane without calling driver.open", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "demo-repo"));
    const wtOpen = await addWorktree(repo, join(tmp, "wt-open"), "feat-open");

    const driver = createTestDriver({ epoch: "boot-2" });
    const liveSession = await driver.open(null, {
      name: "feat-open",
      cwd: wtOpen,
      windows: [{ panes: [{ run: "claude", agent: true }] }],
      mode: "session",
      focus: false,
    });
    driver.calls.open.length = 0;

    const env = await makeTestEnv(tmp, { cwd: repo, driver });
    const project = await projectOf(env.ctx.local, repo);

    await writeLane(
      env.ctx.local,
      makeLane({
        handle: "feat-open",
        project,
        worktree: wtOpen,
        branch: "feat-open",
        session: liveSession,
        epoch: "boot-1",
      }),
    );
    await writeLane(
      env.ctx.local,
      makeLane({
        handle: "main-lane",
        project,
        worktree: repo,
        branch: "main",
        session: "dead-main-session",
        epoch: "boot-1",
      }),
    );

    const code = await main(["resurrect"], env.ctx);
    expect(code).toBe(0);
    expect(env.getStderr()).toBe("");
    expect(env.getStdout()).toBe(
      [
        `  ${"feat-open".padEnd(20)} -> skipping (already open)`,
        `  ${"main-lane".padEnd(20)} -> skipping (main worktree)`,
        "",
        "Nothing to restore.",
        "",
      ].join("\n"),
    );
    expect(driver.calls.open).toHaveLength(0);
  });
});

test("--dry-run prints plan and count, makes zero open calls, and leaves lane.json untouched", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "demo-repo"));
    const wt1 = await addWorktree(repo, join(tmp, "wt-one"), "one");
    const wt2 = await addWorktree(repo, join(tmp, "wt-two"), "two");

    const env = await makeTestEnv(tmp, {
      cwd: repo,
      driver: createTestDriver({ epoch: "boot-2" }),
    });
    const project = await projectOf(env.ctx.local, repo);

    const origOne = makeLane({
      handle: "alpha",
      project,
      worktree: wt1,
      branch: "one",
      session: "dead-1",
      epoch: "boot-1",
      extraWindows: ["extra-1"],
    });
    const origTwo = makeLane({
      handle: "beta",
      project,
      worktree: wt2,
      branch: "two",
      session: "dead-2",
      epoch: "boot-1",
    });
    await writeLane(env.ctx.local, origOne);
    await writeLane(env.ctx.local, origTwo);

    const code = await main(["resurrect", "--dry-run"], env.ctx);
    expect(code).toBe(0);
    expect(env.getStderr()).toBe("");
    expect(env.getStdout()).toBe(
      [
        `  ${"alpha".padEnd(20)} -> restoring`,
        `  ${"beta".padEnd(20)} -> restoring`,
        "",
        "Dry run: would restore 2 worktree(s)",
        "",
      ].join("\n"),
    );
    expect(env.driver.calls.open).toHaveLength(0);
    expect(await readLane(env.ctx.local, wt1)).toEqual(origOne);
    expect(await readLane(env.ctx.local, wt2)).toEqual(origTwo);
  });
});

test("isolates multi-project lanes so another project's pointers are never listed or restored", async () => {
  await withTempDir(async (tmp) => {
    const repoA = await initRepo(join(tmp, "project-a"));
    const repoB = await initRepo(join(tmp, "project-b"));
    const wtA = await addWorktree(repoA, join(tmp, "wt-a"), "feat-a");
    const wtB = await addWorktree(repoB, join(tmp, "wt-b"), "feat-b");

    const env = await makeTestEnv(tmp, {
      cwd: repoA,
      driver: createTestDriver({ epoch: "boot-2" }),
    });
    const projA = await projectOf(env.ctx.local, repoA);
    const projB = await projectOf(env.ctx.local, repoB);

    const laneA = makeLane({ handle: "in-a", project: projA, worktree: wtA, branch: "feat-a", epoch: "boot-1" });
    const laneB = makeLane({ handle: "in-b", project: projB, worktree: wtB, branch: "feat-b", epoch: "boot-1" });
    await writeLane(env.ctx.local, laneA);
    await writeLane(env.ctx.local, laneB);
    await writePointer(env.ctx, laneA);
    await writePointer(env.ctx, laneB);

    const code = await main(["resurrect"], env.ctx);
    expect(code).toBe(0);
    expect(env.getStdout()).toContain("in-a");
    expect(env.getStdout()).not.toContain("in-b");
    expect(env.driver.calls.open).toHaveLength(1);
    expect(await readLane(env.ctx.local, wtB)).toEqual(laneB);
  });
});

test("folder trust preapprove warning is written to stderr without blocking restoration", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "demo-repo"));
    const wt = await addWorktree(repo, join(tmp, "wt-trust"), "feat-trust");

    const env = await makeTestEnv(tmp, {
      cwd: repo,
      driver: createTestDriver({ epoch: "boot-2" }),
    });
    const project = await projectOf(env.ctx.local, repo);

    await writeFile(join(env.claudeConfigDir, ".claude.json"), "{not-valid-json", "utf8");
    await writeLane(
      env.ctx.local,
      makeLane({
        handle: "feat-trust",
        project,
        worktree: wt,
        branch: "feat-trust",
        agent: "claude",
        session: "dead-trust",
        epoch: "boot-1",
      }),
    );

    const code = await main(["resurrect"], env.ctx);
    expect(code).toBe(0);
    expect(env.getStderr()).toContain("warning: claude folder trust warning:");
    expect(env.getStdout()).toContain("✓ Restored 1 worktree(s): feat-trust");
    expect(env.driver.calls.open).toHaveLength(1);
  });
});

test("restores remote lane in current project with handle@host label, focus: false, resume: true, and clears sessionGrouping", async () => {
  await withTempDir(async (tmp) => {
    const localRepo = await initRepo(join(tmp, "demo-repo"), {
      ".lane.yaml": "session_grouping: source_tab\n",
    });
    const remoteRepo = await initRepo(join(tmp, "remote-box", "demo-repo"));
    const remoteWt = await addWorktree(remoteRepo, join(tmp, "remote-box", "wt-rem"), "feat-rem");

    const driver = createTestDriver({
      epoch: (host) => (host === "box-rex" ? "remote-boot-2" : "local-boot-1"),
    });

    const env = await makeTestEnv(tmp, {
      cwd: localRepo,
      driver,
      hostName: async (host) => (host === "local" ? null : "box-rex"),
      ioFor: async (_host) => env.ctx.local,
    });
    const project = await projectOf(env.ctx.local, localRepo);

    const remoteLane = makeLane({
      handle: "feat-rem",
      project,
      host: "box",
      mux: "rex",
      worktree: remoteWt,
      branch: "feat-rem",
      agent: "claude",
      session: "dead-remote-pane",
      epoch: "remote-boot-1",
      extraWindows: ["rem-extra"],
      mode: "session",
      parentSession: "ignored-in-session-mode",
    });
    await writeLane(env.ctx.local, remoteLane);
    await writePointer(env.ctx, remoteLane);

    const code = await main(["resurrect"], env.ctx);
    expect(code).toBe(0);
    expect(env.getStderr()).toBe("");
    expect(env.getStdout()).toBe(
      `  ${"feat-rem@box".padEnd(20)} -> restoring\n\n✓ Restored 1 worktree(s): feat-rem@box\n`,
    );

    expect(driver.calls.open).toHaveLength(1);
    const call = driver.calls.open[0];
    expect(call.host).toBe("box-rex");
    expect(call.opts.focus).toBe(false);
    expect(call.opts.group).toBeUndefined();
    expect(call.opts.mode).toBe("session");
    expect(call.opts.windows[0].panes[0].run).toContain("--continue");

    const updated = await readLane(env.ctx.local, remoteWt);
    expect(updated.session).toBe(call.session);
    expect(updated.epoch).toBe("remote-boot-2");
    expect(updated.extraWindows).toEqual([]);
    expect(updated.parentSession).toBeNull();
  });
});

test("uses monorepo relDir as cwd when directory exists and falls back to worktree root when absent", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "mono-repo"), {
      "backend/.lane.yaml": "agent: claude\n",
      "backend/index.txt": "ok\n",
    });
    const wtWithDir = await addWorktree(repo, join(tmp, "wt-has-dir"), "has-dir");
    const wtNoDir = await addWorktree(repo, join(tmp, "wt-no-dir"), "no-dir");
    await rm(join(wtNoDir, "backend"), { recursive: true, force: true });

    const env = await makeTestEnv(tmp, {
      cwd: join(repo, "backend"),
      driver: createTestDriver({ epoch: "boot-2" }),
    });
    const project = await projectOf(env.ctx.local, repo);

    await writeLane(
      env.ctx.local,
      makeLane({ handle: "a-has-dir", project, worktree: wtWithDir, branch: "has-dir", epoch: "boot-1" }),
    );
    await writeLane(
      env.ctx.local,
      makeLane({ handle: "b-no-dir", project, worktree: wtNoDir, branch: "no-dir", epoch: "boot-1" }),
    );

    const code = await main(["resurrect"], env.ctx);
    expect(code).toBe(0);
    expect(env.driver.calls.open).toHaveLength(2);
    expect(env.driver.calls.open[0].opts.cwd).toBe(join(wtWithDir, "backend"));
    expect(env.driver.calls.open[1].opts.cwd).toBe(wtNoDir);
  });
});

test("reports unavailable mux probes with cached error and warns on unreachable hosts without crashing", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "demo-repo"));
    const wtRex1 = await addWorktree(repo, join(tmp, "wt-rex-1"), "rex-1");
    const wtRex2 = await addWorktree(repo, join(tmp, "wt-rex-2"), "rex-2");
    const wtTmux = await addWorktree(repo, join(tmp, "wt-tmux"), "tmux-1");

    let rexEpochCalls = 0;
    const rexDriver = createTestDriver({
      id: "rex",
      epoch: () => {
        rexEpochCalls += 1;
        throw new LaneError("error", "rex daemon down");
      },
    });
    const tmuxDriver = createTestDriver({
      id: "tmux",
      epoch: () => {
        throw new LaneError("error", "tmux socket missing");
      },
    });

    const env = await makeTestEnv(tmp, {
      cwd: repo,
      drivers: { rex: rexDriver, tmux: tmuxDriver },
      ioFor: async (host) => {
        if (host === "offline-box") {
          throw new LaneError("error", "ssh connection refused");
        }
        return env.ctx.local;
      },
    });
    const project = await projectOf(env.ctx.local, repo);

    await writeLane(
      env.ctx.local,
      makeLane({ handle: "a-rex", project, mux: "rex", worktree: wtRex1, branch: "rex-1", epoch: "boot-1" }),
    );
    await writeLane(
      env.ctx.local,
      makeLane({ handle: "b-rex", project, mux: "rex", worktree: wtRex2, branch: "rex-2", epoch: "boot-1" }),
    );
    await writeLane(
      env.ctx.local,
      makeLane({ handle: "c-tmux", project, mux: "tmux", worktree: wtTmux, branch: "tmux-1", epoch: "boot-1" }),
    );
    await writePointer(
      env.ctx,
      makeLane({
        handle: "ghost",
        project,
        host: "offline-box",
        mux: "rex",
        worktree: "/remote/ghost",
        branch: "ghost",
        epoch: "boot-1",
      }),
    );

    const code = await main(["resurrect"], env.ctx);
    expect(code).toBe(0);
    expect(rexEpochCalls).toBe(1);
    expect(env.getStderr()).toBe("warning: host 'offline-box' is unreachable; its lanes were skipped\n");
    expect(env.getStdout()).toBe(
      [
        `  ${"a-rex".padEnd(20)} -> skipping (Rex unavailable: rex daemon down)`,
        `  ${"b-rex".padEnd(20)} -> skipping (Rex unavailable: rex daemon down)`,
        `  ${"c-tmux".padEnd(20)} -> skipping (tmux unavailable: tmux socket missing)`,
        "",
        "Nothing to restore.",
        "",
      ].join("\n"),
    );
  });
});

test("continues past per-lane restore failure, reports both restored and failed summaries, and exits 1", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "demo-repo"));
    const wt1 = await addWorktree(repo, join(tmp, "wt-a"), "branch-a");
    const wt2 = await addWorktree(repo, join(tmp, "wt-b"), "branch-b");

    const baseDriver = createTestDriver({ epoch: "boot-2" });
    const flakyDriver = {
      ...baseDriver,
      async open(host, opts) {
        if (opts.cwd === wt1) {
          throw new LaneError("error", "boom on alpha");
        }
        return baseDriver.open(host, opts);
      },
    };

    const env = await makeTestEnv(tmp, { cwd: repo, driver: flakyDriver });
    const project = await projectOf(env.ctx.local, repo);

    await writeLane(
      env.ctx.local,
      makeLane({ handle: "alpha", project, worktree: wt1, branch: "branch-a", session: "dead-a", epoch: "boot-1" }),
    );
    await writeLane(
      env.ctx.local,
      makeLane({ handle: "beta", project, worktree: wt2, branch: "branch-b", session: "dead-b", epoch: "boot-1" }),
    );

    const code = await main(["resurrect"], env.ctx);
    expect(code).toBe(1);
    expect(env.getStdout()).toBe(
      [
        `  ${"alpha".padEnd(20)} -> restoring`,
        `  ${"beta".padEnd(20)} -> restoring`,
        "",
        "✓ Restored 1 worktree(s): beta",
        "",
      ].join("\n"),
    );
    expect(env.getStderr()).toContain("  Failed to restore 'alpha': boom on alpha\n");
    expect(env.getStderr()).toContain("✗ Failed to restore 1 worktree(s): alpha\n");
    expect(env.getStderr()).toContain("Error: Failed to restore 1 worktree(s)\n");

    const laneAlpha = await readLane(env.ctx.local, wt1);
    const laneBeta = await readLane(env.ctx.local, wt2);
    expect(laneAlpha.session).toBe("dead-a");
    expect(laneBeta.epoch).toBe("boot-2");
    expect(laneBeta.session).toBe(baseDriver.calls.open[0].session);
  });
});

test("sorts local candidates first and remote candidates second in deterministic ASCII order", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "demo-repo"));
    const wtZ = await addWorktree(repo, join(tmp, "wt-z"), "z-branch");
    const wtA = await addWorktree(repo, join(tmp, "wt-a"), "a-branch");
    const wtUpper = await addWorktree(repo, join(tmp, "wt-upper"), "B-branch");

    const remoteRepo = await initRepo(join(tmp, "remote-box", "demo-repo"));
    const remZ = await addWorktree(remoteRepo, join(tmp, "remote-box", "wt-rz"), "rz");
    const remA = await addWorktree(remoteRepo, join(tmp, "remote-box", "wt-ra"), "ra");

    const env = await makeTestEnv(tmp, {
      cwd: repo,
      driver: createTestDriver({ epoch: "boot-2" }),
      hostName: async (host) => (host === "local" ? null : "box-rex"),
      ioFor: async () => env.ctx.local,
    });
    const project = await projectOf(env.ctx.local, repo);

    await writeLane(env.ctx.local, makeLane({ handle: "zebra", project, worktree: wtZ, branch: "z-branch", epoch: "boot-1" }));
    await writeLane(env.ctx.local, makeLane({ handle: "alpha", project, worktree: wtA, branch: "a-branch", epoch: "boot-1" }));
    await writeLane(env.ctx.local, makeLane({ handle: "Bravo", project, worktree: wtUpper, branch: "B-branch", epoch: "boot-1" }));

    const rZ = makeLane({ handle: "zulu", project, host: "box", worktree: remZ, branch: "rz", epoch: "boot-1" });
    const rA = makeLane({ handle: "able", project, host: "box", worktree: remA, branch: "ra", epoch: "boot-1" });
    await writeLane(env.ctx.local, rZ);
    await writeLane(env.ctx.local, rA);
    await writePointer(env.ctx, rZ);
    await writePointer(env.ctx, rA);

    const code = await main(["resurrect", "--dry-run"], env.ctx);
    expect(code).toBe(0);
    expect(env.getStdout()).toBe(
      [
        `  ${"Bravo".padEnd(20)} -> restoring`,
        `  ${"alpha".padEnd(20)} -> restoring`,
        `  ${"zebra".padEnd(20)} -> restoring`,
        `  ${"able@box".padEnd(20)} -> restoring`,
        `  ${"zulu@box".padEnd(20)} -> restoring`,
        "",
        "Dry run: would restore 5 worktree(s)",
        "",
      ].join("\n"),
    );
  });
});

test("falls back to config.agent when lane.agent is null and clears sessionGrouping for windows: config without mutating frozen layout", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "demo-repo"), {
      ".lane.yaml": [
        "agent: codex",
        "mode: session",
        "session_grouping: source_tab",
        "windows:",
        "  - name: main",
        "    panes:",
        "      - command: <agent>",
        "",
      ].join("\n"),
    });
    const wt = await addWorktree(repo, join(tmp, "wt-win"), "feat-win");
    const env = await makeTestEnv(tmp, {
      cwd: repo,
      driver: createTestDriver({ epoch: "boot-2" }),
    });
    const project = await projectOf(env.ctx.local, repo);

    await writeLane(
      env.ctx.local,
      makeLane({
        handle: "feat-win",
        project,
        worktree: wt,
        branch: "feat-win",
        agent: null,
        session: "dead-win",
        epoch: "boot-1",
        mode: "session",
      }),
    );

    const code = await main(["resurrect"], env.ctx);
    expect(code).toBe(0);
    expect(env.driver.calls.open).toHaveLength(1);
    const call = env.driver.calls.open[0];
    expect(call.opts.group).toBeUndefined();
    expect(call.opts.mode).toBe("session");
    expect(call.opts.windows[0].panes[0].run).toContain("codex");
    expect(call.opts.windows[0].panes[0].run).toContain("resume --last");
  });
});

test("preserves stored mode: session even when config enables session_grouping: source_tab without windows:", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "demo-repo"), {
      ".lane.yaml": ["session_grouping: source_tab", ""].join("\n"),
    });
    const wt = await addWorktree(repo, join(tmp, "wt-sess"), "feat-sess");
    const env = await makeTestEnv(tmp, {
      cwd: repo,
      driver: createTestDriver({ epoch: "boot-2" }),
    });
    const project = await projectOf(env.ctx.local, repo);

    await writeLane(
      env.ctx.local,
      makeLane({
        handle: "feat-sess",
        project,
        worktree: wt,
        branch: "feat-sess",
        agent: "claude",
        session: "dead-sess",
        epoch: "boot-1",
        mode: "session",
      }),
    );

    const code = await main(["resurrect"], env.ctx);
    expect(code).toBe(0);
    expect(env.driver.calls.open).toHaveLength(1);
    expect(env.driver.calls.open[0].opts.mode).toBe("session");
    expect(env.driver.calls.open[0].opts.group).toBeUndefined();
  });
});

test("remote preapprove in resurrect does not leak controller HOME or CLAUDE_CONFIG_DIR", async () => {
  await withTempDir(async (tmp) => {
    const localRepo = await initRepo(join(tmp, "local-repo"));
    const remoteRepo = await initRepo(join(tmp, "remote-repo"));
    const remoteWt = await addWorktree(remoteRepo, join(tmp, "remote-wt"), "feat-rem-trust");
    const remoteHome = join(tmp, "remote-home");
    await mkdir(remoteHome, { recursive: true });

    const remoteDriver = createTestDriver({
      id: "rex",
      epoch: "remote-boot-2",
      env: { ...process.env, HOME: remoteHome, CLAUDE_CONFIG_DIR: "" },
    });
    const env = await makeTestEnv(tmp, {
      cwd: localRepo,
      driver: remoteDriver,
      hostName: async (host) => (host === "box" ? "rex-box" : null),
      ioFor: async (host) => {
        if (host === "box") {
          return {
            os: "linux",
            exec: (argv, opts) => remoteDriver.exec("rex-box", argv, opts),
            put: (localPath, hostPath) => remoteDriver.put("rex-box", localPath, hostPath),
            read: env.ctx.local.read,
            shellArgv: (text) => ["sh", "-c", text],
          };
        }
        return env.ctx.local;
      },
    });
    const project = await projectOf(env.ctx.local, localRepo);
    const remoteLane = makeLane({
      handle: "feat-rem-trust",
      project,
      host: "box",
      worktree: remoteWt,
      branch: "feat-rem-trust",
      agent: "claude",
      session: "dead-remote-trust",
      epoch: "remote-boot-1",
      mode: "session",
    });
    const remoteIo = await env.ctx.ioFor("box", "rex");
    await writeLane(remoteIo, remoteLane);
    await writePointer(env.ctx, remoteLane);

    const code = await main(["resurrect"], env.ctx);
    expect(code).toBe(0);
    expect(existsSync(join(env.claudeConfigDir, ".claude.json"))).toBe(false);
    const remoteClaudePath = join(remoteHome, ".claude.json");
    expect(existsSync(remoteClaudePath)).toBe(true);
    const remoteTrust = JSON.parse(await readFile(remoteClaudePath, "utf8"));
    expect(remoteTrust.projects[remoteRepo]?.hasTrustDialogAccepted).toBe(true);
  });
});

test("per-lane driver.alive() error does not poison serverErrors for sibling healthy lanes", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "demo-repo"));
    const wtBad = await addWorktree(repo, join(tmp, "wt-a-bad"), "a-bad");
    const wtGood = await addWorktree(repo, join(tmp, "wt-b-good"), "b-good");

    const baseDriver = createTestDriver({ id: "rex", epoch: "boot-2" });
    const driver = {
      ...baseDriver,
      async alive(sessionRef) {
        if (sessionRef === "malformed-ref") {
          throw new LaneError("error", "malformed session reference");
        }
        return baseDriver.alive(sessionRef);
      },
    };
    const env = await makeTestEnv(tmp, { cwd: repo, driver });
    const project = await projectOf(env.ctx.local, repo);

    await writeLane(
      env.ctx.local,
      makeLane({
        handle: "a-bad",
        project,
        worktree: wtBad,
        branch: "a-bad",
        session: "malformed-ref",
        epoch: "boot-1",
      }),
    );
    await writeLane(
      env.ctx.local,
      makeLane({
        handle: "b-good",
        project,
        worktree: wtGood,
        branch: "b-good",
        session: "dead-good",
        epoch: "boot-1",
      }),
    );

    const code = await main(["resurrect"], env.ctx);
    expect(code).toBe(0);
    const out = env.getStdout();
    expect(out).toContain("a-bad                -> skipping (Rex unavailable: malformed session reference)");
    expect(out).toContain("b-good               -> restoring");
    expect(out).toContain("✓ Restored 1 worktree(s): b-good");
    expect(baseDriver.calls.open).toHaveLength(1);
  });
});

test("cold server epoch fallback reads driver.epoch after startSession when pre-start epoch is null", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "demo-repo"));
    const wt = await addWorktree(repo, join(tmp, "wt-cold"), "cold-branch");

    const baseDriver = createTestDriver({ id: "tmux", epoch: null });
    const driver = {
      ...baseDriver,
      async open(host, opts) {
        const ref = await baseDriver.open(host, opts);
        baseDriver.setEpoch("tmux-boot-2");
        return ref;
      },
    };
    const env = await makeTestEnv(tmp, {
      cwd: repo,
      driver,
      drivers: { tmux: driver },
    });
    const project = await projectOf(env.ctx.local, repo);

    await writeLane(
      env.ctx.local,
      makeLane({
        handle: "cold-branch",
        project,
        mux: "tmux",
        worktree: wt,
        branch: "cold-branch",
        session: "dead-old",
        epoch: "tmux-boot-1",
      }),
    );

    const code = await main(["resurrect"], env.ctx);
    expect(code).toBe(0);
    const updated = await readLane(env.ctx.local, wt);
    expect(updated.epoch).toBe("tmux-boot-2");
  });
});

test("help flag documents --dry-run and exits 0", async () => {
  await withTempDir(async (tmp) => {
    const repo = await initRepo(join(tmp, "demo-repo"));
    const env = await makeTestEnv(tmp, { cwd: repo });

    const code = await main(["resurrect", "--help"], env.ctx);
    expect(code).toBe(0);
    expect(env.getStdout()).toContain("--dry-run");
  });
});

test("parity cases in tools/lane-parity/cases/resurrect.mjs pass validateCase statically", () => {
  expect(parityCases.length).toBeGreaterThanOrEqual(4);
  for (const parityCase of parityCases) {
    const meta = validateCase(parityCase);
    expect(meta.mode).toBe("both");
    expect(parityCase.command).toBe("resurrect");
  }
});
