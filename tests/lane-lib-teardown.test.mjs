import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, realpathSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { main, parseArgs } from "../plugins/pstack/skills/lane/scripts/lib/cli.mjs";
import { command as teardownCommand } from "../plugins/pstack/skills/lane/scripts/lib/commands/_teardown.mjs";
import { defaultContext, shellArgvFor } from "../plugins/pstack/skills/lane/scripts/lib/context.mjs";
import { createTestDriver } from "../plugins/pstack/skills/lane/scripts/lib/drivers/test.mjs";
import { buildExecLine } from "../plugins/pstack/skills/lane/scripts/lib/drivers/tuios.mjs";
import { EXIT, LaneError } from "../plugins/pstack/skills/lane/scripts/lib/errors.mjs";
import {
  gitDir,
  localBranchExists,
  worktreeAdd,
  worktreeList,
} from "../plugins/pstack/skills/lane/scripts/lib/git.mjs";
import {
  clonePath,
  listPointers,
  projectOf,
  readLane,
  writeLane,
  writePointer,
} from "../plugins/pstack/skills/lane/scripts/lib/lanes.mjs";
import {
  buildDeferredTeardownArgv,
  captureWorktreeIdentity,
  closeSession,
  filterTrustAgentEnv,
  finishDestructiveTeardown,
  metadataMatches,
  planSessionClose,
  remainingEntries,
  removeLane,
  removeTreeQuarantined,
  resolveLocalWorktreePath,
  runDeferredTeardown,
} from "../plugins/pstack/skills/lane/scripts/lib/teardown.mjs";
import { preapprove } from "../plugins/pstack/skills/lane/scripts/lib/trust.mjs";

/** @type {string[]} */
const tempDirs = [];
/** @type {string[]} */
const chmodRestorePaths = [];

async function makeTempDir(prefix = "lane-teardown-test-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (chmodRestorePaths.length > 0) {
    const p = chmodRestorePaths.pop();
    if (p) {
      await chmod(p, 0o755).catch(() => {});
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function captureStreams() {
  let out = "";
  let err = "";
  return {
    stdout: {
      write(text) {
        out += String(text);
      },
    },
    stderr: {
      write(text) {
        err += String(text);
      },
    },
    out: () => out,
    err: () => err,
  };
}

/**
 * @param {() => Promise<unknown>} fn
 * @returns {Promise<LaneError>}
 */
async function expectLaneError(fn) {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(LaneError);
    expect(err.kind).toBe("error");
    expect(EXIT[err.kind]).toBe(1);
    return err;
  }
  throw new Error("Expected LaneError to be thrown, but promise resolved");
}

function makeBaseConfig(overrides = {}) {
  return {
    location: null,
    main_branch: "main",
    base_branch: null,
    worktree_dir: null,
    worktree_naming: "full",
    worktree_prefix: null,
    layout: {
      windows: [],
      fromWindowsKey: false,
      mode: "window",
      windowPlacement: "rightmost",
      sessionGrouping: "none",
      windowPrefix: "wx-",
      defaultSession: null,
      promptFileOnly: false,
      ...(overrides.layout ?? {}),
    },
    agent: "claude",
    agents: {
      ...(overrides.agents ?? {}),
    },
    hooks: {
      shell: null,
      post_create: [],
      pre_merge: [],
      pre_remove: [],
      ...(overrides.hooks ?? {}),
    },
    files: { copy: [], symlink: [] },
    remote_files: { copy: [], symlink: [] },
    merge_strategy: null,
    merge_keep: false,
    confirm_unmerged_removal: true,
    auto_name: null,
    nerdfont: false,
    status_icons: { working: "*", waiting: "?", done: "+" },
    placement: null,
    hosts: {
      ...(overrides.hosts ?? {}),
    },
    cleanup: { min_age_secs: 0 },
    github: { author: null, reviewer: null },
    parity: { repo: null },
  };
}

function cleanEnv(extra = {}) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (
      typeof v === "string" &&
      !k.startsWith("LANE_") &&
      !k.startsWith("WORKREX_") &&
      k !== "XDG_CONFIG_HOME" &&
      k !== "XDG_STATE_HOME" &&
      k !== "CLAUDE_CONFIG_DIR" &&
      k !== "CODEX_HOME"
    ) {
      out[k] = v;
    }
  }
  return { ...out, ...extra };
}

async function runGit(io, cwd, args) {
  const res = await io.exec(["git", "-C", cwd, ...args], {
    env: {
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  if (res.code !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

async function createRepoWithCommit(baseDir, name = "repo") {
  const repoDir = join(baseDir, name);
  await mkdir(repoDir, { recursive: true });
  const ctx = defaultContext({ cwd: repoDir, env: cleanEnv() });
  const io = ctx.local;
  await runGit(io, repoDir, ["init", "-b", "main"]);
  await writeFile(join(repoDir, "README.md"), "hello\n", "utf8");
  await runGit(io, repoDir, ["add", "README.md"]);
  await runGit(io, repoDir, ["commit", "-m", "initial"]);
  return { repoDir: realpathSync(repoDir), io };
}

async function createWorktreeFixture(io, repoDir, handle, branch = handle, opts = {}) {
  const parent = join(dirname(repoDir), `${basename(repoDir)}__worktrees`);
  await mkdir(parent, { recursive: true });
  const wtPath = join(parent, handle);
  await worktreeAdd(io, repoDir, {
    path: wtPath,
    branch,
    base: opts.base ?? "main",
    createBranch: opts.createBranch ?? true,
  });
  return realpathSync(wtPath);
}

function makeLaneRecord(overrides = {}) {
  return {
    handle: "feat-1",
    project: "owner/repo",
    host: "local",
    mux: "rex",
    worktree: "/tmp/wt",
    branch: "feat-1",
    base: "main",
    agent: "muse",
    session: "pane-1",
    launch: { at: "2026-01-01T00:00:00Z", prompted: true },
    epoch: "epoch-1",
    extraWindows: [],
    mode: "window",
    target: null,
    parentSession: null,
    headless: false,
    homecoming: null,
    createdAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function makeTestContext({
  cwd,
  home,
  stateDir,
  configDir,
  driver,
  driverFor,
  config,
  self,
  env,
  local,
  ioFor,
  hostName,
}) {
  const streams = captureStreams();
  const effectiveEnv = cleanEnv({
    HOME: home,
    ...(env ?? {}),
  });
  const ctx = defaultContext({
    cwd,
    home,
    env: effectiveEnv,
    dirs: {
      config: configDir ?? join(home, ".config", "lane"),
      state: stateDir ?? join(home, ".local", "state", "lane"),
    },
    stdout: streams.stdout,
    stderr: streams.stderr,
    config: async () => config ?? makeBaseConfig(),
    driverFor: driverFor ?? (async () => driver),
    ...(self ? { self } : {}),
    ...(local ? { local } : {}),
    ...(ioFor ? { ioFor } : {}),
    ...(hostName ? { hostName } : {}),
  });
  return { ctx, streams };
}

function makeHostIoFromDriver(driver, muxHost, os = "linux") {
  /** @type {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Io} */
  return {
    os,
    exec(argv, opts = {}) {
      return driver.exec(muxHost, argv, opts);
    },
    put(localPath, hostPath) {
      return driver.put(muxHost, localPath, hostPath);
    },
    async read(hostPath) {
      try {
        return await readFile(hostPath, "utf8");
      } catch (err) {
        if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
          return null;
        }
        throw err;
      }
    },
    shellArgv(text) {
      return shellArgvFor(os, text);
    },
  };
}

async function waitForFile(filePath, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      const content = await readFile(filePath, "utf8");
      if (content.trim().length > 0) return content;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for file '${filePath}'`);
}

describe("pure helpers: metadataMatches, planSessionClose, buildDeferredTeardownArgv, remainingEntries", () => {
  test("metadataMatches compares device and inode strictly", () => {
    expect(metadataMatches({ device: 10, inode: 20 }, { device: 10, inode: 20 })).toBe(true);
    expect(metadataMatches({ device: 10, inode: 20 }, { device: 11, inode: 20 })).toBe(false);
    expect(metadataMatches({ device: 10, inode: 20 }, { device: 10, inode: 21 })).toBe(false);
    expect(metadataMatches(null, { device: 10, inode: 20 })).toBe(false);
    expect(metadataMatches({ device: 10, inode: 20 }, null)).toBe(false);
    expect(metadataMatches({ device: NaN, inode: 20 }, { device: NaN, inode: 20 })).toBe(false);
  });

  test("planSessionClose computes exact window order and lane.json fields for agent, current, and all", () => {
    const lane = makeLaneRecord({
      session: "pane-agent",
      extraWindows: ["pane-extra-1", "pane-extra-2", "pane-extra-1"],
    });

    const agentPlan = planSessionClose(lane, "agent", ["pane-agent"]);
    expect(agentPlan.nonCurrent).toEqual([]);
    expect(agentPlan.currentToClose).toBe("pane-agent");
    expect(agentPlan.nextLane.session).toBeNull();
    expect(agentPlan.nextLane.launch).toBeNull();
    expect(agentPlan.nextLane.epoch).toBeNull();
    expect(agentPlan.nextLane.extraWindows).toEqual(["pane-extra-1", "pane-extra-2", "pane-extra-1"]);
    expect(agentPlan.changed).toBe(true);

    const curExtraPlan = planSessionClose(lane, "current", ["pane-extra-2"]);
    expect(curExtraPlan.nonCurrent).toEqual([]);
    expect(curExtraPlan.currentToClose).toBe("pane-extra-2");
    expect(curExtraPlan.nextLane.session).toBe("pane-agent");
    expect(curExtraPlan.nextLane.launch).toEqual(lane.launch);
    expect(curExtraPlan.nextLane.epoch).toBe("epoch-1");
    expect(curExtraPlan.nextLane.extraWindows).toEqual(["pane-extra-1", "pane-extra-1"]);
    expect(curExtraPlan.changed).toBe(true);

    const curAgentPlan = planSessionClose(lane, "current", ["pane-agent"]);
    expect(curAgentPlan.nonCurrent).toEqual([]);
    expect(curAgentPlan.currentToClose).toBe("pane-agent");
    expect(curAgentPlan.nextLane.session).toBeNull();
    expect(curAgentPlan.nextLane.launch).toBeNull();
    expect(curAgentPlan.nextLane.epoch).toBeNull();
    expect(curAgentPlan.nextLane.extraWindows).toEqual(["pane-extra-1", "pane-extra-2", "pane-extra-1"]);

    const curFallbackPlan = planSessionClose(lane, "current", []);
    expect(curFallbackPlan.nonCurrent).toEqual(["pane-agent"]);
    expect(curFallbackPlan.currentToClose).toBeNull();
    expect(curFallbackPlan.nextLane.session).toBeNull();
    expect(curFallbackPlan.nextLane.extraWindows).toEqual(["pane-extra-1", "pane-extra-2", "pane-extra-1"]);

    const allPlan = planSessionClose(lane, "all", ["pane-agent"]);
    expect(allPlan.nonCurrent).toEqual(["pane-extra-1", "pane-extra-2"]);
    expect(allPlan.currentToClose).toBe("pane-agent");
    expect(allPlan.nextLane.session).toBeNull();
    expect(allPlan.nextLane.launch).toBeNull();
    expect(allPlan.nextLane.epoch).toBeNull();
    expect(allPlan.nextLane.extraWindows).toEqual([]);

    expect(() => planSessionClose(lane, /** @type {never} */ ("invalid"), [])).toThrow(LaneError);
  });

  test("buildDeferredTeardownArgv uses --flag=value and parses values starting with '-'", () => {
    const argv = buildDeferredTeardownArgv(["node", "/path/to/lane.mjs"], {
      worktree: "/tmp/-weird-wt",
      repo: "/tmp/repo",
      handle: "-weird-handle",
      project: "owner/repo",
      host: "local",
      mux: "rex",
      mode: "session",
      session: "-session-ref",
      defaultSession: "-main",
      branch: "-leading-dash-branch",
      base: "release",
      mainBranch: "trunk",
      allowUnmerged: true,
      keepBranch: true,
      checked: true,
      squashMerged: true,
      agentEnv: { XDG_CONFIG_HOME: "/tmp/-xdg" },
      device: 42,
      inode: 99,
      adminDir: "/tmp/repo/.git/worktrees/-weird",
      commonDir: "/tmp/repo/.git",
      delayMs: 150,
      closeTimeoutMs: 5000,
    });

    expect(argv[0]).toBe("node");
    expect(argv[1]).toBe("/path/to/lane.mjs");
    expect(argv[2]).toBe("_teardown");
    expect(argv).toContain("--branch=-leading-dash-branch");
    expect(argv).toContain("--session=-session-ref");
    expect(argv).toContain("--keep-branch");
    expect(argv).toContain("--checked");
    expect(argv).toContain("--squash-merged");

    const parsed = parseArgs(teardownCommand, argv.slice(3));
    expect(parsed.flags.worktree).toBe("/tmp/-weird-wt");
    expect(parsed.flags.branch).toBe("-leading-dash-branch");
    expect(parsed.flags.base).toBe("release");
    expect(parsed.flags["main-branch"]).toBe("trunk");
    expect(parsed.flags["allow-unmerged"]).toBe(true);
    expect(parsed.flags.session).toBe("-session-ref");
    expect(parsed.flags["default-session"]).toBe("-main");
    expect(parsed.flags["keep-branch"]).toBe(true);
    expect(parsed.flags.checked).toBe(true);
    expect(parsed.flags["squash-merged"]).toBe(true);
    expect(parsed.flags.device).toBe("42");
    expect(parsed.flags.inode).toBe("99");
  });

  test("remainingEntries reports metadata only, never follows symlinks, and enforces entry/depth/byte bounds", async () => {
    const base = await makeTempDir();
    const root = join(base, "trash");
    const outside = join(base, "outside");
    await mkdir(join(outside, "deep"), { recursive: true });
    await writeFile(join(outside, "deep", "outside-secret.txt"), "OUTSIDE_SECRET_PAYLOAD", "utf8");

    await mkdir(join(root, "a", "b", "c", "d", "e", "f", "g"), { recursive: true });
    await writeFile(join(root, "secret.txt"), "TOP_SECRET_CONTENT_NEVER_LEAK", "utf8");
    await writeFile(join(root, "a", "b", "c", "d", "e", "f", "g", "too-deep.txt"), "deep", "utf8");
    await symlink(outside, join(root, "outside-link"));

    const io = defaultContext({ cwd: base }).local;
    const snap = await remainingEntries(io, root);

    expect(snap).toContain("file secret.txt");
    expect(snap).toContain("symlink outside-link");
    expect(snap).not.toContain("TOP_SECRET_CONTENT_NEVER_LEAK");
    expect(snap).not.toContain("OUTSIDE_SECRET_PAYLOAD");
    expect(snap).not.toContain("outside-secret.txt");
    expect(snap).not.toContain("too-deep.txt");
    expect(snap).toContain("depth-limit");

    const manyDir = join(base, "many");
    await mkdir(manyDir, { recursive: true });
    for (let i = 0; i < 20; i++) {
      await writeFile(join(manyDir, `file-${String(i).padStart(2, "0")}.txt`), "x", "utf8");
    }
    const entryBounded = await remainingEntries(io, manyDir, { maxEntries: 5 });
    expect(entryBounded).toContain("entry limit (5)");
    expect(entryBounded.split("\n").filter((l) => l.startsWith("file ")).length).toBe(5);

    const byteBounded = await remainingEntries(io, manyDir, { maxBytes: 180 });
    expect(Buffer.byteLength(byteBounded, "utf8")).toBeLessThanOrEqual(180);
    expect(byteBounded).toContain("truncated");
  });
});

describe("closeSession", () => {
  test("handles agent, current (extra, agent, fallback), and all with lane.json persistence and defaultSession focus", async () => {
    const base = await makeTempDir();
    const home = join(base, "home");
    await mkdir(home, { recursive: true });
    const { repoDir, io } = await createRepoWithCommit(base);
    const wtPath = await createWorktreeFixture(io, repoDir, "feat-close");

    const driver = createTestDriver();
    const mainSess = await driver.open(null, {
      name: "main",
      cwd: repoDir,
      windows: [{ panes: [{ name: "shell" }] }],
      mode: "session",
      focus: false,
    });
    const agentRef = await driver.open(null, {
      name: "wx-feat-close",
      cwd: wtPath,
      windows: [{ panes: [{ name: "agent", agent: true }] }],
      mode: "session",
      focus: true,
    });
    const extra1 = await driver.open(null, {
      name: "wx-feat-close-shell",
      cwd: wtPath,
      windows: [{ panes: [{ name: "shell" }] }],
      mode: "session",
      focus: false,
    });
    const extra2 = await driver.open(null, {
      name: "wx-feat-close-logs",
      cwd: wtPath,
      windows: [{ panes: [{ name: "logs" }] }],
      mode: "session",
      focus: false,
    });

    const lane = makeLaneRecord({
      handle: "feat-close",
      worktree: wtPath,
      branch: "feat-close",
      session: agentRef,
      extraWindows: [extra1, extra2],
      mode: "session",
    });
    await writeLane(io, lane);

    const config = makeBaseConfig({
      layout: {
        mode: "session",
        windowPrefix: "wx-",
        defaultSession: "main",
      },
    });
    const { ctx, streams } = makeTestContext({ cwd: repoDir, home, driver, config });

    driver.setCurrent(extra1);
    await closeSession(ctx, lane, { which: "current" });
    expect(await driver.alive(extra1)).toBe(false);
    expect(await driver.alive(agentRef)).toBe(true);
    expect(await driver.alive(extra2)).toBe(true);
    expect(driver.calls.focus.map((c) => c.session)).toEqual([mainSess]);

    const afterExtra = await readLane(io, wtPath);
    expect(afterExtra?.session).toBe(agentRef);
    expect(afterExtra?.launch).toEqual(lane.launch);
    expect(afterExtra?.epoch).toBe(lane.epoch);
    expect(afterExtra?.extraWindows).toEqual([extra2]);

    /** @type {string[]} */
    const events = [];
    const origClose = driver.close.bind(driver);
    const origFocus = driver.focus.bind(driver);
    driver.close = async (ref) => {
      if (ref === agentRef) {
        const persisted = await readLane(io, wtPath);
        events.push(`before-current-close:session=${String(persisted?.session)}:extras=${persisted?.extraWindows.length}`);
      }
      events.push(`close:${ref}`);
      return origClose(ref);
    };
    driver.focus = async (ref) => {
      events.push(`focus:${ref}`);
      return origFocus(ref);
    };

    driver.setCurrent(agentRef);
    await closeSession(ctx, afterExtra, { which: "all" });

    expect(events).toEqual([
      `close:${extra2}`,
      `focus:${mainSess}`,
      "before-current-close:session=null:extras=0",
      `close:${agentRef}`,
    ]);
    expect(await driver.alive(agentRef)).toBe(false);
    expect(await driver.alive(extra2)).toBe(false);
    expect(streams.out()).toBe("");
    expect(streams.err()).toBe("");

    await expectLaneError(() => closeSession(ctx, lane, { which: /** @type {never} */ ("bogus") }));
  });

  test("which: 'agent' closes only agent window and keeps extraWindows", async () => {
    const base = await makeTempDir();
    const home = join(base, "home");
    await mkdir(home, { recursive: true });
    const { repoDir, io } = await createRepoWithCommit(base);
    const wtPath = await createWorktreeFixture(io, repoDir, "feat-agent-only");

    const driver = createTestDriver();
    const agentRef = await driver.open(null, {
      name: "wx-agent",
      cwd: wtPath,
      windows: [{ panes: [{ name: "agent", agent: true }] }],
      mode: "window",
      focus: false,
    });
    const extraRef = await driver.open(null, {
      name: "wx-extra",
      cwd: wtPath,
      windows: [{ panes: [{ name: "shell" }] }],
      mode: "window",
      focus: false,
    });

    const lane = makeLaneRecord({
      handle: "feat-agent-only",
      worktree: wtPath,
      branch: "feat-agent-only",
      session: agentRef,
      extraWindows: [extraRef],
      mode: "window",
    });
    await writeLane(io, lane);

    const { ctx } = makeTestContext({ cwd: repoDir, home, driver });
    await closeSession(ctx, lane, { which: "agent" });

    expect(await driver.alive(agentRef)).toBe(false);
    expect(await driver.alive(extraRef)).toBe(true);
    const updated = await readLane(io, wtPath);
    expect(updated?.session).toBeNull();
    expect(updated?.launch).toBeNull();
    expect(updated?.epoch).toBeNull();
    expect(updated?.extraWindows).toEqual([extraRef]);
  });
});

describe("removeLane: local teardown, call order, convergence, and safety", () => {
  test("tears down a full local lane with hooks, trust cleanup (using AgentLaunch.env), quarantined tree removal, branch -D, and pointer removal", async () => {
    const base = await makeTempDir();
    const home = join(base, "home");
    const customXdg = join(base, "agent-xdg");
    await mkdir(home, { recursive: true });
    await mkdir(customXdg, { recursive: true });

    const { repoDir, io } = await createRepoWithCommit(base);
    const wtPath = await createWorktreeFixture(io, repoDir, "feat-full");

    await writeFile(join(wtPath, "feature.txt"), "new feature\n", "utf8");
    await runGit(io, wtPath, ["add", "feature.txt"]);
    await runGit(io, wtPath, ["commit", "-m", "feat work"]);

    const agentTrustEnv = cleanEnv({ HOME: home, XDG_CONFIG_HOME: customXdg });
    await preapprove(io, { kind: "claude", repo: repoDir, worktree: wtPath, env: agentTrustEnv });
    await preapprove(io, { kind: "muse", repo: repoDir, worktree: wtPath, env: agentTrustEnv });
    await preapprove(io, { kind: "agy", repo: repoDir, worktree: wtPath, env: agentTrustEnv });

    const museTrustPath = join(customXdg, "muse", "trust.json");
    const agyTrustPath = join(home, ".gemini", "antigravity-cli", "settings.json");
    const claudeTrustPath = join(home, ".claude.json");
    expect(await readFile(museTrustPath, "utf8")).toContain(wtPath);
    expect(await readFile(agyTrustPath, "utf8")).toContain(wtPath);
    expect(await readFile(claudeTrustPath, "utf8")).toContain(repoDir);

    const driver = createTestDriver();
    const agentRef = await driver.open(null, {
      name: "wx-feat-full",
      cwd: wtPath,
      windows: [{ panes: [{ name: "agent", agent: true }] }],
      mode: "window",
      focus: false,
    });
    const extraRef = await driver.open(null, {
      name: "wx-feat-full-extra",
      cwd: wtPath,
      windows: [{ panes: [{ name: "shell" }] }],
      mode: "window",
      focus: false,
    });

    const lane = makeLaneRecord({
      handle: "feat-full",
      project: "owner/repo",
      worktree: wtPath,
      branch: "feat-full",
      agent: "custom-muse",
      session: agentRef,
      extraWindows: [extraRef],
    });
    await writeLane(io, lane);

    const hookDumpPath = join(base, "hook-dump.json");
    const config = makeBaseConfig({
      agents: {
        "custom-muse": {
          command: "muse",
          type: "muse",
          args: [],
          env: { XDG_CONFIG_HOME: customXdg },
        },
      },
      hooks: {
        pre_remove: [
          `node -e 'require("node:fs").writeFileSync(process.argv[1], JSON.stringify({ cwd: process.cwd(), handle: process.env.LANE_HANDLE, wt: process.env.LANE_WORKTREE_PATH, root: process.env.LANE_PROJECT_ROOT }))' '${hookDumpPath}'`,
        ],
      },
    });

    /** @type {string[][]} */
    const gitCalls = [];
    const baseCtx = makeTestContext({ cwd: repoDir, home, driver, config });
    const spyLocal = {
      ...baseCtx.ctx.local,
      async exec(argv, opts) {
        if (argv[0] === "git") gitCalls.push([...argv]);
        return baseCtx.ctx.local.exec(argv, opts);
      },
    };
    const { ctx, streams } = makeTestContext({
      cwd: repoDir,
      home,
      driver,
      config,
      local: spyLocal,
    });

    await writePointer(ctx, lane);
    expect((await listPointers(ctx)).length).toBe(1);

    await removeLane(
      ctx,
      { lane, worktree: wtPath, branch: "feat-full", host: "local" },
      { hooks: true, keepBranch: false, checked: true },
    );

    expect(streams.out()).toBe("");
    expect(streams.err()).toBe("");
    expect(await driver.alive(agentRef)).toBe(false);
    expect(await driver.alive(extraRef)).toBe(false);

    const hookDump = JSON.parse(await readFile(hookDumpPath, "utf8"));
    expect(hookDump.cwd).toBe(wtPath);
    expect(hookDump.handle).toBe("feat-full");
    expect(hookDump.wt).toBe(wtPath);
    expect(hookDump.root).toBe(repoDir);

    expect(await readFile(museTrustPath, "utf8")).not.toContain(wtPath);
    expect(await readFile(agyTrustPath, "utf8")).not.toContain(wtPath);
    expect(await readFile(claudeTrustPath, "utf8")).toContain(repoDir);

    expect(existsSync(wtPath)).toBe(false);
    expect(gitCalls.some((argv) => argv.includes("worktree") && argv.includes("remove"))).toBe(false);
    const parentEntries = await readdir(dirname(wtPath));
    expect(parentEntries.some((n) => n.startsWith(".lane_trash_"))).toBe(false);

    expect(await localBranchExists(io, repoDir, "feat-full")).toBe(false);
    expect((await worktreeList(io, repoDir)).length).toBe(1);
    expect(await listPointers(ctx)).toEqual([]);
  });

  test("executes teardown in exact order: close -> hook -> forgetTrust -> rename aside -> prune -> branch -D -> removePointer -> delete trash", async () => {
    const base = await makeTempDir();
    const home = join(base, "home");
    await mkdir(home, { recursive: true });
    const { repoDir, io } = await createRepoWithCommit(base);
    const wtPath = await createWorktreeFixture(io, repoDir, "feat-order");

    const trustEnv = cleanEnv({ HOME: home });
    await preapprove(io, { kind: "agy", repo: repoDir, worktree: wtPath, env: trustEnv });

    /** @type {string[]} */
    const steps = [];

    const driver = createTestDriver();
    const agentRef = await driver.open(null, {
      name: "wx-order",
      cwd: wtPath,
      windows: [{ panes: [{ name: "agent", agent: true }] }],
      mode: "window",
      focus: false,
    });
    const origClose = driver.close.bind(driver);
    driver.close = async (ref) => {
      steps.push("driver.close");
      return origClose(ref);
    };

    const lane = makeLaneRecord({
      handle: "feat-order",
      worktree: wtPath,
      branch: "feat-order",
      session: agentRef,
    });
    await writeLane(io, lane);

    const hookMarker = join(base, "hook-ran");
    const config = makeBaseConfig({
      hooks: {
        pre_remove: [`touch '${hookMarker}'`],
      },
    });

    const baseCtx = makeTestContext({ cwd: repoDir, home, driver, config });
    let pointerCountAtTrashDelete = -1;
    /** @type {import("../plugins/pstack/skills/lane/scripts/lib/types.mjs").Context} */
    let ctx;
    const spyLocal = {
      ...baseCtx.ctx.local,
      async exec(argv, opts) {
        if (argv[0] === "bash" && argv[2]?.includes(hookMarker)) {
          steps.push("pre_remove.hook");
        } else if (
          argv[1] === "-e" &&
          argv[2]?.includes(".lane-trust.publish-") &&
          argv[4]?.includes("antigravity-cli")
        ) {
          steps.push("forgetTrust");
        } else if (argv[0] === "node" && argv[1] === "-e" && argv[2]?.includes(".lane_trash_")) {
          steps.push("quarantine.rename");
        } else if (argv[0] === "node" && argv[1] === "-e" && argv[2]?.includes("TRANSIENT_CODES")) {
          pointerCountAtTrashDelete = (await listPointers(ctx)).length;
          steps.push("quarantine.delete");
        } else if (argv[0] === "git" && argv.includes("worktree") && argv.includes("prune")) {
          steps.push("git.worktree.prune");
        } else if (argv[0] === "git" && argv.includes("branch") && argv.includes("-D")) {
          steps.push("git.branch.-D");
        }
        return baseCtx.ctx.local.exec(argv, opts);
      },
      async put(localPath, hostPath) {
        if (hostPath.includes("antigravity-cli")) {
          steps.push("forgetTrust");
        }
        return baseCtx.ctx.local.put(localPath, hostPath);
      },
    };
    ({ ctx } = makeTestContext({ cwd: repoDir, home, driver, config, local: spyLocal }));
    await writePointer(ctx, lane);

    await removeLane(
      ctx,
      { lane, worktree: wtPath, branch: "feat-order", host: "local" },
      { hooks: true, keepBranch: false, checked: true },
    );

    expect(await listPointers(ctx)).toEqual([]);
    expect(pointerCountAtTrashDelete).toBe(0);
    expect(steps).toEqual([
      "driver.close",
      "pre_remove.hook",
      "forgetTrust",
      "quarantine.rename",
      "git.worktree.prune",
      "git.branch.-D",
      "quarantine.delete",
    ]);
  });

  test.each([
    ["windows", "local", "checked", "EBUSY", 2, true],
    ["windows", "remote", "checked", "EPERM", 3, true],
    ["windows", "local", "unchecked", "Permission denied", 2, true],
    ["windows", "remote", "unchecked", "used by another process", 2, true],
    ["windows", "local", "checked", "EPERM", Infinity, false],
    ["windows", "local", "unchecked", "Permission denied", Infinity, false],
    ["windows", "local", "unchecked", "contains modified or untracked files", Infinity, false],
    ["linux", "local", "checked", "EBUSY", Infinity, false],
    ["linux", "local", "unchecked", "Permission denied", Infinity, false],
  ])("pane close lock on %s %s (%s, %s)", async (os, host, mode, reason, failures, succeeds) => {
    const checked = mode === "checked";
    const base = await makeTempDir();
    const { repoDir, io } = await createRepoWithCommit(base);
    if (host === "remote" && !checked) {
      await runGit(io, repoDir, ["clone", "--bare", ".", join(base, "origin.git")]);
      await runGit(io, repoDir, ["remote", "add", "origin", join(base, "origin.git")]);
    }
    const branch = "topic";
    const worktree = await createWorktreeFixture(io, repoDir, branch);
    const home = join(base, "home");
    await mkdir(home);
    const driver = createTestDriver();
    const session = await driver.open(host === "local" ? null : host, {
      name: "locked-pane", cwd: worktree, windows: [{ panes: [{ name: "agent" }] }],
      mode: "window", focus: false,
    });
    let attempts = 0;
    const targetIo = {
      ...io, os,
      async exec(argv, opts) {
        const rename = argv[1] === "-e" && argv[2].includes("fs.renameSync(worktree,");
        const remove = argv[0] === "git" && argv.includes("worktree") && argv.includes("remove");
        if (checked ? rename : remove) {
          expect(await driver.alive(session)).toBe(false);
          if (++attempts <= failures) {
            return rename
              ? { code: 0, stdout: JSON.stringify({ status: "error", code: reason, message: reason }), stderr: "" }
              : { code: 128, stdout: "", stderr: `fatal: failed to delete '${worktree}': ${reason}` };
          }
        }
        return io.exec(argv, opts);
      },
    };
    const config = makeBaseConfig({ hosts: { remote: { projects: base, os, rex: "remote" } } });
    const { ctx } = makeTestContext({
      cwd: repoDir, home, driver, config, local: host === "local" ? targetIo : io,
      ioFor: async () => targetIo, hostName: async () => host === "local" ? null : host,
    });
    const lane = makeLaneRecord({ worktree, host, session, handle: branch, branch });
    await writeLane(io, lane);
    const schedule = globalThis.setTimeout;
    const timer = spyOn(globalThis, "setTimeout").mockImplementation((fn, ms, ...args) =>
      schedule(fn, ms <= 400 ? Math.min(ms, 1) : ms, ...args));
    try {
      const action = () => removeLane(ctx, { worktree, lane, host, branch },
        { checked, keepBranch: false, hooks: false });
      if (succeeds) {
        await action();
        expect(attempts).toBe(failures + 1);
      } else {
        const error = await expectLaneError(action);
        expect(error.message).toContain(reason);
        const expectsRetry = os === "windows" && reason !== "contains modified or untracked files";
        if (expectsRetry) {
          expect(attempts).toBeGreaterThan(1);
          expect(attempts).toBeLessThanOrEqual(9);
        } else {
          expect(attempts).toBe(1);
        }
      }
      expect(existsSync(worktree)).toBe(!succeeds);
      expect(await localBranchExists(io, repoDir, branch)).toBe(!succeeds);
    } finally {
      timer.mockRestore();
    }
  });

  test.each(["empty", "replaced", "repopulated"])("partial Git removal leaves a %s directory", async (state) => {
    const base = await makeTempDir();
    const { repoDir, io } = await createRepoWithCommit(base);
    const branch = "topic";
    const worktree = await createWorktreeFixture(io, repoDir, branch);
    const { ctx } = makeTestContext({ cwd: repoDir, home: base, driver: createTestDriver() });
    let partial = false;
    const targetIo = {
      ...io, os: "windows",
      async exec(argv, opts) {
        if (!partial && argv[0] === "git" && argv.includes("worktree") && argv.includes("remove")) {
          partial = true;
          for (const entry of await readdir(worktree)) await rm(join(worktree, entry));
          await runGit(io, repoDir, ["worktree", "prune", "--expire=now"]);
          if (state === "replaced") {
            await rename(worktree, join(base, "original"));
            await mkdir(worktree);
          } else if (state === "repopulated") {
            await writeFile(join(worktree, "keep"), "keep");
          }
          return { code: 255, stdout: "", stderr: `error: failed to delete '${worktree}': Permission denied` };
        }
        return io.exec(argv, opts);
      },
    };
    const action = () => finishDestructiveTeardown(ctx, targetIo, {
      worktree, branch, repo: repoDir, host: "local", checked: false, keepBranch: false,
    });
    if (state === "empty") await action();
    else await expectLaneError(action);
    expect(partial).toBe(true);
    expect(existsSync(worktree)).toBe(state !== "empty");
    expect(await localBranchExists(io, repoDir, branch)).toBe(state !== "empty");
    if (state === "repopulated") expect(await readFile(join(worktree, "keep"), "utf8")).toBe("keep");
  });

  test("round 2: surviving admin dir after worktree delete fails instead of masking permission error", async () => {
    const base = await makeTempDir();
    const { repoDir, io } = await createRepoWithCommit(base);
    const branch = "topic";
    const worktree = await createWorktreeFixture(io, repoDir, branch);
    const { ctx } = makeTestContext({ cwd: repoDir, home: base, driver: createTestDriver() });
    const schedule = globalThis.setTimeout;
    const timer = spyOn(globalThis, "setTimeout").mockImplementation((fn, ms, ...args) =>
      schedule(fn, Math.min(ms, 1), ...args));
    let removedWorktree = false;
    const targetIo = {
      ...io, os: "windows",
      async exec(argv, opts) {
        if (!removedWorktree && argv[0] === "git" && argv.includes("worktree") && argv.includes("remove")) {
          removedWorktree = true;
          await rm(worktree, { recursive: true, force: true });
          return { code: 255, stdout: "", stderr: "error: failed to delete '.git/worktrees/topic': Permission denied" };
        }
        if (removedWorktree && argv[0] === "git" && argv.includes("worktree") && argv.includes("prune")) {
          return { code: 0, stdout: "", stderr: "error: failed to delete '.git/worktrees/topic': Permission denied" };
        }
        return io.exec(argv, opts);
      },
    };
    try {
      const error = await expectLaneError(() => finishDestructiveTeardown(ctx, targetIo, {
        worktree, branch, repo: repoDir, host: "local", checked: false, keepBranch: true,
      }));
      expect(error.message).toMatch(/Permission denied|admin/i);
    } finally {
      timer.mockRestore();
    }
  });

  test("round 2: transient cleanup-probe error does not permanently disable git worktree remove retries", async () => {
    const base = await makeTempDir();
    const { repoDir, io } = await createRepoWithCommit(base);
    const branch = "topic";
    const worktree = await createWorktreeFixture(io, repoDir, branch);
    const { ctx } = makeTestContext({ cwd: repoDir, home: base, driver: createTestDriver() });
    const schedule = globalThis.setTimeout;
    const timer = spyOn(globalThis, "setTimeout").mockImplementation((fn, ms, ...args) =>
      schedule(fn, Math.min(ms, 1), ...args));
    let gitRemoveCalls = 0;
    let probeCalls = 0;
    const targetIo = {
      ...io, os: "windows",
      async exec(argv, opts) {
        if (argv[0] === "git" && argv.includes("worktree") && argv.includes("remove")) {
          if (++gitRemoveCalls === 1) {
            return { code: 128, stdout: "", stderr: `fatal: failed to delete '${worktree}': Permission denied` };
          }
        }
        if (argv[1] === "-e" && argv[2].includes("still_worktree") && ++probeCalls === 1) {
          return { code: 0, stdout: JSON.stringify({ status: "error", stage: "probe", code: "EBUSY", message: "EBUSY" }), stderr: "" };
        }
        return io.exec(argv, opts);
      },
    };
    try {
      await finishDestructiveTeardown(ctx, targetIo, {
        worktree, branch, repo: repoDir, host: "local", checked: false, keepBranch: false,
      });
      expect(gitRemoveCalls).toBe(2);
      expect(probeCalls).toBe(2);
      expect(existsSync(worktree)).toBe(false);
    } finally {
      timer.mockRestore();
    }
  });

  test("round 2: permanent EIO recovery probe error surfaces instead of earlier Git error", async () => {
    const base = await makeTempDir();
    const { repoDir, io } = await createRepoWithCommit(base);
    const branch = "topic";
    const worktree = await createWorktreeFixture(io, repoDir, branch);
    const { ctx } = makeTestContext({ cwd: repoDir, home: base, driver: createTestDriver() });
    const targetIo = {
      ...io, os: "windows",
      async exec(argv, opts) {
        if (argv[0] === "git" && argv.includes("worktree") && argv.includes("remove")) {
          return { code: 128, stdout: "", stderr: `fatal: failed to delete '${worktree}': Permission denied` };
        }
        if (argv[1] === "-e" && argv[2].includes("still_worktree")) {
          return { code: 0, stdout: JSON.stringify({ status: "error", stage: "probe", code: "EIO", message: "I/O failure" }), stderr: "" };
        }
        return io.exec(argv, opts);
      },
    };
    const error = await expectLaneError(() => finishDestructiveTeardown(ctx, targetIo, {
      worktree, branch, repo: repoDir, host: "local", checked: false, keepBranch: false,
    }));
    expect(error.message).toContain("EIO");
  });

  test("round 2: worktree path containing EBUSY still fails immediately when dirty", async () => {
    const base = await makeTempDir();
    const { repoDir, io } = await createRepoWithCommit(base);
    const branch = "fix-EBUSY";
    const worktree = await createWorktreeFixture(io, repoDir, branch);
    const { ctx } = makeTestContext({ cwd: repoDir, home: base, driver: createTestDriver() });
    let gitRemoveCalls = 0;
    let probeCalls = 0;
    const targetIo = {
      ...io, os: "windows",
      async exec(argv, opts) {
        if (argv[0] === "git" && argv.includes("worktree") && argv.includes("remove")) {
          gitRemoveCalls++;
          return {
            code: 128,
            stdout: "",
            stderr: `fatal: '${worktree}' contains modified or untracked files, use --force to delete it`,
          };
        }
        if (argv[1] === "-e" && argv[2].includes("still_worktree")) {
          probeCalls++;
        }
        return io.exec(argv, opts);
      },
    };
    const error = await expectLaneError(() => finishDestructiveTeardown(ctx, targetIo, {
      worktree, branch, repo: repoDir, host: "local", checked: false, keepBranch: false,
    }));
    expect(error.message).toContain("contains modified or untracked files");
    expect(gitRemoveCalls).toBe(1);
    expect(probeCalls).toBe(0);
  });

  test("round 2: checked rename retry on Windows rejects replaced directory", async () => {
    const base = await makeTempDir();
    const { repoDir, io } = await createRepoWithCommit(base);
    const branch = "topic";
    const worktree = await createWorktreeFixture(io, repoDir, branch);
    const { ctx } = makeTestContext({ cwd: repoDir, home: base, driver: createTestDriver() });
    const schedule = globalThis.setTimeout;
    const timer = spyOn(globalThis, "setTimeout").mockImplementation((fn, ms, ...args) =>
      schedule(fn, Math.min(ms, 1), ...args));
    let renameCalls = 0;
    const targetIo = {
      ...io, os: "windows",
      async exec(argv, opts) {
        if (argv[1] === "-e" && argv[2].includes("fs.renameSync(worktree,") && ++renameCalls === 1) {
          await rename(worktree, join(base, "original"));
          await mkdir(worktree);
          return { code: 0, stdout: JSON.stringify({ status: "error", code: "EBUSY", message: "EBUSY" }), stderr: "" };
        }
        return io.exec(argv, opts);
      },
    };
    try {
      const error = await expectLaneError(() => finishDestructiveTeardown(ctx, targetIo, {
        worktree, branch, repo: repoDir, host: "local", checked: true, keepBranch: false,
      }));
      expect(error.message).toContain("identity changed");
      expect(renameCalls).toBe(2);
      expect(existsSync(worktree)).toBe(true);
    } finally {
      timer.mockRestore();
    }
  });

  test("round 2: remote batched rollback retries transient Windows lock and succeeds", async () => {
    const base = await makeTempDir();
    const projects = join(base, "projects");
    const home = join(base, "home");
    const { repoDir, io } = await createRepoWithCommit(projects);
    const branch = "topic";
    const worktree = await createWorktreeFixture(io, repoDir, branch);
    const shimDir = join(base, "shim-bin");
    const stateFile = join(base, "shim-state.json");
    await mkdir(shimDir, { recursive: true });
    await writeFile(stateFile, JSON.stringify({ removeCalls: 0 }));
    const realGit = (await io.exec(["which", "git"], {})).stdout.trim();
    const shimPath = join(shimDir, "git");
    await writeFile(shimPath, `#!/usr/bin/env node
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const statePath = ${JSON.stringify(stateFile)};
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
if (args.includes("worktree") && args.includes("remove")) {
  state.removeCalls++;
  fs.writeFileSync(statePath, JSON.stringify(state));
  if (state.removeCalls <= 2) {
    process.stderr.write("fatal: failed to delete '" + args[args.length - 1] + "': Permission denied\\n");
    process.exit(128);
  }
}
const res = spawnSync(${JSON.stringify(realGit)}, args, { stdio: "inherit" });
process.exit(res.status ?? 1);
`, { mode: 0o755 });
    const driver = createTestDriver({
      env: cleanEnv({ HOME: home, USERPROFILE: home, PATH: `${shimDir}:${process.env.PATH || ""}` }),
    });
    const config = makeBaseConfig({
      hosts: { remote: { os: "windows", projects, tuios: "remote" } },
    });
    const { ctx } = makeTestContext({ cwd: repoDir, home, config, driver });
    await removeLane(
      ctx,
      { lane: null, host: "remote", worktree, branch },
      { hooks: false, keepBranch: false, checked: true },
    );
    const finalState = JSON.parse(await readFile(stateFile, "utf8"));
    expect(finalState.removeCalls).toBe(3);
    expect(existsSync(worktree)).toBe(false);
    expect(await localBranchExists(io, repoDir, branch)).toBe(false);
  });

  test("round 3: transient probe error after unregistered partial Git removal cleans up empty dir without re-running git worktree remove", async () => {
    const base = await makeTempDir();
    const { repoDir, io } = await createRepoWithCommit(base);
    const branch = "topic";
    const worktree = await createWorktreeFixture(io, repoDir, branch);
    const { ctx } = makeTestContext({ cwd: repoDir, home: base, driver: createTestDriver() });
    const schedule = globalThis.setTimeout;
    const timer = spyOn(globalThis, "setTimeout").mockImplementation((fn, ms, ...args) =>
      schedule(fn, Math.min(ms, 1), ...args));
    let gitRemoveCalls = 0;
    let probeCalls = 0;
    const targetIo = {
      ...io, os: "windows",
      async exec(argv, opts) {
        if (argv[0] === "git" && argv.includes("worktree") && argv.includes("remove")) {
          gitRemoveCalls++;
          if (gitRemoveCalls === 1) {
            for (const entry of await readdir(worktree)) await rm(join(worktree, entry));
            await runGit(io, repoDir, ["worktree", "prune", "--expire=now"]);
            return { code: 255, stdout: "", stderr: `error: failed to delete '${worktree}': Permission denied` };
          }
        }
        if (argv[1] === "-e" && argv[2].includes("still_worktree") && ++probeCalls === 1) {
          return { code: 0, stdout: JSON.stringify({ status: "error", stage: "probe", code: "EBUSY", message: "EBUSY" }), stderr: "" };
        }
        return io.exec(argv, opts);
      },
    };
    try {
      await finishDestructiveTeardown(ctx, targetIo, {
        worktree, branch, repo: repoDir, host: "local", checked: false, keepBranch: false,
      });
      expect(gitRemoveCalls).toBe(1);
      expect(probeCalls).toBe(2);
      expect(existsSync(worktree)).toBe(false);
      expect(await localBranchExists(io, repoDir, branch)).toBe(false);
    } finally {
      timer.mockRestore();
    }
  });

  test("round 3: quoted directory name matching non-transient phrase does not suppress real Permission denied retry", async () => {
    const base = await makeTempDir();
    const { repoDir, io } = await createRepoWithCommit(base);
    const branch = "topic";
    const worktree = join(base, "is not a working tree");
    await worktreeAdd(io, repoDir, { path: worktree, branch, base: "main", createBranch: true });
    const { ctx } = makeTestContext({ cwd: repoDir, home: base, driver: createTestDriver() });
    const schedule = globalThis.setTimeout;
    const timer = spyOn(globalThis, "setTimeout").mockImplementation((fn, ms, ...args) =>
      schedule(fn, Math.min(ms, 1), ...args));
    let gitRemoveCalls = 0;
    const targetIo = {
      ...io, os: "windows",
      async exec(argv, opts) {
        if (argv[0] === "git" && argv.includes("worktree") && argv.includes("remove") && ++gitRemoveCalls === 1) {
          return { code: 128, stdout: "", stderr: `fatal: failed to delete '${worktree}': Permission denied` };
        }
        return io.exec(argv, opts);
      },
    };
    try {
      await finishDestructiveTeardown(ctx, targetIo, {
        worktree, branch, repo: repoDir, host: "local", checked: false, keepBranch: false,
      });
      expect(gitRemoveCalls).toBe(2);
      expect(existsSync(worktree)).toBe(false);
    } finally {
      timer.mockRestore();
    }
  });

  test("round 3: remote batched rollback recovers when worktree remove deletes checkout then hits transient admin dir Permission denied", async () => {
    const base = await makeTempDir();
    const projects = join(base, "projects");
    const home = join(base, "home");
    const { repoDir, io } = await createRepoWithCommit(projects);
    const branch = "topic";
    const worktree = await createWorktreeFixture(io, repoDir, branch);
    const shimDir = join(base, "shim-bin");
    const stateFile = join(base, "shim-state.json");
    await mkdir(shimDir, { recursive: true });
    await writeFile(stateFile, JSON.stringify({ removeCalls: 0, pruneCalls: 0 }));
    const realGit = (await io.exec(["which", "git"], {})).stdout.trim();
    const shimPath = join(shimDir, "git");
    await writeFile(shimPath, `#!/usr/bin/env node
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const statePath = ${JSON.stringify(stateFile)};
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
if (args.includes("worktree") && args.includes("remove")) {
  state.removeCalls++;
  fs.writeFileSync(statePath, JSON.stringify(state));
  fs.rmSync(${JSON.stringify(worktree)}, { recursive: true, force: true });
  process.stderr.write("error: failed to delete '.git/worktrees/topic': Permission denied\\n");
  process.exit(255);
}
if (args.includes("worktree") && args.includes("prune")) {
  state.pruneCalls++;
  fs.writeFileSync(statePath, JSON.stringify(state));
  if (state.pruneCalls === 1) {
    process.stderr.write("error: failed to delete '.git/worktrees/topic': Permission denied\\n");
    process.exit(0);
  }
}
const res = spawnSync(${JSON.stringify(realGit)}, args, { stdio: "inherit" });
process.exit(res.status ?? 1);
`, { mode: 0o755 });
    const driver = createTestDriver({
      env: cleanEnv({ HOME: home, USERPROFILE: home, PATH: `${shimDir}:${process.env.PATH || ""}` }),
    });
    const config = makeBaseConfig({
      hosts: { remote: { os: "windows", projects, tuios: "remote" } },
    });
    const { ctx } = makeTestContext({ cwd: repoDir, home, config, driver });
    await removeLane(
      ctx,
      { lane: null, host: "remote", worktree, branch },
      { hooks: false, keepBranch: false, checked: true },
    );
    const finalState = JSON.parse(await readFile(stateFile, "utf8"));
    expect(finalState.removeCalls).toBe(1);
    expect(finalState.pruneCalls).toBe(2);
    expect(existsSync(worktree)).toBe(false);
    expect(await worktreeList(io, repoDir)).toHaveLength(1);
    expect(await localBranchExists(io, repoDir, branch)).toBe(false);
  });

  test("round 3: remote batched rollback recovers when branch -D hits transient cannot lock ref Permission denied", async () => {
    const base = await makeTempDir();
    const projects = join(base, "projects");
    const home = join(base, "home");
    const { repoDir, io } = await createRepoWithCommit(projects);
    const branch = "topic";
    const worktree = await createWorktreeFixture(io, repoDir, branch);
    const shimDir = join(base, "shim-bin");
    const stateFile = join(base, "shim-state.json");
    await mkdir(shimDir, { recursive: true });
    await writeFile(stateFile, JSON.stringify({ removeCalls: 0, branchCalls: 0 }));
    const realGit = (await io.exec(["which", "git"], {})).stdout.trim();
    const shimPath = join(shimDir, "git");
    await writeFile(shimPath, `#!/usr/bin/env node
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const statePath = ${JSON.stringify(stateFile)};
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
if (args.includes("worktree") && args.includes("remove")) {
  state.removeCalls++;
  fs.writeFileSync(statePath, JSON.stringify(state));
}
if (args.includes("branch") && args.includes("-D")) {
  state.branchCalls++;
  fs.writeFileSync(statePath, JSON.stringify(state));
  if (state.branchCalls === 1) {
    process.stderr.write("error: cannot lock ref 'refs/heads/topic': Permission denied\\n");
    process.exit(1);
  }
}
const res = spawnSync(${JSON.stringify(realGit)}, args, { stdio: "inherit" });
process.exit(res.status ?? 1);
`, { mode: 0o755 });
    const driver = createTestDriver({
      env: cleanEnv({ HOME: home, USERPROFILE: home, PATH: `${shimDir}:${process.env.PATH || ""}` }),
    });
    const config = makeBaseConfig({
      hosts: { remote: { os: "windows", projects, tuios: "remote" } },
    });
    const { ctx } = makeTestContext({ cwd: repoDir, home, config, driver });
    await removeLane(
      ctx,
      { lane: null, host: "remote", worktree, branch },
      { hooks: false, keepBranch: false, checked: true },
    );
    const finalState = JSON.parse(await readFile(stateFile, "utf8"));
    expect(finalState.removeCalls).toBe(1);
    expect(finalState.branchCalls).toBe(2);
    expect(existsSync(worktree)).toBe(false);
    expect(await localBranchExists(io, repoDir, branch)).toBe(false);
  });

  test("converges on half-removed and already-gone lanes (including locked stale admin entry)", async () => {
    const base = await makeTempDir();
    const home = join(base, "home");
    await mkdir(home, { recursive: true });
    const { repoDir, io } = await createRepoWithCommit(base);
    const wtPath = await createWorktreeFixture(io, repoDir, "feat-half");

    await runGit(io, repoDir, ["worktree", "lock", wtPath]);
    await rm(wtPath, { recursive: true, force: true });

    const driver = createTestDriver();
    const lane = makeLaneRecord({
      handle: "feat-half",
      worktree: wtPath,
      branch: "feat-half",
      session: "already-dead-pane",
    });
    const { ctx } = makeTestContext({ cwd: repoDir, home, driver });
    await writePointer(ctx, lane);

    await removeLane(
      ctx,
      { lane, worktree: wtPath, branch: "feat-half", host: "local" },
      { hooks: true, keepBranch: false, checked: true },
    );
    expect(await localBranchExists(io, repoDir, "feat-half")).toBe(false);
    expect((await worktreeList(io, repoDir)).length).toBe(1);
    expect(await listPointers(ctx)).toEqual([]);

    await removeLane(
      ctx,
      { lane, worktree: wtPath, branch: "feat-half", host: "local" },
      { hooks: true, keepBranch: false, checked: true },
    );
  });

  test("removes a broken-admin linked worktree under checked: true", async () => {
    const base = await makeTempDir();
    const home = join(base, "home");
    await mkdir(home, { recursive: true });
    const { repoDir, io } = await createRepoWithCommit(base);
    const wtPath = await createWorktreeFixture(io, repoDir, "feat-broken-admin");
    const adminDir = await gitDir(io, wtPath);

    await rm(adminDir, { recursive: true, force: true });
    expect(existsSync(wtPath)).toBe(true);

    const driver = createTestDriver();
    const lane = makeLaneRecord({
      handle: "feat-broken-admin",
      worktree: wtPath,
      branch: "feat-broken-admin",
      session: null,
      headless: true,
    });
    const { ctx } = makeTestContext({ cwd: repoDir, home, driver });
    await writePointer(ctx, lane);

    await removeLane(
      ctx,
      { lane, worktree: wtPath, branch: "feat-broken-admin", host: "local" },
      { hooks: false, keepBranch: false, checked: true },
    );

    expect(existsSync(wtPath)).toBe(false);
    expect(await localBranchExists(io, repoDir, "feat-broken-admin")).toBe(false);
    expect(await listPointers(ctx)).toEqual([]);
  });

  test("refuses modified files under checked: false and removes them under checked: true", async () => {
    const base = await makeTempDir();
    const home = join(base, "home");
    await mkdir(home, { recursive: true });
    const { repoDir, io } = await createRepoWithCommit(base);

    const driver = createTestDriver();
    const { ctx } = makeTestContext({ cwd: repoDir, home, driver });

    const dirtyWt = await createWorktreeFixture(io, repoDir, "feat-dirty");
    await writeFile(join(dirtyWt, "README.md"), "modified\n", "utf8");
    const dirtyLane = makeLaneRecord({
      handle: "feat-dirty",
      worktree: dirtyWt,
      branch: "feat-dirty",
      session: null,
      headless: true,
    });
    await writePointer(ctx, dirtyLane);

    await expectLaneError(() =>
      removeLane(
        ctx,
        { lane: dirtyLane, worktree: dirtyWt, branch: "feat-dirty", host: "local" },
        { hooks: false, keepBranch: false, checked: false },
      ),
    );
    expect(existsSync(dirtyWt)).toBe(true);
    expect(await localBranchExists(io, repoDir, "feat-dirty")).toBe(true);
    expect((await listPointers(ctx)).length).toBe(1);

    await removeLane(
      ctx,
      { lane: dirtyLane, worktree: dirtyWt, branch: "feat-dirty", host: "local" },
      { hooks: false, keepBranch: false, checked: true },
    );
    expect(existsSync(dirtyWt)).toBe(false);
    expect(await localBranchExists(io, repoDir, "feat-dirty")).toBe(false);
    expect(await listPointers(ctx)).toEqual([]);
  });

  test("refuses locked linked worktree under checked: false and unlocks/removes under checked: true", async () => {
    const base = await makeTempDir();
    const home = join(base, "home");
    await mkdir(home, { recursive: true });
    const { repoDir, io } = await createRepoWithCommit(base);

    const driver = createTestDriver();
    const { ctx } = makeTestContext({ cwd: repoDir, home, driver });

    const lockedWt = await createWorktreeFixture(io, repoDir, "feat-locked");
    await runGit(io, repoDir, ["worktree", "lock", lockedWt]);
    const lockedLane = makeLaneRecord({
      handle: "feat-locked",
      worktree: lockedWt,
      branch: "feat-locked",
      session: null,
      headless: true,
    });
    await writePointer(ctx, lockedLane);

    await expectLaneError(() =>
      removeLane(
        ctx,
        { lane: lockedLane, worktree: lockedWt, branch: "feat-locked", host: "local" },
        { hooks: false, keepBranch: false, checked: false },
      ),
    );
    expect(existsSync(lockedWt)).toBe(true);
    expect(await localBranchExists(io, repoDir, "feat-locked")).toBe(true);

    await removeLane(
      ctx,
      { lane: lockedLane, worktree: lockedWt, branch: "feat-locked", host: "local" },
      { hooks: false, keepBranch: false, checked: true },
    );
    expect(existsSync(lockedWt)).toBe(false);
    expect(await localBranchExists(io, repoDir, "feat-locked")).toBe(false);
  });

  test("removes worktree holding ignored build directories under checked: true without calling git worktree remove", async () => {
    const base = await makeTempDir();
    const home = join(base, "home");
    await mkdir(home, { recursive: true });
    const { repoDir, io } = await createRepoWithCommit(base);

    await writeFile(join(repoDir, ".gitignore"), "build/\n", "utf8");
    await runGit(io, repoDir, ["add", ".gitignore"]);
    await runGit(io, repoDir, ["commit", "-m", "add gitignore"]);

    /** @type {string[][]} */
    const gitCalls = [];
    const driver = createTestDriver();
    const baseCtx = makeTestContext({ cwd: repoDir, home, driver });
    const spyLocal = {
      ...baseCtx.ctx.local,
      async exec(argv, opts) {
        if (argv[0] === "git") gitCalls.push([...argv]);
        return baseCtx.ctx.local.exec(argv, opts);
      },
    };
    const { ctx } = makeTestContext({ cwd: repoDir, home, driver, local: spyLocal });

    const ignoredWt = await createWorktreeFixture(io, repoDir, "feat-ignored");
    await mkdir(join(ignoredWt, "build", "nested"), { recursive: true });
    await writeFile(join(ignoredWt, "build", "nested", "artifact.o"), "bin", "utf8");

    await removeLane(
      ctx,
      { lane: null, worktree: ignoredWt, branch: "feat-ignored", host: "local" },
      { hooks: false, keepBranch: false, checked: true },
    );
    expect(existsSync(ignoredWt)).toBe(false);
    expect(await localBranchExists(io, repoDir, "feat-ignored")).toBe(false);
    expect(gitCalls.some((argv) => argv.includes("worktree") && argv.includes("remove"))).toBe(false);
  });

  test("removes a worktree with no Lane record (target.lane === null) while still running hooks and forgetTrust", async () => {
    const base = await makeTempDir();
    const home = join(base, "home");
    await mkdir(home, { recursive: true });
    const { repoDir, io } = await createRepoWithCommit(base);
    const wtPath = await createWorktreeFixture(io, repoDir, "plain-wt");

    await preapprove(io, { kind: "agy", repo: repoDir, worktree: wtPath, env: cleanEnv({ HOME: home }) });
    const hookFile = join(base, "plain-hook.txt");

    const driver = createTestDriver();
    const config = makeBaseConfig({
      hooks: { pre_remove: [`printf '%s' "$LANE_HANDLE" > '${hookFile}'`] },
    });
    const { ctx } = makeTestContext({ cwd: repoDir, home, driver, config });

    await removeLane(
      ctx,
      { lane: null, worktree: wtPath, branch: "plain-wt", host: "local" },
      { hooks: true, keepBranch: false, checked: true },
    );

    expect(await readFile(hookFile, "utf8")).toBe("plain-wt");
    expect(await readFile(join(home, ".gemini", "antigravity-cli", "settings.json"), "utf8")).not.toContain(wtPath);
    expect(existsSync(wtPath)).toBe(false);
    expect(await localBranchExists(io, repoDir, "plain-wt")).toBe(false);
  });

  test("refuses main worktree, symlinks (with or without trailing slash), regular files, and plain directories", async () => {
    const base = await makeTempDir();
    const home = join(base, "home");
    await mkdir(home, { recursive: true });
    const { repoDir, io } = await createRepoWithCommit(base);
    const wtPath = await createWorktreeFixture(io, repoDir, "real-wt");
    const linkWt = join(base, "link-wt");
    await symlink(wtPath, linkWt);
    const regularFile = join(base, "regular.txt");
    await writeFile(regularFile, "data", "utf8");
    const plainDir = join(base, "plain-dir");
    await mkdir(plainDir, { recursive: true });

    const driver = createTestDriver();
    const { ctx } = makeTestContext({ cwd: repoDir, home, driver });

    const mainErr = await expectLaneError(() =>
      removeLane(
        ctx,
        { lane: null, worktree: repoDir, branch: "main", host: "local" },
        { hooks: false, keepBranch: true, checked: true },
      ),
    );
    expect(mainErr.message).toBe(`Refusing to clean up the main worktree at '${repoDir}'`);
    expect(existsSync(repoDir)).toBe(true);

    await expectLaneError(() =>
      removeLane(
        ctx,
        { lane: null, worktree: linkWt, branch: null, host: "local" },
        { hooks: false, keepBranch: true, checked: true },
      ),
    );
    await expectLaneError(() =>
      removeLane(
        ctx,
        { lane: null, worktree: `${linkWt}/`, branch: null, host: "local" },
        { hooks: false, keepBranch: true, checked: true },
      ),
    );
    expect(existsSync(wtPath)).toBe(true);

    await expectLaneError(() =>
      removeLane(
        ctx,
        { lane: null, worktree: regularFile, branch: null, host: "local" },
        { hooks: false, keepBranch: true, checked: true },
      ),
    );
    expect(existsSync(regularFile)).toBe(true);

    await expectLaneError(() =>
      removeLane(
        ctx,
        { lane: null, worktree: plainDir, branch: null, host: "local" },
        { hooks: false, keepBranch: true, checked: true },
      ),
    );
    expect(existsSync(plainDir)).toBe(true);
  });

  test("honors hooks: false, failing pre_remove abort, and keepBranch: true", async () => {
    const base = await makeTempDir();
    const home = join(base, "home");
    await mkdir(home, { recursive: true });
    const { repoDir, io } = await createRepoWithCommit(base);
    const driver = createTestDriver();

    const failWt = await createWorktreeFixture(io, repoDir, "feat-fail-hook");
    await preapprove(io, { kind: "agy", repo: repoDir, worktree: failWt, env: cleanEnv({ HOME: home }) });
    const failLane = makeLaneRecord({
      handle: "feat-fail-hook",
      worktree: failWt,
      branch: "feat-fail-hook",
      session: null,
      headless: true,
    });
    const failCfg = makeBaseConfig({
      hooks: { pre_remove: ["echo hook-failed >&2; exit 1"] },
    });
    const { ctx: failCtx } = makeTestContext({ cwd: repoDir, home, driver, config: failCfg });
    await writePointer(failCtx, failLane);

    await expectLaneError(() =>
      removeLane(
        failCtx,
        { lane: failLane, worktree: failWt, branch: "feat-fail-hook", host: "local" },
        { hooks: true, keepBranch: false, checked: true },
      ),
    );
    expect(existsSync(failWt)).toBe(true);
    expect(await localBranchExists(io, repoDir, "feat-fail-hook")).toBe(true);
    expect((await listPointers(failCtx)).length).toBe(1);
    expect(await readFile(join(home, ".gemini", "antigravity-cli", "settings.json"), "utf8")).toContain(failWt);

    await removeLane(
      failCtx,
      { lane: failLane, worktree: failWt, branch: "feat-fail-hook", host: "local" },
      { hooks: false, keepBranch: true, checked: true },
    );
    expect(existsSync(failWt)).toBe(false);
    expect(await localBranchExists(io, repoDir, "feat-fail-hook")).toBe(true);
    expect(await listPointers(failCtx)).toEqual([]);
  });

  test("unchecked removal uses branch -d (refusing unmerged) and squashMerged: true uses -D", async () => {
    const base = await makeTempDir();
    const home = join(base, "home");
    await mkdir(home, { recursive: true });
    const { repoDir, io } = await createRepoWithCommit(base);
    const driver = createTestDriver();
    const { ctx } = makeTestContext({ cwd: repoDir, home, driver });

    const unmergedWt = await createWorktreeFixture(io, repoDir, "feat-unmerged");
    await writeFile(join(unmergedWt, "unmerged.txt"), "data\n", "utf8");
    await runGit(io, unmergedWt, ["add", "unmerged.txt"]);
    await runGit(io, unmergedWt, ["commit", "-m", "unmerged commit"]);

    await expectLaneError(() =>
      removeLane(
        ctx,
        { lane: null, worktree: unmergedWt, branch: "feat-unmerged", host: "local" },
        { hooks: false, keepBranch: false, checked: false },
      ),
    );
    expect(existsSync(unmergedWt)).toBe(false);
    expect(await localBranchExists(io, repoDir, "feat-unmerged")).toBe(true);

    const squashWt = await createWorktreeFixture(io, repoDir, "feat-squash");
    await writeFile(join(squashWt, "squash.txt"), "data\n", "utf8");
    await runGit(io, squashWt, ["add", "squash.txt"]);
    await runGit(io, squashWt, ["commit", "-m", "squash commit"]);

    await removeLane(
      ctx,
      { lane: null, worktree: squashWt, branch: "feat-squash", host: "local" },
      { hooks: false, keepBranch: false, checked: false, squashMerged: true },
    );
    expect(existsSync(squashWt)).toBe(false);
    expect(await localBranchExists(io, repoDir, "feat-squash")).toBe(false);
  });
});

describe("removeLane: remote lanes", () => {
  test.each([false, true])("failed remote add rolls back in bounded exec calls (trusted worktree: %s)", async (trusted) => {
    const base = await makeTempDir();
    const home = join(base, "home");
    const projects = join(base, "projects & check's");
    const { repoDir, io } = await createRepoWithCommit(projects);
    const branch = "topic";
    const worktree = await createWorktreeFixture(io, repoDir, branch);
    const driver = createTestDriver({ env: cleanEnv({ HOME: home, USERPROFILE: home }) });
    const config = makeBaseConfig({
      hosts: { remote: { os: io.os, projects, tuios: "remote" } },
    });
    const { ctx } = makeTestContext({ cwd: repoDir, home, config, driver });
    const trustPath = join(home, ".config", "muse", "trust.json");
    if (trusted) {
      await mkdir(dirname(trustPath), { recursive: true });
      await writeFile(trustPath, JSON.stringify({ projects: { [worktree]: {}, [repoDir]: {} } }));
    }

    const exec = driver.exec.bind(driver);
    let trips = 0;
    const commandLengths = [];
    driver.exec = (host, argv, opts) => {
      expect(host).toBe("remote");
      trips++;
      commandLengths.push(buildExecLine("windows", argv, opts?.env).length);
      return exec(host, argv, opts);
    };
    await removeLane(
      ctx,
      { lane: null, host: "remote", worktree, branch },
      { hooks: false, keepBranch: false, checked: true },
    );

    expect(existsSync(worktree)).toBe(false);
    expect(await localBranchExists(io, repoDir, branch)).toBe(false);
    expect(await worktreeList(io, repoDir)).toHaveLength(1);
    if (trusted) {
      expect(JSON.parse(await readFile(trustPath, "utf8")).projects).toEqual({ [repoDir]: {} });
    } else {
      expect(existsSync(trustPath)).toBe(false);
    }
    expect(trips).toBeLessThanOrEqual(trusted ? 10 : 6);
    expect(Math.max(...commandLengths)).toBeLessThan(8191);
  });

  test("failed remote add preserves a linked worktree outside the Windows host's projects directory", async () => {
    const base = await makeTempDir();
    const projects = join(base, "projects");
    const home = join(base, "home");
    const { repoDir, io } = await createRepoWithCommit(projects);
    const branch = "topic";
    const outside = join(base, "projects-other");
    const worktree = join(outside, branch);
    await worktreeAdd(io, repoDir, { path: worktree, branch, base: "main", createBranch: true });
    const linked = join(projects, "linked");
    await symlink(outside, linked, "junction");
    const logical = join(linked, branch);
    const trustPath = join(home, ".config", "muse", "trust.json");
    await mkdir(dirname(trustPath), { recursive: true });
    const trust = JSON.stringify({ projects: { [logical]: {}, [worktree]: {} } });
    await writeFile(trustPath, trust);
    const config = makeBaseConfig({
      hosts: { remote: { os: "windows", projects, tuios: "remote" } },
    });
    const driver = createTestDriver({ env: cleanEnv({ HOME: home, USERPROFILE: home }) });
    const { ctx } = makeTestContext({ cwd: repoDir, home, config, driver });

    for (const target of [logical, worktree]) {
      await expectLaneError(() => removeLane(
        ctx,
        { lane: null, host: "remote", worktree: target, branch },
        { hooks: false, keepBranch: false, checked: true },
      ));
    }
    expect(existsSync(worktree)).toBe(true);
    expect(await localBranchExists(io, repoDir, branch)).toBe(true);
    expect(await worktreeList(io, repoDir)).toHaveLength(2);
    expect(await readFile(trustPath, "utf8")).toBe(trust);
  });

  async function setupRemoteFixture(base) {
    const home = join(base, "home");
    const remoteProjects = join(base, "remote-projects");
    const originDir = join(base, "origin.git");
    const localRepo = join(base, "local-repo");
    await mkdir(home, { recursive: true });
    await mkdir(remoteProjects, { recursive: true });
    await mkdir(originDir, { recursive: true });

    const bootstrapIo = defaultContext({ cwd: base, env: cleanEnv() }).local;
    await runGit(bootstrapIo, originDir, ["init", "--bare", "-b", "main"]);
    await mkdir(localRepo, { recursive: true });
    await runGit(bootstrapIo, localRepo, ["init", "-b", "main"]);
    await runGit(bootstrapIo, localRepo, ["remote", "add", "origin", originDir]);
    await writeFile(join(localRepo, "README.md"), "root\n", "utf8");
    await runGit(bootstrapIo, localRepo, ["add", "README.md"]);
    await runGit(bootstrapIo, localRepo, ["commit", "-m", "init"]);
    await runGit(bootstrapIo, localRepo, ["push", "-u", "origin", "main"]);

    const hostConfig = { os: "linux", projects: remoteProjects, rex: "remote-box" };
    const hostRepo = clonePath(hostConfig, "owner/demo");
    await runGit(bootstrapIo, base, ["clone", originDir, hostRepo]);

    return {
      home,
      originDir: realpathSync(originDir),
      localRepo: realpathSync(localRepo),
      hostRepo: realpathSync(hostRepo),
      hostConfig,
      bootstrapIo,
    };
  }

  test("keepBranch brings new branch home and drops temporary origin branch", async () => {
    const base = await makeTempDir();
    const { home, originDir, localRepo, hostRepo, hostConfig, bootstrapIo } =
      await setupRemoteFixture(base);

    const driver = createTestDriver();
    const config = makeBaseConfig({ hosts: { box: hostConfig } });
    const hostIo = makeHostIoFromDriver(driver, "remote-box", "linux");

    const { ctx } = makeTestContext({
      cwd: localRepo,
      home,
      driver,
      config,
      hostName: async (host) => (host === "local" ? null : "remote-box"),
      ioFor: async (host) => (host === "local" ? ctx.local : hostIo),
    });

    const wtNew = await createWorktreeFixture(hostIo, hostRepo, "rem-new", "feat/rem-new");
    await writeFile(join(wtNew, "work.txt"), "remote work\n", "utf8");
    await runGit(hostIo, wtNew, ["add", "work.txt"]);
    await runGit(hostIo, wtNew, ["commit", "-m", "remote commit"]);
    const remoteHead = await runGit(hostIo, wtNew, ["rev-parse", "HEAD"]);

    const sessNew = await driver.open("remote-box", {
      name: "wx-rem-new",
      cwd: wtNew,
      windows: [{ panes: [{ name: "agent", agent: true }] }],
      mode: "window",
      focus: false,
    });
    const laneNew = makeLaneRecord({
      handle: "rem-new",
      project: "owner/demo",
      host: "box",
      worktree: wtNew,
      branch: "feat/rem-new",
      session: sessNew,
    });
    await writeLane(hostIo, laneNew);
    await writePointer(ctx, laneNew);

    await removeLane(
      ctx,
      { lane: laneNew, worktree: wtNew, branch: "feat/rem-new", host: "box" },
      { hooks: false, keepBranch: true, checked: true },
    );

    expect(await driver.alive(sessNew)).toBe(false);
    expect(existsSync(wtNew)).toBe(false);
    expect(await localBranchExists(hostIo, hostRepo, "feat/rem-new")).toBe(false);
    expect(await localBranchExists(bootstrapIo, localRepo, "feat/rem-new")).toBe(true);
    expect(await runGit(bootstrapIo, localRepo, ["rev-parse", "refs/heads/feat/rem-new"])).toBe(remoteHead);
    const originHeadsNew = await runGit(bootstrapIo, originDir, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]);
    expect(originHeadsNew.split("\n")).not.toContain("feat/rem-new");
    expect(await listPointers(ctx)).toEqual([]);
  });

  test("keepBranch keeps pre-existing origin branch and cleans host", async () => {
    const base = await makeTempDir();
    const { home, originDir, localRepo, hostRepo, hostConfig, bootstrapIo } =
      await setupRemoteFixture(base);

    const driver = createTestDriver();
    const config = makeBaseConfig({ hosts: { box: hostConfig } });
    const hostIo = makeHostIoFromDriver(driver, "remote-box", "linux");

    const { ctx } = makeTestContext({
      cwd: localRepo,
      home,
      driver,
      config,
      hostName: async (host) => (host === "local" ? null : "remote-box"),
      ioFor: async (host) => (host === "local" ? ctx.local : hostIo),
    });

    const wtExist = await createWorktreeFixture(hostIo, hostRepo, "rem-exist", "feat/rem-exist");
    await writeFile(join(wtExist, "exist.txt"), "v1\n", "utf8");
    await runGit(hostIo, wtExist, ["add", "exist.txt"]);
    await runGit(hostIo, wtExist, ["commit", "-m", "v1"]);
    await runGit(hostIo, wtExist, ["push", "origin", "refs/heads/feat/rem-exist"]);
    await writeFile(join(wtExist, "exist.txt"), "v2\n", "utf8");
    await runGit(hostIo, wtExist, ["add", "exist.txt"]);
    await runGit(hostIo, wtExist, ["commit", "-m", "v2"]);

    const laneExist = makeLaneRecord({
      handle: "rem-exist",
      project: "owner/demo",
      host: "box",
      worktree: wtExist,
      branch: "feat/rem-exist",
      session: null,
      headless: true,
    });
    await writePointer(ctx, laneExist);

    await removeLane(
      ctx,
      { lane: laneExist, worktree: wtExist, branch: "feat/rem-exist", host: "box" },
      { hooks: false, keepBranch: true, checked: true },
    );

    expect(existsSync(wtExist)).toBe(false);
    expect(await localBranchExists(hostIo, hostRepo, "feat/rem-exist")).toBe(false);
    expect(await localBranchExists(bootstrapIo, localRepo, "feat/rem-exist")).toBe(true);
    const originHeadsExist = await runGit(bootstrapIo, originDir, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]);
    expect(originHeadsExist.split("\n")).toContain("feat/rem-exist");
  });

  test("keepBranch refuses diverged local branch without removing anything on host or locally", async () => {
    const base = await makeTempDir();
    const { home, localRepo, hostRepo, hostConfig, bootstrapIo } =
      await setupRemoteFixture(base);

    const driver = createTestDriver();
    const config = makeBaseConfig({ hosts: { box: hostConfig } });
    const hostIo = makeHostIoFromDriver(driver, "remote-box", "linux");

    const { ctx } = makeTestContext({
      cwd: localRepo,
      home,
      driver,
      config,
      hostName: async (host) => (host === "local" ? null : "remote-box"),
      ioFor: async (host) => (host === "local" ? ctx.local : hostIo),
    });

    const wtDiv = await createWorktreeFixture(hostIo, hostRepo, "rem-div", "feat/rem-div");
    await writeFile(join(wtDiv, "div.txt"), "remote side\n", "utf8");
    await runGit(hostIo, wtDiv, ["add", "div.txt"]);
    await runGit(hostIo, wtDiv, ["commit", "-m", "remote div"]);

    await runGit(bootstrapIo, localRepo, ["checkout", "-b", "feat/rem-div"]);
    await writeFile(join(localRepo, "local-div.txt"), "local side\n", "utf8");
    await runGit(bootstrapIo, localRepo, ["add", "local-div.txt"]);
    await runGit(bootstrapIo, localRepo, ["commit", "-m", "local div"]);
    await runGit(bootstrapIo, localRepo, ["checkout", "main"]);

    const sessDiv = await driver.open("remote-box", {
      name: "wx-rem-div",
      cwd: wtDiv,
      windows: [{ panes: [{ name: "agent", agent: true }] }],
      mode: "window",
      focus: false,
    });
    const laneDiv = makeLaneRecord({
      handle: "rem-div",
      project: "owner/demo",
      host: "box",
      worktree: wtDiv,
      branch: "feat/rem-div",
      session: sessDiv,
    });
    await writePointer(ctx, laneDiv);

    await expectLaneError(() =>
      removeLane(
        ctx,
        { lane: laneDiv, worktree: wtDiv, branch: "feat/rem-div", host: "box" },
        { hooks: false, keepBranch: true, checked: true },
      ),
    );
    expect(await driver.alive(sessDiv)).toBe(true);
    expect(existsSync(wtDiv)).toBe(true);
    expect(await localBranchExists(hostIo, hostRepo, "feat/rem-div")).toBe(true);
    expect((await listPointers(ctx)).length).toBe(1);
  });

  test("homecoming.stage merged and pulled skip bringHome and clean up host resources and pointer", async () => {
    const base = await makeTempDir();
    const { home, localRepo, hostRepo, hostConfig } = await setupRemoteFixture(base);
    const driver = createTestDriver();
    const config = makeBaseConfig({ hosts: { box: hostConfig } });
    const hostIo = makeHostIoFromDriver(driver, "remote-box", "linux");
    const { ctx } = makeTestContext({
      cwd: localRepo,
      home,
      driver,
      config,
      hostName: async (host) => (host === "local" ? null : "remote-box"),
      ioFor: async (host) => (host === "local" ? ctx.local : hostIo),
    });

    for (const stage of /** @type {const} */ (["merged", "pulled"])) {
      const handle = `rem-${stage}`;
      const wt = await createWorktreeFixture(hostIo, hostRepo, handle, handle);
      await writeFile(join(wt, "dirty.txt"), "uncommitted\n", "utf8");
      const sess = await driver.open("remote-box", {
        name: `wx-${handle}`,
        cwd: wt,
        windows: [{ panes: [{ name: "agent", agent: true }] }],
        mode: "window",
        focus: false,
      });
      const lane = makeLaneRecord({
        handle,
        project: "owner/demo",
        host: "box",
        worktree: wt,
        branch: handle,
        session: sess,
        homecoming: {
          stage,
          head: "abc123",
          local: localRepo,
          createdBranch: false,
          createdOnOrigin: false,
        },
      });
      await writePointer(ctx, lane);

      await removeLane(
        ctx,
        { lane, worktree: wt, branch: handle, host: "box" },
        { hooks: false, keepBranch: true, checked: true },
      );

      expect(await driver.alive(sess)).toBe(false);
      expect(existsSync(wt)).toBe(false);
      expect(await localBranchExists(hostIo, hostRepo, handle)).toBe(false);
      expect(await listPointers(ctx)).toEqual([]);
    }
  });

  test("remote keepBranch with already-missing host worktree leaves host branch alone", async () => {
    const base = await makeTempDir();
    const { home, localRepo, hostRepo, hostConfig } = await setupRemoteFixture(base);
    const driver = createTestDriver();
    const config = makeBaseConfig({ hosts: { box: hostConfig } });
    const hostIo = makeHostIoFromDriver(driver, "remote-box", "linux");
    const { ctx } = makeTestContext({
      cwd: localRepo,
      home,
      driver,
      config,
      hostName: async (host) => (host === "local" ? null : "remote-box"),
      ioFor: async (host) => (host === "local" ? ctx.local : hostIo),
    });

    const wt = await createWorktreeFixture(hostIo, hostRepo, "rem-missing-wt", "rem-missing-wt");
    await rm(wt, { recursive: true, force: true });

    const lane = makeLaneRecord({
      handle: "rem-missing-wt",
      project: "owner/demo",
      host: "box",
      worktree: wt,
      branch: "rem-missing-wt",
      session: null,
      headless: true,
    });
    await writePointer(ctx, lane);

    await removeLane(
      ctx,
      { lane, worktree: wt, branch: "rem-missing-wt", host: "box" },
      { hooks: false, keepBranch: true, checked: true },
    );

    expect(await localBranchExists(hostIo, hostRepo, "rem-missing-wt")).toBe(true);
    expect(await listPointers(ctx)).toEqual([]);
  });

  test("unreachable and unconfigured remote host refuse without --force and forget pointer with forget: true", async () => {
    const base = await makeTempDir();
    const home = join(base, "home");
    await mkdir(home, { recursive: true });

    let ioForCalled = false;
    const driver = createTestDriver({ unreachableHosts: ["offline-box"] });
    const config = makeBaseConfig({
      hosts: {
        box: { os: "linux", projects: "/remote/projects", rex: "offline-box" },
      },
    });
    const { ctx, streams } = makeTestContext({
      cwd: base,
      home,
      driver,
      config,
      hostName: async (host) => {
        if (host === "box") return "offline-box";
        throw new LaneError("error", `unknown host "${host}"`);
      },
      ioFor: async () => {
        ioForCalled = true;
        throw new Error("should not contact unreachable host");
      },
    });

    const unreachableLane = makeLaneRecord({
      handle: "offline-lane",
      project: "owner/demo",
      host: "box",
      worktree: "/remote/projects/demo__worktrees/offline-lane",
      branch: "offline-lane",
    });
    await writePointer(ctx, unreachableLane);

    const reachErr = await expectLaneError(() =>
      removeLane(
        ctx,
        { lane: unreachableLane, worktree: unreachableLane.worktree, branch: "offline-lane", host: "box" },
        { hooks: false, keepBranch: false, checked: true, forget: false },
      ),
    );
    expect(reachErr.message).toBe(
      "Cannot reach 'box' to remove 'offline-lane'; nothing was removed (pass --force to forget it locally)",
    );
    expect(ioForCalled).toBe(false);
    expect((await listPointers(ctx))[0].forgotten).toBeUndefined();

    await removeLane(
      ctx,
      { lane: unreachableLane, worktree: unreachableLane.worktree, branch: "offline-lane", host: "box" },
      { hooks: false, keepBranch: false, checked: true, forget: true },
    );
    expect(ioForCalled).toBe(false);
    const pointers = await listPointers(ctx);
    expect(pointers.length).toBe(1);
    expect(pointers[0].forgotten).toBe(true);
    expect(streams.err()).toContain("lane: forgot remote workspace 'offline-lane' without contacting 'box'");
    expect(streams.err()).toContain("lane remote gc box");

    const uncfgLane = makeLaneRecord({
      handle: "ghost-lane",
      project: "owner/demo",
      host: "missing-host",
      worktree: "/remote/projects/demo__worktrees/ghost-lane",
      branch: "ghost-lane",
    });
    const uncfgErr = await expectLaneError(() =>
      removeLane(
        ctx,
        { lane: uncfgLane, worktree: uncfgLane.worktree, branch: "ghost-lane", host: "missing-host" },
        { hooks: false, keepBranch: false, checked: true, forget: false },
      ),
    );
    expect(uncfgErr.message).toContain("Cannot remove 'ghost-lane'; pass --force to forget it locally");
  });

  test("untracked remote worktree honors explicit mux override and falls back across configured multiplexers", async () => {
    const base = await makeTempDir();
    const home = join(base, "home");
    const remoteProjects = join(base, "remote-projects");
    await mkdir(home, { recursive: true });
    await mkdir(remoteProjects, { recursive: true });

    const remoteRepo = join(remoteProjects, "demo");
    await mkdir(remoteRepo, { recursive: true });
    const bootstrapIo = defaultContext({ cwd: base, home }).local;
    await runGit(bootstrapIo, remoteRepo, ["init", "-b", "main"]);
    await runGit(bootstrapIo, remoteRepo, ["config", "user.email", "test@example.com"]);
    await runGit(bootstrapIo, remoteRepo, ["config", "user.name", "Test"]);
    await writeFile(join(remoteRepo, "README.md"), "hello\n", "utf8");
    await runGit(bootstrapIo, remoteRepo, ["add", "."]);
    await runGit(bootstrapIo, remoteRepo, ["commit", "-m", "init"]);

    await runGit(bootstrapIo, remoteRepo, ["clone", "--bare", ".", join(base, "origin.git")]);
    await runGit(bootstrapIo, remoteRepo, ["remote", "add", "origin", join(base, "origin.git")]);

    const rexDriver = createTestDriver({ id: "rex", unreachableHosts: ["box-rex"] });
    const tuiosDriver = createTestDriver({ id: "tuios" });
    const tuiosIo = makeHostIoFromDriver(tuiosDriver, "box-tuios", "linux");

    const config = makeBaseConfig({
      hosts: {
        box: { os: "linux", projects: remoteProjects, rex: "box-rex", tuios: "box-tuios" },
      },
    });

    const driverCalls = [];
    const ioCalls = [];
    const { ctx } = makeTestContext({
      cwd: base,
      home,
      config,
      driverFor: async (mux) => {
        driverCalls.push(mux);
        if (mux === "rex") return rexDriver;
        if (mux === "tuios") return tuiosDriver;
        throw new LaneError("error", `unexpected mux "${mux}"`);
      },
      hostName: async (host, mux) => {
        if (host !== "box") throw new LaneError("error", `unknown host "${host}"`);
        if (mux === "rex") return "box-rex";
        if (mux === "tuios") return "box-tuios";
        throw new LaneError("error", `host "${host}" has no "${mux}" name configured`);
      },
      ioFor: async (host, mux) => {
        ioCalls.push(`${host}:${mux}`);
        if (host === "box" && mux === "tuios") return tuiosIo;
        throw new LaneError("error", `unexpected ioFor ${host}:${mux}`);
      },
    });

    const wtOpts = await createWorktreeFixture(tuiosIo, remoteRepo, "untracked-opts", "feat/untracked-opts");
    await removeLane(
      ctx,
      { lane: null, worktree: wtOpts, branch: "feat/untracked-opts", host: "box" },
      { hooks: false, keepBranch: false, checked: false, mux: "tuios" },
    );
    expect(existsSync(wtOpts)).toBe(false);
    expect(driverCalls).toEqual(["tuios"]);
    expect(ioCalls).toEqual(["box:tuios"]);

    driverCalls.length = 0;
    ioCalls.length = 0;
    const wtTarget = await createWorktreeFixture(tuiosIo, remoteRepo, "untracked-target", "feat/untracked-target");
    await removeLane(
      ctx,
      { lane: null, worktree: wtTarget, branch: "feat/untracked-target", host: "box", mux: "tuios" },
      { hooks: false, keepBranch: false, checked: false },
    );
    expect(existsSync(wtTarget)).toBe(false);
    expect(driverCalls).toEqual(["tuios"]);
    expect(ioCalls).toEqual(["box:tuios"]);

    driverCalls.length = 0;
    ioCalls.length = 0;
    const wtExplicitUnreachable = await createWorktreeFixture(
      tuiosIo,
      remoteRepo,
      "untracked-explicit-rex",
      "feat/untracked-explicit-rex",
    );
    const explicitErr = await expectLaneError(() =>
      removeLane(
        ctx,
        { lane: null, worktree: wtExplicitUnreachable, branch: "feat/untracked-explicit-rex", host: "box" },
        { hooks: false, keepBranch: false, checked: false, mux: "rex" },
      ),
    );
    expect(explicitErr.message).toBe(
      "Cannot reach 'box' to remove 'untracked-explicit-rex'; nothing was removed (pass --force to forget it locally)",
    );
    expect(existsSync(wtExplicitUnreachable)).toBe(true);
    expect(driverCalls).toEqual(["rex"]);
    expect(ioCalls).toEqual([]);

    driverCalls.length = 0;
    ioCalls.length = 0;
    await removeLane(
      ctx,
      { lane: null, worktree: wtExplicitUnreachable, branch: "feat/untracked-explicit-rex", host: "box" },
      { hooks: false, keepBranch: false, checked: false },
    );
    expect(existsSync(wtExplicitUnreachable)).toBe(false);
    expect(driverCalls).toEqual(["rex", "tuios"]);
    expect(ioCalls).toEqual(["box:tuios"]);
  });

  test("untracked remote worktree refuses when all configured multiplexers are unreachable, and tracked lane stays pinned to lane.mux", async () => {
    const base = await makeTempDir();
    const home = join(base, "home");
    await mkdir(home, { recursive: true });

    const rexDriver = createTestDriver({ id: "rex", unreachableHosts: ["box-rex"] });
    const tuiosUnreachable = createTestDriver({ id: "tuios", unreachableHosts: ["box-tuios"] });
    const tuiosReachable = createTestDriver({ id: "tuios" });
    const config = makeBaseConfig({
      hosts: {
        box: { os: "linux", projects: "/remote/projects", rex: "box-rex", tuios: "box-tuios" },
      },
    });

    let ioForCalled = false;
    const { ctx: allDownCtx } = makeTestContext({
      cwd: base,
      home,
      config,
      driverFor: async (mux) => (mux === "rex" ? rexDriver : tuiosUnreachable),
      hostName: async (host, mux) => {
        if (mux === "rex") return "box-rex";
        if (mux === "tuios") return "box-tuios";
        throw new LaneError("error", `host "${host}" has no "${mux}" name configured`);
      },
      ioFor: async () => {
        ioForCalled = true;
        throw new Error("should not call ioFor when all muxes are unreachable");
      },
    });

    const allDownErr = await expectLaneError(() =>
      removeLane(
        allDownCtx,
        { lane: null, worktree: "/remote/projects/demo__worktrees/stale-wt", branch: "stale-wt", host: "box" },
        { hooks: false, keepBranch: false, checked: false },
      ),
    );
    expect(allDownErr.message).toBe(
      "Cannot reach 'box' to remove 'stale-wt'; nothing was removed (pass --force to forget it locally)",
    );
    expect(ioForCalled).toBe(false);

    const trackedDriverCalls = [];
    const { ctx: trackedCtx } = makeTestContext({
      cwd: base,
      home,
      config,
      driverFor: async (mux) => {
        trackedDriverCalls.push(mux);
        return mux === "rex" ? rexDriver : tuiosReachable;
      },
      hostName: async (host, mux) => (mux === "rex" ? "box-rex" : "box-tuios"),
      ioFor: async () => {
        ioForCalled = true;
        throw new Error("should not call ioFor when tracked lane.mux is unreachable");
      },
    });

    const trackedLane = makeLaneRecord({
      handle: "tracked-rex",
      project: "owner/demo",
      host: "box",
      mux: "rex",
      worktree: "/remote/projects/demo__worktrees/tracked-rex",
      branch: "tracked-rex",
    });

    const trackedErr = await expectLaneError(() =>
      removeLane(
        trackedCtx,
        { lane: trackedLane, worktree: trackedLane.worktree, branch: "tracked-rex", host: "box" },
        { hooks: false, keepBranch: false, checked: true, mux: "tuios" },
      ),
    );
    expect(trackedErr.message).toBe(
      "Cannot reach 'box' to remove 'tracked-rex'; nothing was removed (pass --force to forget it locally)",
    );
    expect(trackedDriverCalls).toEqual(["rex"]);
    expect(ioForCalled).toBe(false);

    const uncfgMuxErr = await expectLaneError(() =>
      removeLane(
        allDownCtx,
        { lane: null, worktree: "/remote/projects/demo__worktrees/stale-wt", branch: "stale-wt", host: "box" },
        { hooks: false, keepBranch: false, checked: false, mux: "herdr" },
      ),
    );
    expect(uncfgMuxErr.message).toContain("Cannot remove 'stale-wt'; pass --force to forget it locally");
    expect(ioForCalled).toBe(false);
  });

  test("untracked remote worktree treats null or empty hostName as unconfigured without probing driver.available(null)", async () => {
    const base = await makeTempDir();
    const home = join(base, "home");
    const remoteProjects = join(base, "remote-projects");
    await mkdir(home, { recursive: true });
    await mkdir(remoteProjects, { recursive: true });

    const remoteRepo = join(remoteProjects, "demo");
    await mkdir(remoteRepo, { recursive: true });
    const bootstrapIo = defaultContext({ cwd: base, home }).local;
    await runGit(bootstrapIo, remoteRepo, ["init", "-b", "main"]);
    await runGit(bootstrapIo, remoteRepo, ["config", "user.email", "test@example.com"]);
    await runGit(bootstrapIo, remoteRepo, ["config", "user.name", "Test"]);
    await writeFile(join(remoteRepo, "README.md"), "hello\n", "utf8");
    await runGit(bootstrapIo, remoteRepo, ["add", "."]);
    await runGit(bootstrapIo, remoteRepo, ["commit", "-m", "init"]);
    await runGit(bootstrapIo, remoteRepo, ["clone", "--bare", ".", join(base, "origin.git")]);
    await runGit(bootstrapIo, remoteRepo, ["remote", "add", "origin", join(base, "origin.git")]);

    const availableHosts = [];
    const rexDriver = {
      ...createTestDriver({ id: "rex" }),
      async available(muxHost) {
        availableHosts.push(["rex", muxHost]);
        return muxHost === null;
      },
    };
    const tuiosDriver = createTestDriver({ id: "tuios" });
    const tuiosIo = makeHostIoFromDriver(tuiosDriver, "box-tuios", "linux");

    const config = makeBaseConfig({
      hosts: {
        box: { os: "linux", projects: remoteProjects, rex: "box-rex", tuios: "box-tuios" },
      },
    });

    const ioCalls = [];
    const { ctx } = makeTestContext({
      cwd: base,
      home,
      config,
      driverFor: async (mux) => (mux === "rex" ? rexDriver : tuiosDriver),
      hostName: async (host, mux) => (mux === "rex" ? null : "box-tuios"),
      ioFor: async (host, mux) => {
        ioCalls.push(`${host}:${mux}`);
        return tuiosIo;
      },
    });

    const wtFallback = await createWorktreeFixture(tuiosIo, remoteRepo, "null-host-fallback", "feat/null-host-fallback");
    await removeLane(
      ctx,
      { lane: null, worktree: wtFallback, branch: "feat/null-host-fallback", host: "box" },
      { hooks: false, keepBranch: false, checked: false },
    );
    expect(existsSync(wtFallback)).toBe(false);
    expect(availableHosts).toEqual([]);
    expect(ioCalls).toEqual(["box:tuios"]);

    const { ctx: emptyHostCtx } = makeTestContext({
      cwd: base,
      home,
      config,
      driverFor: async () => rexDriver,
      hostName: async () => "",
      ioFor: async () => {
        throw new Error("should not call ioFor when hostName returns empty string");
      },
    });

    const emptyErr = await expectLaneError(() =>
      removeLane(
        emptyHostCtx,
        { lane: null, worktree: "/remote/projects/demo__worktrees/empty-host", branch: "empty-host", host: "box" },
        { hooks: false, keepBranch: false, checked: false, mux: "rex" },
      ),
    );
    expect(emptyErr.message).toContain("Cannot remove 'empty-host'; pass --force to forget it locally");
    expect(availableHosts).toEqual([]);
  });

  test("untracked remote worktree rejects invalid or local-only explicit mux even with forget: true and honors target.mux when opts.mux is empty", async () => {
    const base = await makeTempDir();
    const home = join(base, "home");
    const remoteProjects = join(base, "remote-projects");
    await mkdir(home, { recursive: true });
    await mkdir(remoteProjects, { recursive: true });

    const remoteRepo = join(remoteProjects, "demo");
    await mkdir(remoteRepo, { recursive: true });
    const bootstrapIo = defaultContext({ cwd: base, home }).local;
    await runGit(bootstrapIo, remoteRepo, ["init", "-b", "main"]);
    await runGit(bootstrapIo, remoteRepo, ["config", "user.email", "test@example.com"]);
    await runGit(bootstrapIo, remoteRepo, ["config", "user.name", "Test"]);
    await writeFile(join(remoteRepo, "README.md"), "hello\n", "utf8");
    await runGit(bootstrapIo, remoteRepo, ["add", "."]);
    await runGit(bootstrapIo, remoteRepo, ["commit", "-m", "init"]);
    await runGit(bootstrapIo, remoteRepo, ["clone", "--bare", ".", join(base, "origin.git")]);
    await runGit(bootstrapIo, remoteRepo, ["remote", "add", "origin", join(base, "origin.git")]);

    const tuiosDriver = createTestDriver({ id: "tuios" });
    const tuiosIo = makeHostIoFromDriver(tuiosDriver, "box-tuios", "linux");
    const config = makeBaseConfig({
      hosts: {
        box: { os: "linux", projects: remoteProjects, rex: "box-rex", tuios: "box-tuios" },
      },
    });

    let driverCalls = 0;
    const { ctx, streams } = makeTestContext({
      cwd: base,
      home,
      config,
      driverFor: async (mux) => {
        driverCalls += 1;
        if (mux === "tuios") return tuiosDriver;
        throw new LaneError("error", `unexpected driverFor "${mux}"`);
      },
      ioFor: async (host, mux) => {
        if (host === "box" && mux === "tuios") return tuiosIo;
        throw new LaneError("error", `unexpected ioFor ${host}:${mux}`);
      },
    });

    for (const badMux of ["bogus", "os", "projects", "tmux"]) {
      const err = await expectLaneError(() =>
        removeLane(
          ctx,
          { lane: null, worktree: "/remote/projects/demo__worktrees/bad-mux", branch: "bad-mux", host: "box" },
          { hooks: false, keepBranch: false, checked: false, forget: true, mux: badMux },
        ),
      );
      expect(err.message).toContain(badMux);
    }
    expect(driverCalls).toBe(0);
    expect(streams.err()).toBe("");

    const wtEmptyOpts = await createWorktreeFixture(tuiosIo, remoteRepo, "empty-opts-mux", "feat/empty-opts-mux");
    await removeLane(
      ctx,
      { lane: null, worktree: wtEmptyOpts, branch: "feat/empty-opts-mux", host: "box", mux: "tuios" },
      { hooks: false, keepBranch: false, checked: false, mux: "" },
    );
    expect(existsSync(wtEmptyOpts)).toBe(false);
    expect(driverCalls).toBe(1);
  });
});

describe("deferred teardown (caller inside lane window and _teardown command)", () => {
  test("spawns detached _teardown when inside lane.session or extraWindows, and running _teardown finishes teardown", async () => {
    const base = await makeTempDir();
    const home = join(base, "home");
    await mkdir(home, { recursive: true });
    const { repoDir, io } = await createRepoWithCommit(base);

    const recorderScript = join(base, "record-argv.mjs");
    await writeFile(
      recorderScript,
      'import { writeFileSync } from "node:fs";\nwriteFileSync(process.env.RECORD_OUT, JSON.stringify(process.argv.slice(2)), "utf8");\n',
      "utf8",
    );

    const wt1 = await createWorktreeFixture(io, repoDir, "feat-self-agent");
    const driver1 = createTestDriver();
    const mainSess = await driver1.open(null, {
      name: "default-main",
      cwd: repoDir,
      windows: [{ panes: [{ name: "shell" }] }],
      mode: "session",
      focus: false,
    });
    const agentRef1 = await driver1.open(null, {
      name: "wx-self-agent",
      cwd: wt1,
      windows: [{ panes: [{ name: "agent", agent: true }] }],
      mode: "session",
      focus: true,
    });
    const extraRef1 = await driver1.open(null, {
      name: "wx-self-extra",
      cwd: wt1,
      windows: [{ panes: [{ name: "shell" }] }],
      mode: "session",
      focus: false,
    });
    driver1.setCurrent(agentRef1);

    const lane1 = makeLaneRecord({
      handle: "feat-self-agent",
      worktree: wt1,
      branch: "feat-self-agent",
      session: agentRef1,
      extraWindows: [extraRef1],
      mode: "session",
    });
    await writeLane(io, lane1);
    await preapprove(io, { kind: "agy", repo: repoDir, worktree: wt1, env: cleanEnv({ HOME: home }) });

    const recordFile1 = join(base, "recorded-1.json");
    const hookFile1 = join(base, "hook-1.txt");
    const cfg1 = makeBaseConfig({
      layout: { mode: "session", defaultSession: "default-main" },
      hooks: { pre_remove: [`echo ran > '${hookFile1}'`] },
    });
    const { ctx: ctx1 } = makeTestContext({
      cwd: repoDir,
      home,
      driver: driver1,
      config: cfg1,
      self: [process.execPath, recorderScript],
      env: { RECORD_OUT: recordFile1 },
    });
    await writePointer(ctx1, lane1);

    await removeLane(
      ctx1,
      { lane: lane1, worktree: wt1, branch: "feat-self-agent", host: "local" },
      { hooks: true, keepBranch: false, checked: true },
    );

    expect(await driver1.alive(extraRef1)).toBe(false);
    expect(await driver1.alive(agentRef1)).toBe(true);
    expect(existsSync(wt1)).toBe(true);
    expect(existsSync(hookFile1)).toBe(true);
    const updatedLane1 = await readLane(io, wt1);
    expect(updatedLane1?.session).toBe(agentRef1);
    expect(updatedLane1?.extraWindows).toEqual([]);

    const capturedArgv1 = JSON.parse(await waitForFile(recordFile1));
    expect(capturedArgv1[0]).toBe("_teardown");
    expect(capturedArgv1).toContain(`--session=${agentRef1}`);
    expect(capturedArgv1).toContain("--default-session=default-main");
    expect(capturedArgv1).toContain("--delay-ms=150");
    expect(capturedArgv1).toContain("--checked");

    const fastArgv1 = capturedArgv1.map((a) => (a.startsWith("--delay-ms=") ? "--delay-ms=0" : a));
    const exitCode1 = await main(fastArgv1, ctx1);
    expect(exitCode1).toBe(0);
    expect(driver1.calls.focus.map((c) => c.session)).toEqual([mainSess]);
    expect(await driver1.alive(agentRef1)).toBe(false);
    expect(existsSync(wt1)).toBe(false);
    expect(await localBranchExists(io, repoDir, "feat-self-agent")).toBe(false);
    expect(await listPointers(ctx1)).toEqual([]);
    expect(await readFile(join(home, ".gemini", "antigravity-cli", "settings.json"), "utf8")).not.toContain(wt1);

    const wt2 = await createWorktreeFixture(io, repoDir, "feat-self-extra");
    const driver2 = createTestDriver();
    const agentRef2 = await driver2.open(null, {
      name: "wx-extra-agent",
      cwd: wt2,
      windows: [{ panes: [{ name: "agent", agent: true }] }],
      mode: "window",
      focus: false,
    });
    const extraA = await driver2.open(null, {
      name: "wx-extra-a",
      cwd: wt2,
      windows: [{ panes: [{ name: "shell-a" }] }],
      mode: "window",
      focus: true,
    });
    const extraB = await driver2.open(null, {
      name: "wx-extra-b",
      cwd: wt2,
      windows: [{ panes: [{ name: "shell-b" }] }],
      mode: "window",
      focus: false,
    });
    driver2.setCurrent(extraA);

    const lane2 = makeLaneRecord({
      handle: "feat-self-extra",
      worktree: wt2,
      branch: "feat-self-extra",
      session: agentRef2,
      extraWindows: [extraA, extraB],
      mode: "window",
    });
    await writeLane(io, lane2);

    const recordFile2 = join(base, "recorded-2.json");
    const { ctx: ctx2 } = makeTestContext({
      cwd: repoDir,
      home,
      driver: driver2,
      self: [process.execPath, recorderScript],
      env: { RECORD_OUT: recordFile2 },
    });
    await writePointer(ctx2, lane2);

    await removeLane(
      ctx2,
      { lane: lane2, worktree: wt2, branch: "feat-self-extra", host: "local" },
      { hooks: false, keepBranch: false, checked: true },
    );

    expect(await driver2.alive(agentRef2)).toBe(false);
    expect(await driver2.alive(extraB)).toBe(false);
    expect(await driver2.alive(extraA)).toBe(true);
    const updatedLane2 = await readLane(io, wt2);
    expect(updatedLane2?.session).toBeNull();
    expect(updatedLane2?.launch).toBeNull();
    expect(updatedLane2?.epoch).toBeNull();
    expect(updatedLane2?.extraWindows).toEqual([extraA]);

    const capturedArgv2 = JSON.parse(await waitForFile(recordFile2));
    expect(capturedArgv2).toContain(`--session=${extraA}`);

    const fastArgv2 = capturedArgv2.map((a) => (a.startsWith("--delay-ms=") ? "--delay-ms=0" : a));
    expect(await main(fastArgv2, ctx2)).toBe(0);
    expect(await driver2.alive(extraA)).toBe(false);
    expect(existsSync(wt2)).toBe(false);
    expect(await localBranchExists(io, repoDir, "feat-self-extra")).toBe(false);
  });

  test("deferred path aborts without spawning _teardown or closing current window when pre_remove hook fails", async () => {
    const base = await makeTempDir();
    const home = join(base, "home");
    await mkdir(home, { recursive: true });
    const { repoDir, io } = await createRepoWithCommit(base);
    const wt = await createWorktreeFixture(io, repoDir, "feat-deferred-hook-fail");

    const recorderScript = join(base, "record-never.mjs");
    const recordFile = join(base, "never-spawned.json");
    await writeFile(
      recorderScript,
      'import { writeFileSync } from "node:fs";\nwriteFileSync(process.env.RECORD_OUT, "spawned", "utf8");\n',
      "utf8",
    );

    const driver = createTestDriver();
    const agentRef = await driver.open(null, {
      name: "wx-defer-fail",
      cwd: wt,
      windows: [{ panes: [{ name: "agent", agent: true }] }],
      mode: "window",
      focus: true,
    });
    driver.setCurrent(agentRef);

    const lane = makeLaneRecord({
      handle: "feat-deferred-hook-fail",
      worktree: wt,
      branch: "feat-deferred-hook-fail",
      session: agentRef,
    });
    await writeLane(io, lane);

    const cfg = makeBaseConfig({
      hooks: { pre_remove: ["exit 1"] },
    });
    const { ctx } = makeTestContext({
      cwd: repoDir,
      home,
      driver,
      config: cfg,
      self: [process.execPath, recorderScript],
      env: { RECORD_OUT: recordFile },
    });

    await expectLaneError(() =>
      removeLane(
        ctx,
        { lane, worktree: wt, branch: "feat-deferred-hook-fail", host: "local" },
        { hooks: true, keepBranch: false, checked: true },
      ),
    );
    expect(await driver.alive(agentRef)).toBe(true);
    expect(existsSync(recordFile)).toBe(false);
    expect(existsSync(wt)).toBe(true);
  });

  test("_teardown times out when session stays alive, refuses identity mismatch, validates flags, and stays hidden from --help", async () => {
    const base = await makeTempDir();
    const home = join(base, "home");
    await mkdir(home, { recursive: true });
    const { repoDir, io } = await createRepoWithCommit(base);
    const wt = await createWorktreeFixture(io, repoDir, "feat-timeout");

    const stuckDriver = createTestDriver();
    const stuckRef = await stuckDriver.open(null, {
      name: "wx-stuck",
      cwd: wt,
      windows: [{ panes: [{ name: "agent", agent: true }] }],
      mode: "window",
      focus: false,
    });
    stuckDriver.close = async () => {};

    const { ctx: stuckCtx, streams: stuckStreams } = makeTestContext({
      cwd: repoDir,
      home,
      driver: stuckDriver,
    });
    const timeoutCode = await main(
      [
        "_teardown",
        `--worktree=${wt}`,
        `--repo=${repoDir}`,
        "--mux=rex",
        `--session=${stuckRef}`,
        "--close-timeout-ms=120",
        "--checked",
      ],
      stuckCtx,
    );
    expect(timeoutCode).toBe(1);
    expect(stuckStreams.err()).toContain(
      `Timed out waiting for source target '${stuckRef}' to close; close it and retry removal`,
    );
    expect(existsSync(wt)).toBe(true);

    const identity = await captureWorktreeIdentity(io, wt, { repo: repoDir });
    const driver = createTestDriver();
    const { ctx: idCtx, streams: idStreams } = makeTestContext({ cwd: repoDir, home, driver });
    const mismatchCode = await main(
      [
        "_teardown",
        `--worktree=${wt}`,
        `--repo=${repoDir}`,
        `--device=${(identity.device ?? 0) + 1}`,
        `--inode=${(identity.inode ?? 0) + 999}`,
        "--checked",
      ],
      idCtx,
    );
    expect(mismatchCode).toBe(1);
    expect(idStreams.err()).toContain("identity changed");
    expect(existsSync(wt)).toBe(true);

    const badStreams1 = captureStreams();
    expect(
      await main(["_teardown"], defaultContext({ stdout: badStreams1.stdout, stderr: badStreams1.stderr })),
    ).toBe(2);

    const badStreams2 = captureStreams();
    expect(
      await main(
        ["_teardown", `--worktree=${wt}`, "--mode=invalid"],
        defaultContext({ stdout: badStreams2.stdout, stderr: badStreams2.stderr }),
      ),
    ).toBe(2);

    const badStreams3 = captureStreams();
    expect(
      await main(
        ["_teardown", `--worktree=${wt}`, "--agent-env=not-json"],
        defaultContext({ stdout: badStreams3.stdout, stderr: badStreams3.stderr }),
      ),
    ).toBe(2);

    const helpStreams = captureStreams();
    expect(
      await main(["--help"], defaultContext({ stdout: helpStreams.stdout, stderr: helpStreams.stderr })),
    ).toBe(0);
    expect(helpStreams.out()).not.toContain("_teardown");

    await expectLaneError(() => runDeferredTeardown(idCtx, { worktree: "" }));
  });
});

describe("removeTreeQuarantined permanent failure diagnostics", () => {
  test("stops immediately on permanent deletion error and attaches bounded remainingEntries without leaking contents", async () => {
    const base = await makeTempDir();
    const { repoDir, io } = await createRepoWithCommit(base);
    const wt = await createWorktreeFixture(io, repoDir, "feat-perm-fail");

    const nestedDir = join(wt, "lvl1", "lvl2", "lvl3");
    await mkdir(nestedDir, { recursive: true });
    await writeFile(join(nestedDir, "secret.txt"), "SENSITIVE_FILE_DATA_12345", "utf8");

    const started = Date.now();
    const err = await expectLaneError(() =>
      removeTreeQuarantined(io, {
        worktree: wt,
        repo: repoDir,
        maxDepth: 1,
        retryTimeoutMs: 5000,
      }),
    );
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(2500);
    expect(err.message).toContain("Remaining entries:");
    expect(err.message).toContain("lvl1");
    expect(err.message).not.toContain("SENSITIVE_FILE_DATA_12345");
    expect(existsSync(wt)).toBe(false);
    expect((await worktreeList(io, repoDir)).length).toBe(1);

    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      const wt2 = await createWorktreeFixture(io, repoDir, "feat-eacces");
      const roDir = join(wt2, "ro-dir");
      await mkdir(roDir, { recursive: true });
      await writeFile(join(roDir, "locked.txt"), "DO_NOT_LEAK_EACCES", "utf8");
      await chmod(roDir, 0o555);
      chmodRestorePaths.push(roDir);

      const err2 = await expectLaneError(() =>
        removeTreeQuarantined(io, {
          worktree: wt2,
          repo: repoDir,
          retryTimeoutMs: 5000,
        }),
      );
      expect(err2.message).toContain("EACCES");
      expect(err2.message).toContain("Remaining entries:");
      expect(err2.message).toContain("locked.txt");
      expect(err2.message).not.toContain("DO_NOT_LEAK_EACCES");

      const parentEntries = await readdir(dirname(wt2));
      for (const entry of parentEntries) {
        if (entry.startsWith(".lane_trash_feat-eacces")) {
          const trashRo = join(dirname(wt2), entry, "ro-dir");
          chmodRestorePaths.push(trashRo);
          await chmod(trashRo, 0o755).catch(() => {});
        }
      }
    }
  });

  test("removes symlinks inside the worktree without deleting external targets and converges when driver.close throws notFound", async () => {
    const base = await makeTempDir();
    const home = join(base, "home");
    const outside = join(base, "outside-keep");
    await mkdir(home, { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "sentinel.txt"), "keep-me", "utf8");

    const { repoDir, io } = await createRepoWithCommit(base);
    const wt = await createWorktreeFixture(io, repoDir, "feat-symlink-safe");
    await symlink(outside, join(wt, "ext-link"));
    await symlink(join(base, "does-not-exist"), join(wt, "broken-link"));

    const driver = createTestDriver();
    driver.close = async () => {
      throw new LaneError("notFound", "session already closed");
    };
    const lane = makeLaneRecord({
      handle: "feat-symlink-safe",
      worktree: wt,
      branch: "feat-symlink-safe",
      session: "gone-pane",
    });
    const { ctx } = makeTestContext({ cwd: repoDir, home, driver });
    await writePointer(ctx, lane);

    await removeLane(
      ctx,
      { lane, worktree: wt, branch: "feat-symlink-safe", host: "local" },
      { hooks: false, keepBranch: false, checked: true },
    );

    expect(existsSync(wt)).toBe(false);
    expect(existsSync(join(outside, "sentinel.txt"))).toBe(true);
    expect(await readFile(join(outside, "sentinel.txt"), "utf8")).toBe("keep-me");
    expect(await localBranchExists(io, repoDir, "feat-symlink-safe")).toBe(false);
    expect(await listPointers(ctx)).toEqual([]);
  });

  test("removes branch and pointer before quarantined trash deletion fails", async () => {
    const base = await makeTempDir();
    const home = join(base, "home");
    await mkdir(home, { recursive: true });
    const { repoDir, io } = await createRepoWithCommit(base);
    const wt = await createWorktreeFixture(io, repoDir, "feat-trash-order");
    await mkdir(join(wt, "d1", "d2", "d3"), { recursive: true });
    await writeFile(join(wt, "d1", "d2", "d3", "x.txt"), "data", "utf8");

    const driver = createTestDriver();
    const lane = makeLaneRecord({
      handle: "feat-trash-order",
      worktree: wt,
      branch: "feat-trash-order",
      session: null,
      headless: true,
    });
    const { ctx } = makeTestContext({ cwd: repoDir, home, driver });
    await writePointer(ctx, lane);

    const err = await expectLaneError(() =>
      finishDestructiveTeardown(ctx, ctx.local, {
        worktree: wt,
        repo: repoDir,
        host: "local",
        branch: "feat-trash-order",
        keepBranch: false,
        checked: true,
        squashMerged: false,
        broughtHome: false,
        isHomecomingCleanupOnly: false,
        pointerKey: { project: lane.project, handle: lane.handle, host: lane.host },
        agentEnv: {},
        trashDeleteOpts: { maxDepth: 1, retryTimeoutMs: 500 },
      }),
    );

    expect(err.message).toContain("Remaining entries:");
    expect(existsSync(wt)).toBe(false);
    expect(await localBranchExists(io, repoDir, "feat-trash-order")).toBe(false);
    expect(await listPointers(ctx)).toEqual([]);
  });
});

describe("round 2 regression coverage", () => {
  test("sync removeLane from inside the worktree (root and nested subdir) succeeds under checked: true and checked: false without orphaning trash", async () => {
    const base = await makeTempDir();
    const home = join(base, "home");
    await mkdir(home, { recursive: true });
    const { repoDir, io } = await createRepoWithCommit(base);
    const driver = createTestDriver();

    const wtChecked = await createWorktreeFixture(io, repoDir, "feat-inside-checked");
    const nestedDir = join(wtChecked, "nested", "dir");
    await mkdir(nestedDir, { recursive: true });
    const laneChecked = makeLaneRecord({
      handle: "feat-inside-checked",
      worktree: wtChecked,
      branch: "feat-inside-checked",
      session: null,
      headless: true,
    });
    const { ctx: ctxChecked } = makeTestContext({ cwd: nestedDir, home, driver });
    await writePointer(ctxChecked, laneChecked);

    await removeLane(
      ctxChecked,
      { lane: laneChecked, worktree: wtChecked, branch: "feat-inside-checked", host: "local" },
      { hooks: false, keepBranch: false, checked: true },
    );

    expect(existsSync(wtChecked)).toBe(false);
    expect(await localBranchExists(io, repoDir, "feat-inside-checked")).toBe(false);
    expect(await listPointers(ctxChecked)).toEqual([]);
    const trashEntries = (await readdir(dirname(wtChecked))).filter((n) => n.startsWith(".lane_trash_"));
    expect(trashEntries).toEqual([]);

    const wtUnchecked = await createWorktreeFixture(io, repoDir, "feat-inside-unchecked");
    const laneUnchecked = makeLaneRecord({
      handle: "feat-inside-unchecked",
      worktree: wtUnchecked,
      branch: "feat-inside-unchecked",
      session: null,
      headless: true,
    });
    const { ctx: ctxUnchecked } = makeTestContext({ cwd: wtUnchecked, home, driver });
    await writePointer(ctxUnchecked, laneUnchecked);

    await removeLane(
      ctxUnchecked,
      { lane: laneUnchecked, worktree: wtUnchecked, branch: "feat-inside-unchecked", host: "local" },
      { hooks: false, keepBranch: false, checked: false },
    );

    expect(existsSync(wtUnchecked)).toBe(false);
    expect(await localBranchExists(io, repoDir, "feat-inside-unchecked")).toBe(false);
    expect(await listPointers(ctxUnchecked)).toEqual([]);
  });

  test("inferMissingLocalRepo never deletes branches in unrelated repos or sibling clones and handles broken-admin worktrees cross-repo", async () => {
    const base = await makeTempDir();
    const home = join(base, "home");
    const outsideDir = join(base, "outside-no-git");
    await mkdir(home, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    const driver = createTestDriver();

    const { repoDir: repoA, io } = await createRepoWithCommit(base, "repo-a");
    const { repoDir: repoB } = await createRepoWithCommit(base, "repo-b");
    await runGit(io, repoA, ["branch", "shared-branch"]);

    const customMissingB = join(base, "custom-wts", "shared-branch");
    await mkdir(dirname(customMissingB), { recursive: true });
    await worktreeAdd(io, repoB, { path: customMissingB, branch: "shared-branch", base: "main", createBranch: true });
    await rm(customMissingB, { recursive: true, force: true });

    const { ctx: ctxFromA } = makeTestContext({ cwd: repoA, home, driver });
    await removeLane(
      ctxFromA,
      { lane: null, worktree: customMissingB, branch: "shared-branch", host: "local" },
      { hooks: false, keepBranch: false, checked: true },
    );
    expect(await localBranchExists(io, repoA, "shared-branch")).toBe(true);

    const brokenWtB = await createWorktreeFixture(io, repoB, "broken-b", "broken-b");
    await runGit(io, repoA, ["branch", "broken-b"]);
    const brokenAdminB = await gitDir(io, brokenWtB);
    await rm(brokenAdminB, { recursive: true, force: true });

    await removeLane(
      ctxFromA,
      { lane: null, worktree: brokenWtB, branch: "broken-b", host: "local" },
      { hooks: false, keepBranch: false, checked: true },
    );
    expect(existsSync(brokenWtB)).toBe(false);
    expect(await localBranchExists(io, repoB, "broken-b")).toBe(false);
    expect(await localBranchExists(io, repoA, "broken-b")).toBe(true);

    const originDir = join(base, "shared-origin.git");
    await mkdir(originDir, { recursive: true });
    await runGit(io, originDir, ["init", "--bare", "-b", "main"]);
    const cloneX = join(base, "x", "proj");
    const cloneY = join(base, "y", "proj");
    await mkdir(join(base, "x"), { recursive: true });
    await mkdir(join(base, "y"), { recursive: true });
    await runGit(io, base, ["clone", originDir, cloneX]);
    await writeFile(join(cloneX, "README.md"), "shared\n", "utf8");
    await runGit(io, cloneX, ["add", "README.md"]);
    await runGit(io, cloneX, ["commit", "-m", "init"]);
    await runGit(io, cloneX, ["push", "-u", "origin", "main"]);
    await runGit(io, base, ["clone", originDir, cloneY]);
    await runGit(io, cloneY, ["branch", "clone-feat"]);

    const wtX = join(base, "x", "proj__worktrees", "clone-feat");
    await mkdir(dirname(wtX), { recursive: true });
    await worktreeAdd(io, cloneX, { path: wtX, branch: "clone-feat", base: "main", createBranch: true });
    const laneX = makeLaneRecord({
      handle: "clone-feat",
      project: "proj",
      worktree: wtX,
      branch: "clone-feat",
      session: null,
      headless: true,
    });
    await rm(wtX, { recursive: true, force: true });
    await runGit(io, cloneX, ["worktree", "prune"]);

    const { ctx: ctxFromY } = makeTestContext({ cwd: cloneY, home, driver });
    await writePointer(ctxFromY, laneX);

    await expectLaneError(() =>
      removeLane(
        ctxFromY,
        { lane: laneX, worktree: wtX, branch: "clone-feat", host: "local" },
        { hooks: false, keepBranch: false, checked: true },
      ),
    );
    expect(await localBranchExists(io, cloneY, "clone-feat")).toBe(true);
    expect(await localBranchExists(io, cloneX, "clone-feat")).toBe(true);
    expect((await listPointers(ctxFromY)).length).toBe(1);

    const { ctx: ctxOutside } = makeTestContext({ cwd: outsideDir, home, driver });
    await writePointer(ctxOutside, laneX);
    await expectLaneError(() =>
      removeLane(
        ctxOutside,
        { lane: laneX, worktree: wtX, branch: "clone-feat", host: "local" },
        { hooks: false, keepBranch: false, checked: true },
      ),
    );
    expect(await localBranchExists(io, cloneX, "clone-feat")).toBe(true);
    expect((await listPointers(ctxOutside)).length).toBe(1);

    const { ctx: ctxFromX } = makeTestContext({ cwd: cloneX, home, driver });
    await removeLane(
      ctxFromX,
      { lane: laneX, worktree: wtX, branch: "clone-feat", host: "local" },
      { hooks: false, keepBranch: false, checked: true },
    );
    expect(await localBranchExists(io, cloneX, "clone-feat")).toBe(false);
    expect(await localBranchExists(io, cloneY, "clone-feat")).toBe(true);
    expect(await listPointers(ctxFromX)).toEqual([]);

    await removeLane(
      ctxOutside,
      { lane: laneX, worktree: wtX, branch: "clone-feat", host: "local" },
      { hooks: false, keepBranch: false, checked: true },
    );
  });

  test("deferred teardown filters agent secrets out of --agent-env argv while preserving trust-store directory variables", async () => {
    const filtered = filterTrustAgentEnv({
      ANTHROPIC_API_KEY: "dummy-aaaa",
      OPENAI_API_KEY: "dummy-bbbb",
      GH_TOKEN: "dummy-cccc",
      CLAUDE_CONFIG_DIR: "/tmp/claude-cfg",
      CODEX_HOME: "/tmp/codex-home",
      GROK_HOME: "/tmp/grok-home",
      XDG_CONFIG_HOME: "/tmp/xdg-cfg",
    });
    expect(filtered).toEqual({
      CLAUDE_CONFIG_DIR: "/tmp/claude-cfg",
      CODEX_HOME: "/tmp/codex-home",
      GROK_HOME: "/tmp/grok-home",
      XDG_CONFIG_HOME: "/tmp/xdg-cfg",
    });

    const argv = buildDeferredTeardownArgv(["node", "/path/to/lane.mjs"], {
      worktree: "/tmp/wt",
      agentEnv: {
        ANTHROPIC_API_KEY: "dummy-aaaa",
        XDG_CONFIG_HOME: "/tmp/xdg-only",
      },
    });
    const joined = argv.join(" ");
    expect(joined).not.toContain("ANTHROPIC_API_KEY");
    expect(joined).not.toContain("dummy-aaaa");
    expect(joined).toContain("XDG_CONFIG_HOME");

    const base = await makeTempDir();
    const home = join(base, "home");
    const customXdg = join(base, "custom-xdg");
    await mkdir(home, { recursive: true });
    await mkdir(customXdg, { recursive: true });
    const { repoDir, io } = await createRepoWithCommit(base);
    const wt = await createWorktreeFixture(io, repoDir, "feat-secret-env");
    await preapprove(io, {
      kind: "muse",
      repo: repoDir,
      worktree: wt,
      env: cleanEnv({ HOME: home, XDG_CONFIG_HOME: customXdg }),
    });
    const museTrustPath = join(customXdg, "muse", "trust.json");
    expect(await readFile(museTrustPath, "utf8")).toContain(wt);

    const recorderScript = join(base, "record-secret-check.mjs");
    const recordFile = join(base, "secret-argv.json");
    await writeFile(
      recorderScript,
      'import { writeFileSync } from "node:fs";\nwriteFileSync(process.env.RECORD_OUT, JSON.stringify(process.argv.slice(2)), "utf8");\n',
      "utf8",
    );

    const driver = createTestDriver();
    const sessRef = await driver.open(null, {
      name: "wx-secret",
      cwd: wt,
      windows: [{ panes: [{ name: "agent", agent: true }] }],
      mode: "window",
      focus: true,
    });
    driver.setCurrent(sessRef);
    const lane = makeLaneRecord({
      handle: "feat-secret-env",
      worktree: wt,
      branch: "feat-secret-env",
      agent: "secret-muse",
      session: sessRef,
    });
    await writeLane(io, lane);

    const cfg = makeBaseConfig({
      agents: {
        "secret-muse": {
          command: "muse",
          type: "muse",
          args: [],
          env: {
            XDG_CONFIG_HOME: customXdg,
            ANTHROPIC_API_KEY: "dummy-aaaa",
          },
        },
      },
    });
    const { ctx } = makeTestContext({
      cwd: repoDir,
      home,
      driver,
      config: cfg,
      self: [process.execPath, recorderScript],
      env: { RECORD_OUT: recordFile },
    });

    await removeLane(
      ctx,
      { lane, worktree: wt, branch: "feat-secret-env", host: "local" },
      { hooks: false, keepBranch: false, checked: true },
    );

    const capturedArgv = JSON.parse(await waitForFile(recordFile));
    expect(capturedArgv.join(" ")).not.toContain("ANTHROPIC_API_KEY");
    expect(capturedArgv.join(" ")).not.toContain("dummy-aaaa");
    expect(capturedArgv.join(" ")).toContain(customXdg);

    const fastArgv = capturedArgv.map((a) => (a.startsWith("--delay-ms=") ? "--delay-ms=0" : a));
    expect(await main(fastArgv, ctx)).toBe(0);
    expect(await readFile(museTrustPath, "utf8")).not.toContain(wt);
    expect(existsSync(wt)).toBe(false);
  });

  test("deferred teardown resolves relative target.worktree paths cleanly", async () => {
    const base = await makeTempDir();
    const home = join(base, "home");
    await mkdir(home, { recursive: true });
    const { repoDir, io } = await createRepoWithCommit(base);
    const wt = await createWorktreeFixture(io, repoDir, "feat-rel-path");
    const subDir = join(repoDir, "sub");
    await mkdir(subDir, { recursive: true });

    const recorderScript = join(base, "record-rel.mjs");
    const recordFile = join(base, "rel-argv.json");
    await writeFile(
      recorderScript,
      'import { writeFileSync } from "node:fs";\nwriteFileSync(process.env.RECORD_OUT, JSON.stringify(process.argv.slice(2)), "utf8");\n',
      "utf8",
    );

    const driver = createTestDriver();
    const sessRef = await driver.open(null, {
      name: "wx-rel",
      cwd: wt,
      windows: [{ panes: [{ name: "agent", agent: true }] }],
      mode: "window",
      focus: true,
    });
    driver.setCurrent(sessRef);
    const lane = makeLaneRecord({
      handle: "feat-rel-path",
      worktree: wt,
      branch: "feat-rel-path",
      session: sessRef,
    });
    await writeLane(io, lane);

    const { ctx } = makeTestContext({
      cwd: subDir,
      home,
      driver,
      self: [process.execPath, recorderScript],
      env: { RECORD_OUT: recordFile },
    });
    await writePointer(ctx, lane);

    const relWorktree = "../../repo__worktrees/feat-rel-path";
    await removeLane(
      ctx,
      { lane, worktree: relWorktree, branch: "feat-rel-path", host: "local" },
      { hooks: false, keepBranch: false, checked: true },
    );

    const capturedArgv = JSON.parse(await waitForFile(recordFile));
    const wtFlag = capturedArgv.find((a) => a.startsWith("--worktree="));
    expect(wtFlag).toBe(`--worktree=${wt}`);

    const fastArgv = capturedArgv.map((a) => (a.startsWith("--delay-ms=") ? "--delay-ms=0" : a));
    expect(await main(fastArgv, ctx)).toBe(0);
    expect(existsSync(wt)).toBe(false);
    expect(await localBranchExists(io, repoDir, "feat-rel-path")).toBe(false);
    expect(await listPointers(ctx)).toEqual([]);
  });

  test("unchecked teardown verifies expectedIdentity and leaves replacement worktree and trust stores intact on mismatch", async () => {
    const base = await makeTempDir();
    const home = join(base, "home");
    await mkdir(home, { recursive: true });
    const { repoDir, io } = await createRepoWithCommit(base);
    const wt = await createWorktreeFixture(io, repoDir, "feat-swap");
    const originalIdentity = await captureWorktreeIdentity(io, wt, { repo: repoDir });

    const keptOld = join(base, "held-old-wt-inode");
    await rename(wt, keptOld);
    await runGit(io, repoDir, ["worktree", "prune"]);
    await worktreeAdd(io, repoDir, { path: wt, branch: "feat-swap-new", base: "main", createBranch: true });
    const replacementIdentity = await captureWorktreeIdentity(io, wt, { repo: repoDir });
    expect(
      replacementIdentity.inode !== originalIdentity.inode ||
        replacementIdentity.adminDir !== originalIdentity.adminDir,
    ).toBe(true);

    await preapprove(io, { kind: "agy", repo: repoDir, worktree: wt, env: cleanEnv({ HOME: home }) });
    const agyTrustPath = join(home, ".gemini", "antigravity-cli", "settings.json");
    expect(await readFile(agyTrustPath, "utf8")).toContain(wt);

    const driver = createTestDriver();
    const { ctx, streams } = makeTestContext({ cwd: repoDir, home, driver });

    const code = await main(
      [
        "_teardown",
        `--worktree=${wt}`,
        `--repo=${repoDir}`,
        `--branch=feat-swap`,
        `--device=${originalIdentity.device}`,
        `--inode=${originalIdentity.inode}`,
        `--admin-dir=${originalIdentity.adminDir}`,
        `--common-dir=${originalIdentity.commonDir}`,
      ],
      ctx,
    );
    expect(code).toBe(1);
    expect(streams.err()).toContain("identity changed");
    expect(existsSync(wt)).toBe(true);
    expect(await readFile(agyTrustPath, "utf8")).toContain(wt);
  });

  test("refused teardown (main worktree or identity mismatch) leaves trust stores untouched", async () => {
    const base = await makeTempDir();
    const home = join(base, "home");
    await mkdir(home, { recursive: true });
    const { repoDir, io } = await createRepoWithCommit(base);
    const wt = await createWorktreeFixture(io, repoDir, "feat-trust-keep");

    await preapprove(io, { kind: "agy", repo: repoDir, worktree: wt, env: cleanEnv({ HOME: home }) });
    await preapprove(io, { kind: "agy", repo: repoDir, worktree: repoDir, env: cleanEnv({ HOME: home }) });
    const agyTrustPath = join(home, ".gemini", "antigravity-cli", "settings.json");

    const driver = createTestDriver();
    const { ctx } = makeTestContext({ cwd: repoDir, home, driver });

    await expectLaneError(() =>
      finishDestructiveTeardown(ctx, ctx.local, {
        worktree: repoDir,
        repo: repoDir,
        host: "local",
        branch: "main",
        keepBranch: true,
        checked: true,
        squashMerged: false,
        broughtHome: false,
        isHomecomingCleanupOnly: false,
        pointerKey: null,
        agentEnv: {},
      }),
    );
    expect(await readFile(agyTrustPath, "utf8")).toContain(repoDir);

    const id = await captureWorktreeIdentity(io, wt, { repo: repoDir });
    await expectLaneError(() =>
      finishDestructiveTeardown(ctx, ctx.local, {
        worktree: wt,
        repo: repoDir,
        host: "local",
        branch: "feat-trust-keep",
        keepBranch: false,
        checked: true,
        squashMerged: false,
        broughtHome: false,
        isHomecomingCleanupOnly: false,
        pointerKey: null,
        agentEnv: {},
        expectedIdentity: {
          device: (id.device ?? 0) + 1,
          inode: (id.inode ?? 0) + 1,
          adminDir: id.adminDir,
          commonDir: id.commonDir,
        },
      }),
    );
    expect(await readFile(agyTrustPath, "utf8")).toContain(wt);
    expect(existsSync(wt)).toBe(true);
  });

  test("remote keepBranch outside any local git repository throws a clear LaneError", async () => {
    const base = await makeTempDir();
    const home = join(base, "home");
    const outsideDir = join(base, "not-a-repo");
    const remoteProjects = join(base, "remote-projects");
    const originDir = join(base, "origin.git");
    const seedRepo = join(base, "seed-repo");
    await mkdir(home, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await mkdir(remoteProjects, { recursive: true });
    await mkdir(originDir, { recursive: true });
    await mkdir(seedRepo, { recursive: true });

    const bootstrapIo = defaultContext({ cwd: base, env: cleanEnv() }).local;
    await runGit(bootstrapIo, originDir, ["init", "--bare", "-b", "main"]);
    await runGit(bootstrapIo, seedRepo, ["init", "-b", "main"]);
    await runGit(bootstrapIo, seedRepo, ["remote", "add", "origin", originDir]);
    await writeFile(join(seedRepo, "README.md"), "root\n", "utf8");
    await runGit(bootstrapIo, seedRepo, ["add", "README.md"]);
    await runGit(bootstrapIo, seedRepo, ["commit", "-m", "init"]);
    await runGit(bootstrapIo, seedRepo, ["push", "-u", "origin", "main"]);

    const hostConfig = { os: "linux", projects: remoteProjects, rex: "remote-box" };
    const hostRepo = clonePath(hostConfig, "owner/demo");
    await runGit(bootstrapIo, base, ["clone", originDir, hostRepo]);

    const driver = createTestDriver();
    const hostIo = makeHostIoFromDriver(driver, "remote-box", "linux");
    const wt = await createWorktreeFixture(hostIo, hostRepo, "rem-no-local", "rem-no-local");
    const lane = makeLaneRecord({
      handle: "rem-no-local",
      project: "owner/demo",
      host: "box",
      worktree: wt,
      branch: "rem-no-local",
      session: null,
      headless: true,
    });
    const config = makeBaseConfig({ hosts: { box: hostConfig } });
    const { ctx } = makeTestContext({
      cwd: outsideDir,
      home,
      driver,
      config,
      hostName: async (h) => (h === "local" ? null : "remote-box"),
      ioFor: async (h) => (h === "local" ? ctx.local : hostIo),
    });

    const err = await expectLaneError(() =>
      removeLane(
        ctx,
        { lane, worktree: wt, branch: "rem-no-local", host: "box" },
        { hooks: false, keepBranch: true, checked: true },
      ),
    );
    expect(err.message).toContain("run from inside the project's local repository");
    expect(existsSync(wt)).toBe(true);
  });
});

describe("round 3 regression coverage", () => {
  test("quarantined trash is cleaned up in finally when branchDelete throws, and retrying converges cleanly", async () => {
    const base = await makeTempDir();
    const home = join(base, "home");
    await mkdir(home, { recursive: true });
    const { repoDir, io } = await createRepoWithCommit(base);
    const wt = await createWorktreeFixture(io, repoDir, "feat-ref-lock");
    const proj = await projectOf(io, repoDir);
    const lane = makeLaneRecord({
      handle: "feat-ref-lock",
      project: proj,
      worktree: wt,
      branch: "feat-ref-lock",
      session: null,
      headless: true,
    });
    const driver = createTestDriver();
    const { ctx } = makeTestContext({ cwd: repoDir, home, driver });
    await writePointer(ctx, lane);

    const refLock = join(repoDir, ".git", "refs", "heads", "feat-ref-lock.lock");
    await writeFile(refLock, "locked\n", "utf8");

    await expectLaneError(() =>
      removeLane(
        ctx,
        { lane, worktree: wt, branch: "feat-ref-lock", host: "local" },
        { hooks: false, keepBranch: false, checked: true },
      ),
    );

    expect(existsSync(wt)).toBe(false);
    const parentEntries = await readdir(dirname(wt));
    expect(parentEntries.filter((e) => e.startsWith(".lane_trash_"))).toEqual([]);
    expect(await localBranchExists(io, repoDir, "feat-ref-lock")).toBe(true);
    expect((await listPointers(ctx)).length).toBe(1);

    await rm(refLock, { force: true });
    await removeLane(
      ctx,
      { lane, worktree: wt, branch: "feat-ref-lock", host: "local" },
      { hooks: false, keepBranch: false, checked: true },
    );

    expect(await localBranchExists(io, repoDir, "feat-ref-lock")).toBe(false);
    expect(await listPointers(ctx)).toEqual([]);
  });

  test("missing repo inference protects unrelated sibling clones, supports custom worktree_dir retries, and preserves broken-admin deferred teardown", async () => {
    const base = await makeTempDir();
    const home = join(base, "home");
    const outsideDir = join(base, "outside");
    const bareDir = join(base, "origin.git");
    const cloneX = join(base, "clone-x");
    const cloneY = join(base, "project");
    await mkdir(home, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await mkdir(bareDir, { recursive: true });

    const bootstrapIo = defaultContext({ cwd: base, env: cleanEnv() }).local;
    await runGit(bootstrapIo, bareDir, ["init", "--bare", "-b", "main"]);
    await runGit(bootstrapIo, base, ["clone", bareDir, cloneX]);
    await writeFile(join(cloneX, "README.md"), "shared\n", "utf8");
    await runGit(bootstrapIo, cloneX, ["add", "README.md"]);
    await runGit(bootstrapIo, cloneX, ["commit", "-m", "init"]);
    await runGit(bootstrapIo, cloneX, ["push", "-u", "origin", "main"]);
    await runGit(bootstrapIo, base, ["clone", bareDir, cloneY]);
    await runGit(bootstrapIo, cloneX, ["remote", "set-url", "origin", "https://github.com/example/shared.git"]);
    await runGit(bootstrapIo, cloneY, ["remote", "set-url", "origin", "https://github.com/example/shared.git"]);

    // 2a: Clone X owns a missing worktree under project__worktrees/topic while Clone Y sits at project.
    await runGit(bootstrapIo, cloneY, ["branch", "topic"]);
    const fakeSiblingWtDir = join(base, "project__worktrees");
    await mkdir(fakeSiblingWtDir, { recursive: true });
    const cloneXWt = join(fakeSiblingWtDir, "topic");
    await worktreeAdd(bootstrapIo, cloneX, { path: cloneXWt, branch: "topic", base: "main", createBranch: true });
    await rm(cloneXWt, { recursive: true, force: true });
    await runGit(bootstrapIo, cloneX, ["worktree", "prune"]);

    const sharedProject = await projectOf(bootstrapIo, cloneX);
    expect(await projectOf(bootstrapIo, cloneY)).toBe(sharedProject);

    const laneX = makeLaneRecord({
      handle: "topic",
      project: sharedProject,
      worktree: cloneXWt,
      branch: "topic",
      session: null,
      headless: true,
    });
    const driver = createTestDriver();
    const { ctx: ctxOutside } = makeTestContext({ cwd: outsideDir, home, driver });
    await writePointer(ctxOutside, laneX);

    await expectLaneError(() =>
      removeLane(
        ctxOutside,
        { lane: laneX, worktree: cloneXWt, branch: "topic", host: "local" },
        { hooks: false, keepBranch: false, checked: true },
      ),
    );
    expect(await localBranchExists(bootstrapIo, cloneY, "topic")).toBe(true);
    expect((await listPointers(ctxOutside)).length).toBe(1);

    // 2b: Custom worktree_dir retries from inside the owning repo (both branch-left and pointer-only).
    const customParent = join(base, "custom-lanes", "proj");
    await mkdir(customParent, { recursive: true });
    const customWt1 = join(customParent, "retry-with-branch");
    await worktreeAdd(bootstrapIo, cloneX, {
      path: customWt1,
      branch: "retry-with-branch",
      base: "main",
      createBranch: true,
    });
    await rm(customWt1, { recursive: true, force: true });
    await runGit(bootstrapIo, cloneX, ["worktree", "prune"]);

    const laneRetry1 = makeLaneRecord({
      handle: "retry-with-branch",
      project: sharedProject,
      worktree: customWt1,
      branch: "retry-with-branch",
      session: null,
      headless: true,
    });
    const { ctx: ctxCloneX } = makeTestContext({ cwd: cloneX, home, driver });
    await writePointer(ctxCloneX, laneRetry1);

    await removeLane(
      ctxCloneX,
      { lane: laneRetry1, worktree: customWt1, branch: "retry-with-branch", host: "local" },
      { hooks: false, keepBranch: false, checked: true },
    );
    expect(await localBranchExists(bootstrapIo, cloneX, "retry-with-branch")).toBe(false);
    expect((await listPointers(ctxCloneX)).some((p) => p.handle === "retry-with-branch")).toBe(false);

    const customWt2 = join(customParent, "retry-pointer-only");
    await worktreeAdd(bootstrapIo, cloneX, {
      path: customWt2,
      branch: "retry-pointer-only",
      base: "main",
      createBranch: true,
    });
    await rm(customWt2, { recursive: true, force: true });
    await runGit(bootstrapIo, cloneX, ["worktree", "prune"]);
    await runGit(bootstrapIo, cloneX, ["branch", "-D", "retry-pointer-only"]);

    const laneRetry2 = makeLaneRecord({
      handle: "retry-pointer-only",
      project: sharedProject,
      worktree: customWt2,
      branch: "retry-pointer-only",
      session: null,
      headless: true,
    });
    await writePointer(ctxCloneX, laneRetry2);

    await removeLane(
      ctxCloneX,
      { lane: laneRetry2, worktree: customWt2, branch: "retry-pointer-only", host: "local" },
      { hooks: false, keepBranch: false, checked: true },
    );
    expect((await listPointers(ctxCloneX)).some((p) => p.handle === "retry-pointer-only")).toBe(false);

    // 2c: runDeferredTeardown with repo: null on an existing broken-admin worktree under repoB__worktrees.
    const { repoDir: repoA } = await createRepoWithCommit(base, "repoA");
    const { repoDir: repoB } = await createRepoWithCommit(base, "repoB");
    const repoBWts = join(base, "repoB__worktrees");
    await mkdir(repoBWts, { recursive: true });
    const brokenDeferredWt = join(repoBWts, "broken-deferred");
    await worktreeAdd(bootstrapIo, repoA, {
      path: brokenDeferredWt,
      branch: "broken-deferred",
      base: "main",
      createBranch: true,
    });
    const adminDir = await gitDir(bootstrapIo, brokenDeferredWt);
    await rm(adminDir, { recursive: true, force: true });

    const { ctx: ctxRepoB } = makeTestContext({ cwd: repoB, home, driver });
    await runDeferredTeardown(ctxRepoB, {
      worktree: brokenDeferredWt,
      repo: null,
      handle: "broken-deferred",
      project: null,
      host: "local",
      mux: null,
      mode: "window",
      session: null,
      defaultSession: null,
      branch: "broken-deferred",
      keepBranch: false,
      checked: true,
      squashMerged: false,
      agentEnv: {},
      device: null,
      inode: null,
      adminDir: null,
      commonDir: null,
      delayMs: 0,
      closeTimeoutMs: 1000,
    });
    expect(existsSync(brokenDeferredWt)).toBe(false);
    expect(await localBranchExists(bootstrapIo, repoA, "broken-deferred")).toBe(false);
  });

  test("deferred teardown preserves logical symlink-parent --worktree and clears both logical and canonical trust entries", async () => {
    const base = await makeTempDir();
    const home = join(base, "home");
    const realBase = join(base, "real-base");
    const linkBase = join(base, "link-base");
    await mkdir(home, { recursive: true });
    await mkdir(realBase, { recursive: true });
    await symlink(realBase, linkBase, "dir");

    const { repoDir, io } = await createRepoWithCommit(realBase, "app");
    const realWt = await createWorktreeFixture(io, repoDir, "feat-sym-parent");
    const logicalWt = join(linkBase, "app__worktrees", "feat-sym-parent");
    const canonicalWt = realpathSync(realWt);
    expect(logicalWt).not.toBe(canonicalWt);

    await preapprove(io, { kind: "muse", repo: repoDir, worktree: logicalWt, env: cleanEnv({ HOME: home }) });
    await preapprove(io, { kind: "agy", repo: repoDir, worktree: logicalWt, env: cleanEnv({ HOME: home }) });

    const museTrustPath = join(home, ".config", "muse", "trust.json");
    const agyTrustPath = join(home, ".gemini", "antigravity-cli", "settings.json");
    const museBefore = await readFile(museTrustPath, "utf8");
    const agyBefore = await readFile(agyTrustPath, "utf8");
    expect(museBefore).toContain(logicalWt);
    expect(museBefore).toContain(canonicalWt);
    expect(agyBefore).toContain(logicalWt);
    expect(agyBefore).toContain(canonicalWt);

    const recorderScript = join(base, "record-sym-parent.mjs");
    const recordFile = join(base, "sym-parent-argv.json");
    await writeFile(
      recorderScript,
      'import { writeFileSync } from "node:fs";\nwriteFileSync(process.env.RECORD_OUT, JSON.stringify(process.argv.slice(2)), "utf8");\n',
      "utf8",
    );

    const driver = createTestDriver();
    const sessRef = await driver.open(null, {
      name: "wx-sym",
      cwd: logicalWt,
      windows: [{ panes: [{ name: "agent", agent: true }] }],
      mode: "window",
      focus: true,
    });
    driver.setCurrent(sessRef);
    const lane = makeLaneRecord({
      handle: "feat-sym-parent",
      worktree: logicalWt,
      branch: "feat-sym-parent",
      session: sessRef,
    });
    await writeLane(io, lane);

    const { ctx } = makeTestContext({
      cwd: repoDir,
      home,
      driver,
      self: [process.execPath, recorderScript],
      env: { RECORD_OUT: recordFile },
    });

    await removeLane(
      ctx,
      { lane, worktree: logicalWt, branch: "feat-sym-parent", host: "local" },
      { hooks: false, keepBranch: false, checked: true },
    );

    const capturedArgv = JSON.parse(await waitForFile(recordFile));
    const wtFlag = capturedArgv.find((a) => a.startsWith("--worktree="));
    expect(wtFlag).toBe(`--worktree=${logicalWt}`);

    const fastArgv = capturedArgv.map((a) => (a.startsWith("--delay-ms=") ? "--delay-ms=0" : a));
    expect(await main(fastArgv, ctx)).toBe(0);

    expect(existsSync(realWt)).toBe(false);
    const museAfter = await readFile(museTrustPath, "utf8");
    const agyAfter = await readFile(agyTrustPath, "utf8");
    expect(museAfter).not.toContain(logicalWt);
    expect(museAfter).not.toContain(canonicalWt);
    expect(agyAfter).not.toContain(logicalWt);
    expect(agyAfter).not.toContain(canonicalWt);
  });

  test("relative target.worktree traversing a symlink via '..' removes the OS-resolved worktree and leaves <cwd>/topic intact", async () => {
    const base = await makeTempDir();
    const home = join(base, "home");
    const workspace = join(base, "workspace");
    const realRoot = join(base, "real");
    const realSub = join(realRoot, "sub");
    await mkdir(home, { recursive: true });
    await mkdir(workspace, { recursive: true });
    await mkdir(realSub, { recursive: true });

    const { repoDir, io } = await createRepoWithCommit(base, "repo");
    const wrongWt = join(workspace, "topic");
    const intendedWt = join(realRoot, "topic");
    await worktreeAdd(io, repoDir, { path: wrongWt, branch: "topic-wrong", base: "main", createBranch: true });
    await worktreeAdd(io, repoDir, { path: intendedWt, branch: "topic-real", base: "main", createBranch: true });

    const symLink = join(workspace, "link");
    await symlink(realSub, symLink, "dir");
    const brokenLink = join(workspace, "dangling");
    await symlink(join(base, "missing-target"), brokenLink, "dir");

    expect(resolveLocalWorktreePath(workspace, "link/../topic")).toBe(realpathSync(intendedWt));
    expect(resolveLocalWorktreePath(workspace, "link/child")).toBe(join(workspace, "link", "child"));
    expect(() => resolveLocalWorktreePath(workspace, "dangling/../topic")).toThrow(LaneError);

    const driver = createTestDriver();
    const { ctx } = makeTestContext({ cwd: workspace, home, driver });
    await removeLane(
      ctx,
      { lane: null, worktree: "link/../topic", branch: "topic-real", host: "local" },
      { hooks: false, keepBranch: false, checked: true },
    );

    expect(existsSync(intendedWt)).toBe(false);
    expect(await localBranchExists(io, repoDir, "topic-real")).toBe(false);
    expect(existsSync(wrongWt)).toBe(true);
    expect(await localBranchExists(io, repoDir, "topic-wrong")).toBe(true);
  });

  test("filterTrustAgentEnv preserves empty-string XDG_CONFIG_HOME overrides on both sync and deferred teardown", async () => {
    expect(
      filterTrustAgentEnv({
        XDG_CONFIG_HOME: "",
        ANTHROPIC_API_KEY: "dummy-aaaa",
      }),
    ).toEqual({ XDG_CONFIG_HOME: "" });

    const base = await makeTempDir();
    const home = join(base, "home");
    const inheritedXdg = join(base, "inherited-xdg");
    await mkdir(home, { recursive: true });
    await mkdir(inheritedXdg, { recursive: true });
    const { repoDir, io } = await createRepoWithCommit(base);

    const cfg = makeBaseConfig({
      agents: {
        "empty-xdg-muse": {
          command: "muse",
          type: "muse",
          args: [],
          env: {
            XDG_CONFIG_HOME: "",
            ANTHROPIC_API_KEY: "dummy-aaaa",
          },
        },
      },
    });

    // Sync path
    const wtSync = await createWorktreeFixture(io, repoDir, "feat-empty-xdg-sync");
    await preapprove(io, {
      kind: "muse",
      repo: repoDir,
      worktree: wtSync,
      env: cleanEnv({ HOME: home, XDG_CONFIG_HOME: "" }),
    });
    const defaultMuseTrust = join(home, ".config", "muse", "trust.json");
    expect(await readFile(defaultMuseTrust, "utf8")).toContain(wtSync);

    const driver = createTestDriver();
    const laneSync = makeLaneRecord({
      handle: "feat-empty-xdg-sync",
      worktree: wtSync,
      branch: "feat-empty-xdg-sync",
      agent: "empty-xdg-muse",
      session: null,
      headless: true,
    });
    const { ctx: syncCtx } = makeTestContext({
      cwd: repoDir,
      home,
      driver,
      config: cfg,
      env: { XDG_CONFIG_HOME: inheritedXdg },
    });
    await removeLane(
      syncCtx,
      { lane: laneSync, worktree: wtSync, branch: "feat-empty-xdg-sync", host: "local" },
      { hooks: false, keepBranch: false, checked: true },
    );
    expect(await readFile(defaultMuseTrust, "utf8")).not.toContain(wtSync);

    // Deferred path
    const wtDef = await createWorktreeFixture(io, repoDir, "feat-empty-xdg-def");
    await preapprove(io, {
      kind: "muse",
      repo: repoDir,
      worktree: wtDef,
      env: cleanEnv({ HOME: home, XDG_CONFIG_HOME: "" }),
    });
    expect(await readFile(defaultMuseTrust, "utf8")).toContain(wtDef);

    const recorderScript = join(base, "record-empty-xdg.mjs");
    const recordFile = join(base, "empty-xdg-argv.json");
    await writeFile(
      recorderScript,
      'import { writeFileSync } from "node:fs";\nwriteFileSync(process.env.RECORD_OUT, JSON.stringify(process.argv.slice(2)), "utf8");\n',
      "utf8",
    );

    const sessRef = await driver.open(null, {
      name: "wx-empty-xdg",
      cwd: wtDef,
      windows: [{ panes: [{ name: "agent", agent: true }] }],
      mode: "window",
      focus: true,
    });
    driver.setCurrent(sessRef);
    const laneDef = makeLaneRecord({
      handle: "feat-empty-xdg-def",
      worktree: wtDef,
      branch: "feat-empty-xdg-def",
      agent: "empty-xdg-muse",
      session: sessRef,
    });
    await writeLane(io, laneDef);

    const { ctx: defCtx } = makeTestContext({
      cwd: repoDir,
      home,
      driver,
      config: cfg,
      self: [process.execPath, recorderScript],
      env: { XDG_CONFIG_HOME: inheritedXdg, RECORD_OUT: recordFile },
    });
    await removeLane(
      defCtx,
      { lane: laneDef, worktree: wtDef, branch: "feat-empty-xdg-def", host: "local" },
      { hooks: false, keepBranch: false, checked: true },
    );

    const capturedArgv = JSON.parse(await waitForFile(recordFile));
    expect(capturedArgv.join(" ")).toContain('--agent-env={"XDG_CONFIG_HOME":""}');
    const fastArgv = capturedArgv.map((a) => (a.startsWith("--delay-ms=") ? "--delay-ms=0" : a));
    expect(await main(fastArgv, defCtx)).toBe(0);
    expect(await readFile(defaultMuseTrust, "utf8")).not.toContain(wtDef);
  });
});
